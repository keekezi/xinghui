"""Initialize an isolated production admin workspace through the real credit ledger."""
import json
import os
from django.contrib.auth import get_user_model
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.core.management.base import BaseCommand, CommandError
from django.core.validators import validate_email
from django.db import transaction
from studio.billing import ensure_wallet, grant_credits
from studio.models import CreditLedger, ProviderSetting, Tenant, TenantMember

class Command(BaseCommand):
    help = "幂等初始化正式管理员与专属工作室；密码从 XINGHUI_BOOTSTRAP_PASSWORD 读取，不覆盖已有账号密码。"

    def add_arguments(self, parser):
        parser.add_argument("--email", required=True)
        parser.add_argument("--workspace-name", default="星绘平台管理工作室")
        parser.add_argument("--credits", type=int, default=100000)

    def handle(self, *args, **options):
        email = options["email"].strip().lower()
        name = options["workspace_name"].strip()
        credits = options["credits"]
        try:
            validate_email(email)
        except ValidationError as exc:
            raise CommandError("管理员邮箱格式无效。") from exc
        if not name or len(name) > 120:
            raise CommandError("工作室名称须为1至120字。")
        if not 1 <= credits <= 1000000:
            raise CommandError("初始赠送积分须为1至1000000。")
        setting = ProviderSetting.objects.filter(pk=1).first()
        if setting is None:
            raise CommandError("请先运行 init_studio 初始化正式目录。")
        User = get_user_model()
        with transaction.atomic():
            user = User.objects.select_for_update().filter(username=email).first()
            created = user is None
            if user is None:
                password = os.environ.get("XINGHUI_BOOTSTRAP_PASSWORD", "")
                if not password:
                    raise CommandError("缺少 XINGHUI_BOOTSTRAP_PASSWORD，未创建账号。")
                user = User(username=email, email=email, first_name="平台管理员", is_staff=True, is_superuser=True)
                try:
                    validate_password(password, user)
                except ValidationError as exc:
                    raise CommandError("正式管理员密码未通过强度校验。") from exc
                user.set_password(password)
                user.save()
            elif not user.is_staff or not user.is_active:
                raise CommandError("同名账号已存在但不是启用的平台管理员，未提权或改密码。")
            # A workspace can be renamed in the UI. The account's initialization
            # ledger is the stable identity; never mint another grant after a rename.
            previous = list(CreditLedger.objects.filter(
                actor=user, event_key__startswith="production-admin-initial-credit:",
            ).select_related("tenant").order_by("created_at"))
            if len(previous) > 1:
                raise CommandError("该管理员已有多笔初始化流水，请先核账；未新增工作室或积分。")
            if previous:
                tenant = previous[0].tenant
                if tenant.owner_id != user.pk:
                    raise CommandError("原初始化工作室的负责人已变更，未重新开户或赠分。")
                # Reuse the original event key, including the initial tenant-key format.
                event_key = previous[0].event_key
            else:
                workspaces = list(Tenant.objects.filter(owner=user, name=name).order_by("created_at"))
                if len(workspaces) > 1:
                    raise CommandError("存在多个同名管理员工作室，请先核对，未赠送积分。")
                tenant = workspaces[0] if workspaces else Tenant.objects.create(
                    owner=user, name=name, recharge_rate=setting.default_recharge_rate,
                    plan_code="platform", concurrency_limit=2, seat_limit=10, storage_limit_mb=20480,
                )
                event_key = f"production-admin-initial-credit:user:{user.pk}"
            TenantMember.objects.get_or_create(tenant=tenant, user=user, defaults={"role": "owner"})
            ensure_wallet(tenant)
            existed = bool(previous)
            grant_credits(
                tenant, credits, "compensation", event_key=event_key, actor=user,
                note="平台管理员初始化赠送积分；用户授权，不计现金充值收入。",
            )
            wallet = ensure_wallet(tenant)
        self.stdout.write(json.dumps({
            "email": email, "account_created": created, "workspace": tenant.name,
            "tenant_id": str(tenant.pk), "granted_this_run": 0 if existed else credits,
            "available": wallet.available, "reserved": wallet.reserved,
            "consumed": wallet.consumed, "event_key": event_key,
        }, ensure_ascii=False))
