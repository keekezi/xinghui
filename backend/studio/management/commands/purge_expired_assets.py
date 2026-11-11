"""清理超过保存期限的照片；不删除订单、调用成本和积分流水。"""
import json
from datetime import timedelta
from django.core.management.base import BaseCommand
from django.db.models import Q, Exists, OuterRef
from django.utils import timezone
from studio.models import Asset, Job, ProviderSetting, MemberInvitation
from studio.storage import tombstone_asset

class Command(BaseCommand):
    help = "按最后一次上传/修图活动计算保存期限，清理超期照片和私有模型结果"

    def add_arguments(self, parser):
        parser.add_argument("--dry-run", action="store_true")

    def handle(self, *args, **options):
        setting = ProviderSetting.objects.filter(pk=1).first()
        if not setting:
            self.stdout.write('{"expired_assets":0,"reason":"not_initialized"}')
            return
        cutoff = timezone.now() - timedelta(days=setting.retention_days)
        recent = Job.objects.filter(asset_id=OuterRef("pk"), created_at__gte=cutoff)
        active = Job.objects.filter(asset_id=OuterRef("pk"), deleted_at=None, status__in=("queued","processing","unknown"))
        candidates = Asset.objects.annotate(recent_job=Exists(recent), active_job=Exists(active)).filter(
            Q(deleted_at__isnull=False) | Q(media_expires_at__lte=timezone.now()) |
            Q(media_expires_at__isnull=True,created_at__lt=cutoff,recent_job=False,active_job=False))
        ids = list(candidates.values_list("pk","media_expires_at"))
        if options["dry_run"]:
            self.stdout.write(json.dumps({"candidate_assets":len(ids),"retention_days":setting.retention_days,"dry_run":True}))
            return
        count = 0
        for asset_id, expiry in ids:
            if tombstone_asset(asset_id,reason="照片保存期限届满",cutoff=None if expiry else cutoff):
                count += 1
        MemberInvitation.objects.filter(expires_at__lt=timezone.now()-timedelta(days=30),accepted_at=None).delete()
        self.stdout.write(json.dumps({"expired_assets":count,"cleanup_checked":len(ids),"retention_days":setting.retention_days}))

