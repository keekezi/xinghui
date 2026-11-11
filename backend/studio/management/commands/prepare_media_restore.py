"""隔离恢复时封存旧照片引用。禁止在正式工作库或带媒体的目录中应用。"""
import json
from pathlib import Path
from django.conf import settings
from django.contrib.sessions.models import Session
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction
from django.utils import timezone
from studio.models import Asset,Job,UploadSession


def quarantine_media():
    with transaction.atomic():
        if Job.objects.exclude(status__in=["succeeded","failed","cancelled"]).exists():
            raise CommandError("恢复库含未终结任务，先核对预占积分和队列，不可开放服务")
        now=timezone.now()
        jobs=Job.objects.filter(deleted_at=None).update(deleted_at=now)
        assets=Asset.objects.filter(deleted_at=None).update(deleted_at=now)
        UploadSession.objects.all().delete()
        Session.objects.all().delete()
    return {"quarantined_assets":assets,"quarantined_jobs":jobs}


class Command(BaseCommand):
    help="核对隔离恢复环境，封存旧照片及会话，保留账务与订阅记录"

    def add_arguments(self, parser):
        parser.add_argument("--apply",action="store_true")

    def handle(self,*args,**options):
        if connection.vendor!="postgresql" or not str(connection.settings_dict["NAME"]).startswith("xinghui_restore_"):
            raise CommandError("仅允许在名为 xinghui_restore_* 的独立 PostgreSQL 恢复库运行")
        with connection.cursor() as cur:
            cur.execute("SELECT current_database()")
            if cur.fetchone()[0]!=connection.settings_dict["NAME"]:
                raise CommandError("实际连接与指定恢复库不符")
        root=Path(settings.PRIVATE_STORAGE_ROOT).resolve()
        if root.is_relative_to(Path("/srv/xinghui-image/shared").resolve()) or any(root.iterdir()):
            raise CommandError("隔离恢复需要独立且为空的私有存储目录")
        report=quarantine_media() if options["apply"] else {
            "dry_run":True,"assets":Asset.objects.filter(deleted_at=None).count(),
            "jobs":Job.objects.filter(deleted_at=None).count()}
        self.stdout.write(json.dumps(report,ensure_ascii=False))
