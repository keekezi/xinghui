from datetime import timedelta
from decimal import Decimal
from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.utils import timezone
from .models import ProviderSetting, Plan, RecipeTemplate, TemplateRevision, Tenant, TenantMember, Project, PhotoCategory
from .catalog import CATEGORY_DATA, template_rows

@transaction.atomic
def seed_catalog():
    """Add missing defaults without overwriting operator edits or historical identifiers."""
    setting, _ = ProviderSetting.objects.get_or_create(pk=1, defaults={"model":settings.IMAGE_MODEL})
    existing_categories = set(PhotoCategory.objects.values_list("key", flat=True))
    category_fields = ("key", "name", "description", "group", "group_name", "icon", "portrait_controls", "rule", "sort_order", "is_active")
    PhotoCategory.objects.bulk_create([
        PhotoCategory(**{k:data[k] for k in category_fields})
        for data in CATEGORY_DATA if data["key"] not in existing_categories
    ], batch_size=100, ignore_conflicts=True)
    existing_templates = set(RecipeTemplate.objects.values_list("category", "tier", "style_key"))
    missing = [
        RecipeTemplate(**data) for data in template_rows()
        if (data["category"], data["tier"], data["style_key"]) not in existing_templates
    ]
    if missing:
        RecipeTemplate.objects.bulk_create(missing, batch_size=100, ignore_conflicts=True)
        created_ids = [template.pk for template in missing]
        saved = RecipeTemplate.objects.filter(pk__in=created_ids)
        TemplateRevision.objects.bulk_create([
            TemplateRevision(template=template, version=template.version,
                             snapshot={"prompt":template.prompt, "name":template.name,
                                       "status":template.status, "credits_override":template.credits_override})
            for template in saved
        ], batch_size=100, ignore_conflicts=True)
    legacy_features = ["四类照片与32套配方", "私人风格配方", "批量处理与审片"]
    plans = [
        {"code":"studio","name":"工作室","price_cents":19900,"credits":600,"seats":2,"concurrency":2,"storage_mb":20480,
         "features":["全品类照片与多风格配方","私人风格配方","批量处理与审片"]},
        {"code":"professional","name":"专业影楼","price_cents":59900,"credits":2400,"seats":5,"concurrency":4,"storage_mb":102400,
         "features":["五席协作","四任务并发","完整积分流水"]},
        {"code":"team","name":"连锁团队","price_cents":149900,"credits":7200,"seats":15,"concurrency":8,"storage_mb":307200,
         "features":["十五席协作","八任务并发","专属充值比例可由平台配置"]},
    ]
    for data in plans:
        plan, created = Plan.objects.get_or_create(code=data["code"], defaults={k:v for k,v in data.items() if k!="code"})
        if not created and plan.code=="studio" and plan.features==legacy_features:
            plan.features = data["features"]
            plan.save(update_fields=["features"])
    return setting

@transaction.atomic
def seed_preview():
    from .billing import ensure_wallet, grant_credits
    seed_catalog()
    User = get_user_model()
    pairs = [
        (settings.PREVIEW_ADMIN_EMAIL,settings.PREVIEW_ADMIN_PASSWORD,"平台管理员",True),
        (settings.PREVIEW_STUDIO_EMAIL,settings.PREVIEW_STUDIO_PASSWORD,"演示影楼负责人",False),
    ]
    owner = None
    for email,password,name,is_staff in pairs:
        if not password:
            raise RuntimeError("缺少预览密码，请先运行setup_local")
        user,created = User.objects.get_or_create(username=email.lower(), defaults={"email":email.lower(),"first_name":name,"is_staff":is_staff})
        if created:
            user.set_password(password)
            user.save(update_fields=["password"])
        if not is_staff:
            owner=user
    # Reuse the existing preview tenant even after a branding change; the stable credit event prevents duplicate grants.
    legacy_names = ("光叙演示影楼", "拾光演示影楼", "星绘演示影楼")
    tenant = Tenant.objects.filter(owner=owner, name__in=legacy_names).order_by("created_at").first()
    if tenant is None:
        tenant = Tenant.objects.filter(owner=owner).order_by("created_at").first()
    if tenant is None:
        tenant = Tenant.objects.create(
            owner=owner, name="星绘演示影楼", recharge_rate=Decimal("4"), plan_code="trial",
            plan_expires_at=timezone.now()+timedelta(days=7), concurrency_limit=2, seat_limit=5, storage_limit_mb=2048,
        )
    elif tenant.name in legacy_names and tenant.name!="星绘演示影楼":
        tenant.name="星绘演示影楼"
        tenant.save(update_fields=["name","updated_at"])
    TenantMember.objects.get_or_create(tenant=tenant,user=owner,defaults={"role":"owner"})
    admin=User.objects.get(username=settings.PREVIEW_ADMIN_EMAIL.lower())
    TenantMember.objects.get_or_create(tenant=tenant,user=admin,defaults={"role":"admin"})
    ensure_wallet(tenant)
    grant_credits(tenant,120,"compensation",event_key="preview-initial-credit:"+str(tenant.pk),actor=admin,note="本机验收赠分，不计现金收入")
    for category,name in [("maternity","孕妇照 · 接口联测"),("children","儿童照 · 接口联测"),("family","全家福 · 接口联测"),("wedding","婚纱照 · 接口联测")]:
        Project.objects.get_or_create(tenant=tenant,name=name,defaults={"category":category,"created_by":owner,"description":"合成人像演示项目，仅用于验证真实接口与工作流程。"})
    return tenant

