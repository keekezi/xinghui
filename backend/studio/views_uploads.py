"""可恢复的私有上传。每个会话独占一个暂存文件，数据库记录已确认分片。"""
import errno
import hashlib
import os
import re
import shutil
import uuid
from datetime import timedelta
from pathlib import Path

from django.conf import settings
from django.core.files import File
from django.db import connection, transaction
from django.db.models import Sum
from django.utils import timezone

from .helpers import ApiError, OPERATOR_ROLES, api, audit, body, integer, text
from .models import Project, Tenant, UploadSession
from .serializers import asset_data
from .views_assets import check_storage, save_upload, upload_decode_slot

PART_SIZE = 4 * 1024 * 1024
DISK_HEADROOM = 256 * 1024 * 1024


def staging_root():
    return Path(settings.PRIVATE_STORAGE_ROOT) / "upload-staging"


def staging_path(session_id):
    return staging_root() / str(uuid.UUID(str(session_id)))


def valid_digest(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", value):
        raise ApiError("invalid_digest", "文件校验码无效")
    return value.lower()


def part_count(session):
    return (session.byte_size + PART_SIZE - 1) // PART_SIZE


def status(session):
    return {"id": str(session.pk), "part_size": PART_SIZE, "received": sorted(map(int, session.parts)),
            "asset_id": str(session.asset_id) if session.asset_id else None, "expires_at": session.expires_at.isoformat()}


def check_disk(required):
    if shutil.disk_usage(settings.PRIVATE_STORAGE_ROOT).free < required + DISK_HEADROOM:
        raise ApiError("disk_full", "服务器暂存空间不足，请稍后重试", 507)


def owned(request, pk, *, lock=False):
    rows = UploadSession.objects.select_for_update() if lock else UploadSession.objects
    session = rows.get(pk=pk, user=request.user, tenant=request.tenant)
    if session.expires_at <= timezone.now():
        raise ApiError("upload_expired", "上传会话已过期，请重新选择文件", 410)
    if not Project.objects.filter(pk=session.project_id, archived=False, tenant=request.tenant).exists():
        raise ApiError("project_unavailable", "项目已归档，请重新选择", 409)
    if session.asset_id and (session.asset.deleted_at or
            (session.asset.media_expires_at and session.asset.media_expires_at<=timezone.now())):
        raise ApiError("asset_removed", "已上传照片已被移除", 410)
    return session


@api(["POST"], roles=OPERATOR_ROLES)
@transaction.atomic
def create_upload(request):
    data = body(request)
    try:
        key = uuid.UUID(str(data.get("request_key")))
    except ValueError:
        raise ApiError("invalid_request_key", "上传请求编号无效")
    filename = text(data.get("filename"), "文件名", 200, True)
    if "/" in filename or chr(92) in filename or filename in (".", ".."):
        raise ApiError("invalid_filename", "文件名不能包含路径")
    size = integer(data.get("byte_size"), "照片字节数", 1, settings.IMAGE_MAX_BYTES)
    digest = valid_digest(data.get("sha256"))
    # PostgreSQL reservation changes from different tenants share this disk.
    # SQLite in this project uses IMMEDIATE transactions.
    if connection.vendor == "postgresql":
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_xact_lock(%s)", [1049261728])
    tenant = Tenant.objects.select_for_update().get(pk=request.tenant.pk)
    project = Project.objects.get(pk=data.get("project_id"), tenant=tenant, archived=False)
    existing = UploadSession.objects.filter(user=request.user, tenant=tenant, request_key=key).first()
    if existing:
        if (existing.sha256, existing.byte_size, existing.filename, existing.project_id) != (digest, size, filename, project.pk):
            raise ApiError("key_conflict", "同一个请求编号已用于其他照片", 409)
        return status(owned(request, existing.pk))
    active = UploadSession.objects.filter(reserved_bytes__gt=0, expires_at__gt=timezone.now())
    if active.filter(tenant=tenant).count() >= 32 or active.count() >= 256:
        raise ApiError("upload_limit", "在途照片已达上限，请先完成已有上传", 429)
    reserved = active.aggregate(total=Sum("reserved_bytes"))["total"] or 0
    check_disk(reserved + size)
    check_storage(tenant, size)
    session = UploadSession.objects.create(user=request.user, tenant=tenant, project=project, byte_size=size,
        filename=filename, reserved_bytes=size, sha256=digest, request_key=key, expires_at=timezone.now()+timedelta(hours=24))
    return status(session)


@api(["GET", "DELETE"], roles=OPERATOR_ROLES)
@transaction.atomic
def upload_status(request, pk):
    session = owned(request, pk, lock=request.method == "DELETE")
    if request.method == "GET":
        return status(session)
    if session.asset_id:
        # A cancellation can race the completion response. Keep its replay key.
        return {"ok": True, **status(session)}
    session.delete()
    transaction.on_commit(lambda: staging_path(pk).unlink(missing_ok=True), robust=True)
    return {"ok": True}


@api(["PUT"], roles=OPERATOR_ROLES)
@transaction.atomic
def upload_part(request, pk, index):
    session = owned(request, pk, lock=True)
    if index >= part_count(session):
        raise ApiError("invalid_part", "分片序号超出范围")
    size = min(PART_SIZE, session.byte_size - index * PART_SIZE)
    if request.content_type != "application/octet-stream" or request.META.get("CONTENT_LENGTH") != str(size):
        raise ApiError("part_size", "分片类型或长度不符")
    digest = valid_digest(request.headers.get("X-Part-SHA256"))
    payload = request.read(size + 1)
    if len(payload) != size or hashlib.sha256(payload).hexdigest() != digest:
        raise ApiError("part_digest", "分片校验失败，请重传这一片")
    previous = session.parts.get(str(index))
    if previous:
        if previous != digest:
            raise ApiError("part_conflict", "此序号已保存不同的分片", 409)
        return status(session)
    check_disk(size)
    staging_root().mkdir(exist_ok=True, mode=0o700)
    path = staging_path(pk)
    try:
        with path.open("r+b" if path.exists() else "w+b") as target:
            target.seek(index * PART_SIZE)
            target.write(payload)
            target.flush()
            os.fsync(target.fileno())
    except OSError as exc:
        if exc.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", -1)):
            raise ApiError("disk_full", "暂存空间不足，此分片尚未保存", 507) from exc
        raise
    session.parts[str(index)] = digest
    session.save(update_fields=["parts"])
    return status(session)


@api(["POST"], roles=OPERATOR_ROLES)
def complete_upload(request, pk):
    asset = None
    try:
        with transaction.atomic():
            session = owned(request, pk, lock=True)
            if session.asset_id:
                return {"asset": asset_data(session.asset)}
            if len(session.parts) != part_count(session):
                raise ApiError("parts_missing", "仍有分片未传完，请继续上传", 409)
            if not upload_decode_slot.acquire(blocking=False):
                raise ApiError("upload_busy", "服务器正在处理另一张照片，分片已保留", 429)
            try:
                check_disk(session.byte_size)
                with staging_path(pk).open("rb") as source:
                    if hashlib.file_digest(source, "sha256").hexdigest() != session.sha256:
                        raise ApiError("file_digest", "照片整体校验失败，请放弃此次上传后重新选择", 409)
                    source.seek(0)
                    session.reserved_bytes = 0
                    session.save(update_fields=["reserved_bytes"])
                    asset = save_upload(File(source, name=session.filename), session.project, request.user)
            finally:
                upload_decode_slot.release()
            session.asset = asset
            session.save(update_fields=["asset"])
            audit(request, "asset.upload", session.project, request.tenant, {"success": 1, "failed": 0, "resumable": True})
            transaction.on_commit(lambda: staging_path(pk).unlink(missing_ok=True), robust=True)
        return {"asset": asset_data(asset)}
    except Exception as exc:
        # save_upload cleans failures inside its own scope. A later outer rollback also needs to discard files.
        if asset is not None and not type(asset).objects.filter(pk=asset.pk).exists():
            for saved in (asset.original, asset.working, asset.thumbnail):
                saved.storage.delete(saved.name)
        if isinstance(exc, OSError) and exc.errno in (errno.ENOSPC, getattr(errno, "EDQUOT", -1)):
            raise ApiError("disk_full", "服务器存储空间不足，已收分片仍可续传", 507) from exc
        raise
