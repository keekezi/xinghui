"""私有照片删除工具；只触及本项目私有存储，保留订单和不可变账务。"""
import logging
import shutil
from pathlib import Path
from django.conf import settings
from django.db import transaction
from django.utils import timezone
from .models import Asset, Job, Tenant, Wallet, AuditEvent, Project
from .billing import release_job

log = logging.getLogger("studio.storage")

def remove_private_files(file_names, job_locations=()):
    root = Path(settings.PRIVATE_STORAGE_ROOT).resolve()
    for name in file_names:
        if not name:
            continue
        target = (root / str(name)).resolve()
        if not target.is_relative_to(root) or target == root:
            continue
        try:
            if target.is_file():
                target.unlink()
        except OSError:
            log.warning("Private photo cleanup pending")
    for tenant_id, job_id in job_locations:
        target = (root / "tenants" / str(tenant_id) / "jobs" / str(job_id)).resolve()
        if target.is_relative_to(root) and target.name == str(job_id):
            shutil.rmtree(target, ignore_errors=True)

def refresh_ready_project(project_id):
    """Call while holding the owning Tenant lock after a photo is tombstoned."""
    if not Project.objects.filter(pk=project_id,status="ready").exists():
        return
    deliverable=Job.objects.filter(project_id=project_id,status="succeeded",review_status="approved",
        deleted_at=None,asset__deleted_at=None).exclude(output="")
    if not deliverable.exists():
        Project.objects.filter(pk=project_id,status="ready").update(status="active")

def tombstone_asset(asset_id, *, reason, actor=None, cutoff=None):
    """事务内撤销访问与预占；提交后删除照片，包括模型响应与区域裁剪。"""
    initial = Asset.objects.only("tenant_id").filter(pk=asset_id).first()
    if not initial:
        return False
    with transaction.atomic():
        Tenant.objects.select_for_update().get(pk=initial.tenant_id)
        Wallet.objects.select_for_update().get(tenant_id=initial.tenant_id)
        asset = Asset.objects.select_for_update().get(pk=asset_id)
        if cutoff and not asset.deleted_at:
            if asset.created_at >= cutoff or Job.objects.filter(asset=asset, created_at__gte=cutoff).exists():
                return False
            if Job.objects.filter(asset=asset, status__in=("queued", "processing", "unknown"), deleted_at=None).exists():
                return False
        jobs = list(Job.objects.select_for_update().filter(asset=asset))
        changed = not bool(asset.deleted_at)
        now = timezone.now()
        for job in jobs:
            if not job.deleted_at:
                job.deleted_at = now
            if job.status in ("queued", "processing", "unknown"):
                job.status = "cancelled"
                job.cancelled_at = now
                job.finished_at = now
                job.lease_token = ""
                job.lease_expires_at = None
                job.save()
                release_job(job, reason=reason, actor=actor)
            else:
                job.save(update_fields=["deleted_at"])
        if not asset.deleted_at:
            asset.deleted_at = now
            asset.save(update_fields=["deleted_at"])
            AuditEvent.objects.create(tenant_id=asset.tenant_id, actor=actor, action="asset.retention_delete",
                object_type="Asset", object_id=str(asset.pk), metadata={"reason":reason,"jobs":len(jobs)})
        refresh_ready_project(asset.project_id)
        names = [f.name for f in [asset.original,asset.working,asset.thumbnail] if f]
        names += [f.name for job in jobs for f in [job.output,job.output_thumbnail] if f]
        locations = [(str(job.tenant_id), str(job.pk)) for job in jobs]
        transaction.on_commit(lambda: remove_private_files(names, locations))
    return changed
