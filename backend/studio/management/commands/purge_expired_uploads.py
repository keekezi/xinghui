import uuid

from django.core.management.base import BaseCommand
from django.db import transaction
from django.utils import timezone
from studio.models import UploadSession
from studio.views_uploads import staging_path, staging_root


class Command(BaseCommand):
    help = "清理到期的断点续传会话和遗留私有分片"

    def handle(self, *args, **options):
        expired = UploadSession.objects.filter(expires_at__lte=timezone.now())
        removed = 0
        for pk in expired.values_list("pk", flat=True).iterator(chunk_size=64):
            with transaction.atomic():
                session = expired.select_for_update().filter(pk=pk).first()
                if session:
                    staging_path(pk).unlink(missing_ok=True)
                    session.delete()
                    removed += 1
        if staging_root().exists():
            for path in staging_root().iterdir():
                try:
                    pk = uuid.UUID(path.name)
                except ValueError:
                    continue
                if path.is_file() and not UploadSession.objects.filter(pk=pk, asset__isnull=True).exists():
                    staging_path(pk).unlink(missing_ok=True)
        self.stdout.write(f"清理过期上传会话 {removed} 个")
