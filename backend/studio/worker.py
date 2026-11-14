"""数据库轮询 worker：一次派发、可恢复结果、租约校验与原子结算。

所有外部网络都在事务外。锁顺序为 ProviderSetting（仅派发预算）→Tenant→账务。
超时和已派发崩溃不会重新生成；仅允许恢复同一 checkpoint。
"""
from __future__ import annotations

import io
import hashlib
import json
import math
import shutil
import uuid
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path

from django.conf import settings
from django.db import DatabaseError, close_old_connections, transaction
from django.db.models import F, Max, Q
from django.utils import timezone
from PIL import Image, ImageOps

from . import billing
from .cloud_region import composite
from .helpers import ApiError
from .views_assets import check_storage
from .models import Attempt, Job, ProviderSetting, Reservation, Tenant
from .provider import (ImageProvider, ProviderConfig, ProviderError, atomic_write,
                       private_path, validate_image)

ACTIVE = ("processing", "unknown")
RECOVERY_INTERVAL = 30


def _lease_seconds():
    return int(settings.IMAGE_REQUEST_TIMEOUT) * 2 + 180


def _tenant_lock(tenant_id):
    # 自赋值 UPDATE 在 SQLite/PostgreSQL 都取得写锁，不能仅靠 SQLite 无效的 FOR UPDATE。
    Tenant.objects.filter(pk=tenant_id).update(concurrency_limit=F("concurrency_limit"))


def _attempt_dir(attempt):
    return private_path(Path(attempt.checkpoint_path).parent)


def _relative(path):
    return str(Path(path).resolve().relative_to(Path(settings.PRIVATE_STORAGE_ROOT).resolve())).replace("\\", "/")


def _record_metadata(attempt_id, metadata, *, received=False):
    fields = {}
    for key in ("provider_request_id", "http_status", "elapsed_ms"):
        value = metadata.get(key)
        if value is not None and value != "":
            fields[key] = value
    if metadata.get("usage"):
        fields["usage"] = metadata["usage"]
    if fields:
        Attempt.objects.filter(pk=attempt_id).update(**fields)
    if received:
        Attempt.objects.filter(pk=attempt_id, response_received_at__isnull=True).update(response_received_at=timezone.now())
    raw_cost = metadata.get("actual_cost_cents")
    if raw_cost is not None:
        try:
            cost = Decimal(str(raw_cost))
            if cost.is_finite() and Decimal("0") <= cost <= Decimal("9999999999"):
                Attempt.objects.filter(pk=attempt_id).exclude(cost_source="manual").update(
                    actual_cost_cents=cost, cost_source="provider")
        except (InvalidOperation, ValueError):
            pass


def _claim_next():
    provider_setting, _ = ProviderSetting.objects.get_or_create(pk=1)
    candidates = list(Job.objects.filter(status="queued", deleted_at__isnull=True,
                                        tenant__is_active=True).order_by("created_at")
                      .values_list("pk", "tenant_id")[:100])
    for job_id, tenant_id in candidates:
        try:
            with transaction.atomic():
                _tenant_lock(tenant_id)
                tenant = Tenant.objects.get(pk=tenant_id)
                job = Job.objects.select_related("asset", "project").get(pk=job_id)
                if job.status != "queued" or job.deleted_at or not tenant.is_active:
                    continue
                if job.asset.deleted_at or job.cancelled_at:
                    billing.release_job(job, reason="原片已删除或任务已取消")
                    Job.objects.filter(pk=job.pk).update(status="cancelled", finished_at=timezone.now(),
                                                        error_code="cancelled_before_dispatch")
                    return job.pk
                in_flight = Job.objects.filter(tenant_id=tenant_id, status__in=ACTIVE).count()
                if in_flight >= max(1, tenant.concurrency_limit):
                    continue
                # 数据异常或人工改回 queued 也不能令同一任务再次付费派发。
                previous = job.attempts.filter(dispatched_at__isnull=False).order_by("-sequence").first()
                if previous:
                    deadline = job.unknown_deadline or previous.dispatched_at + timedelta(seconds=settings.IMAGE_UNKNOWN_TIMEOUT)
                    Job.objects.filter(pk=job.pk).update(status="unknown", current_attempt=previous,
                        unknown_deadline=deadline, lease_expires_at=None,
                        error_code="previous_dispatch_exists", error_message="该任务已派发，正在核对原结果")
                    return job.pk
                try:
                    billing.reserve_job(job)  # 已 held 的预占直接幂等返回。
                except billing.BillingError:
                    Job.objects.filter(pk=job.pk).update(status="failed", finished_at=timezone.now(),
                        error_code="reservation_unavailable", error_message="积分预占不可用，请查看余额")
                    return job.pk
                provider_setting.refresh_from_db()
                estimate = tenant.api_cost_override_cents
                if estimate is None:
                    estimate = provider_setting.default_api_cost_cents
                token = uuid.uuid4().hex
                now = timezone.now()
                if not Job.objects.filter(pk=job.pk, status="queued", deleted_at__isnull=True).update(
                    status="processing", lease_token=token,
                    lease_expires_at=now + timedelta(seconds=_lease_seconds()),
                    started_at=now, progress=5, error_code="", error_message=""):
                    continue
                sequence = (job.attempts.aggregate(number=Max("sequence"))["number"] or 0) + 1
                attempt = Attempt.objects.create(
                    job=job, sequence=sequence, lease_token=token,
                    client_request_id=str(uuid.uuid4()), estimated_cost_cents=estimate,
                    cost_version=provider_setting.cost_version, cost_source="estimated",
                )
                attempt.checkpoint_path = (
                    f"tenants/{tenant.pk}/jobs/{job.pk}/attempts/{attempt.pk}/checkpoint.json")
                attempt.save(update_fields=["checkpoint_path"])
                # 请求配置冻结在任务快照里，后台调整不改正在执行的作业。
                snapshot = dict(job.recipe_snapshot or {})
                snapshot.setdefault("image_size", snapshot.get("size", provider_setting.image_size))
                snapshot.setdefault("image_quality", snapshot.get("quality", provider_setting.image_quality))
                snapshot.setdefault("model", "gpt-image-2.5")
                Job.objects.filter(pk=job.pk, lease_token=token).update(
                    current_attempt=attempt, estimated_cost_cents=estimate, recipe_snapshot=snapshot)
                return job.pk
        except DatabaseError:
            # 只重试下次领取；这里尚未进行网络调用。
            continue
    return None


def _mark_dispatched(job_id, attempt_id, lease_token):
    with transaction.atomic():
        ProviderSetting.objects.filter(pk=1).update(cost_version=F("cost_version"))
        tenant_id = Job.objects.values_list("tenant_id", flat=True).get(pk=job_id)
        _tenant_lock(tenant_id)
        job = Job.objects.select_related("asset", "tenant").get(pk=job_id)
        now = timezone.now()
        if (job.status != "processing" or job.current_attempt_id != attempt_id
                or job.lease_token != lease_token or not job.lease_expires_at
                or job.lease_expires_at <= now or job.deleted_at or job.asset.deleted_at
                or (job.asset.media_expires_at and job.asset.media_expires_at<=now)
                or job.cancelled_at or not job.tenant.is_active
                or not Reservation.objects.filter(job=job, status="held").exists()):
            raise ProviderError("dispatch_not_allowed", "任务已关闭或预占失效，未发送模型请求", definite=True)
        maximum = int(getattr(settings, "IMAGE_DAILY_CALL_LIMIT", 100))
        day_start = timezone.localtime(now).replace(hour=0, minute=0, second=0, microsecond=0)
        if maximum > 0 and Attempt.objects.filter(dispatched_at__gte=day_start).count() >= maximum:
            raise ProviderError("daily_call_limit", "今日模型调用已达到平台保护上限", definite=True)
        if not Attempt.objects.filter(pk=attempt_id, lease_token=lease_token,
                                      status="prepared", dispatched_at__isnull=True).update(
                                          status="dispatched", dispatched_at=now):
            raise ProviderError("attempt_already_dispatched", "该尝试已派发，禁止重复发送")
        Job.objects.filter(pk=job_id, lease_token=lease_token).update(
            unknown_deadline=now + timedelta(seconds=int(settings.IMAGE_UNKNOWN_TIMEOUT)),
            lease_expires_at=now + timedelta(seconds=_lease_seconds()), progress=15)


def _source_for(job):
    if job.asset.media_expires_at and job.asset.media_expires_at<=timezone.now():
        raise ProviderError("photo_expired","照片保存期限已到",definite=True)
    if (job.asset.tenant_id != job.tenant_id or job.project.tenant_id != job.tenant_id
            or job.asset.project_id != job.project_id or job.asset.deleted_at):
        raise ProviderError("asset_unavailable", "原片已删除或不属于当前影楼项目", definite=True)
    if job.parent_job_id:
        parent = Job.objects.get(pk=job.parent_job_id)
        if (parent.tenant_id != job.tenant_id or parent.asset_id != job.asset_id
                or parent.status != "succeeded" or parent.review_status != "approved"
                or parent.deleted_at or not parent.output):
            raise ProviderError("parent_not_approved", "返工来源必须是本影楼同一原片的已通过候选", definite=True)
        return private_path(parent.output.name)
    if not job.asset.working:
        raise ProviderError("working_image_missing", "原片工作副本不可用", definite=True)
    return private_path(job.asset.working.name)


def region_box(region, width, height):
    if region is None:
        return None
    if not isinstance(region, dict) or set(region) != {"x", "y", "width", "height"}:
        raise ProviderError("invalid_region", "局部修图区域无效", definite=True)
    values = []
    for name in ("x", "y", "width", "height"):
        value = region[name]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ProviderError("invalid_region", "局部修图区域无效", definite=True)
        value = float(value)
        if not math.isfinite(value):
            raise ProviderError("invalid_region", "局部修图区域无效", definite=True)
        values.append(value)
    x, y, w, h = values
    if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > 1.000000001 or y + h > 1.000000001:
        raise ProviderError("invalid_region", "局部修图区域超出图片", definite=True)
    left, top = math.floor(x * width), math.floor(y * height)
    right, bottom = min(width, math.ceil((x + w) * width)), min(height, math.ceil((y + h) * height))
    if right - left < 8 or bottom - top < 8:
        raise ProviderError("region_too_small", "局部修图区域至少需要 8×8 像素", definite=True)
    return left, top, right, bottom


def _png_bytes(picture):
    output = io.BytesIO()
    picture.save(output, format="PNG")
    return output.getvalue()


def _prepare_input(job, attempt, config):
    source = _source_for(job)
    info = validate_image(source, config, input_image=True)
    directory = _attempt_dir(attempt)
    directory.mkdir(parents=True, exist_ok=True)
    box = None
    input_path = source
    with Image.open(source) as picture:
        original = ImageOps.exif_transpose(picture)
        box = region_box((job.options or {}).get("region"), *original.size)
        if box:
            input_path = directory / "region-input.png"
            cropped = original.convert("RGB").crop(box)
            atomic_write(input_path, _png_bytes(cropped))
            validate_image(input_path, config, input_image=True)
    atomic_write(directory / "input.json", json.dumps({
        "source": _relative(source), "source_sha256": info.sha256,
        "region_box": list(box) if box else None,
        "requested_size": "auto" if box else job.recipe_snapshot.get("size",job.recipe_snapshot.get("image_size","1024x1536")),
    }).encode("utf-8"))
    return input_path


def _assemble_result(job, attempt, result, config, lease_token):
    directory = _attempt_dir(attempt)
    input_record = directory / "input.json"
    if not input_record.exists() or input_record.stat().st_size > 8192:
        raise ProviderError("input_checkpoint_missing", "原片记录暂不可用，等待恢复")
    try:
        record = json.loads(input_record.read_bytes())
    except (ValueError, UnicodeError):
        raise ProviderError("input_checkpoint_invalid", "原片记录暂不可用，等待恢复") from None
    source = _source_for(job)
    if _relative(source) != record.get("source"):
        raise ProviderError("source_changed", "返工原片已变化，本次结果不再交付", definite=True)
    source_info = validate_image(source, config, input_image=True)
    if source_info.sha256 != record.get("source_sha256"):
        raise ProviderError("source_changed", "返工原片已变化，本次结果不再交付", definite=True)
    quality=None
    with Image.open(result.path) as generated_file:
        generated = ImageOps.exif_transpose(generated_file).convert("RGB")
        if record.get("region_box") is not None:
            with Image.open(source) as original_file:
                original = ImageOps.exif_transpose(original_file).convert("RGB")
                box = region_box((job.options or {}).get("region"), *original.size)
                if box is None or list(box) != record["region_box"]:
                    raise ProviderError("region_changed", "局部修图区域已变化，结果不再交付", definite=True)
                quality=composite(original,box,generated)
                quality["requested_size"]=record.get("requested_size","legacy_preconfigured")
                final=original
        else:
            final = generated.copy()
    suffix = hashlib.sha256(lease_token.encode("utf-8")).hexdigest()[:24]
    fallback=quality and quality["fallback"]
    output_path = directory / ("final-" + suffix + "." + (source_info.extension if fallback else "png"))
    if fallback:
        # Wait until validation and transaction commit before exposing this lease-specific file.
        # Copy the validated source encoding, avoiding a potentially huge PNG for a restored JPEG base.
        shutil.copyfile(source,output_path)
    else:
        atomic_write(output_path, _png_bytes(final))
    info = validate_image(output_path, config)
    preview = final
    preview.thumbnail((640, 640), Image.Resampling.LANCZOS)
    thumb = io.BytesIO()
    preview.save(thumb, format="JPEG", quality=85)
    thumb_path = directory / ("thumbnail-" + suffix + ".jpg")
    atomic_write(thumb_path, thumb.getvalue())
    return output_path, thumb_path, info, quality


def _discard_unpublished(job_id, paths):
    current = Job.objects.filter(pk=job_id).first()
    published = {current.output.name, current.output_thumbnail.name} if current else set()
    for path in paths:
        if _relative(path) not in published:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass


def _cleanup_if_closed(job_id, attempt):
    job = Job.objects.filter(pk=job_id).first()
    if job is None:
        return
    # 不清理已由恢复 worker 成功发布的文件；只处理已关闭/删除且无输出的尝试。
    if job.output and not job.deleted_at:
        return
    if (job.deleted_at or job.status in {"cancelled", "failed"}
            or Reservation.objects.filter(job=job, status="released").exists()):
        directory = _attempt_dir(attempt)
        if directory.name == str(attempt.pk) and directory.is_dir():
            shutil.rmtree(directory, ignore_errors=True)


def _close_expired_result(job, attempt, now):
    # Keep the original upstream diagnosis on Attempt. A final timeout must not
    # turn a gateway HTTP 500 into an unexplained photo/size failure in the UI.
    if attempt.http_status and attempt.http_status >= 500:
        reason = f"图像服务返回 HTTP {attempt.http_status}，核对期内未取回可用结果"
    elif attempt.error_code in ("provider_network_unknown", "provider_timeout"):
        reason = "模型请求连接中断或超时，核对期内未取回可用结果"
    else:
        reason = "核对期内未取得完整的模型结果"
    message = reason + "。积分已释放，可回项目重新提交。"
    billing.release_job(job, reason=message)
    Job.objects.filter(pk=job.pk).update(status="failed", finished_at=now,
        lease_expires_at=None, error_code="unknown_expired", error_message=message)
    fields = {"status": "unknown", "finished_at": now}
    if not attempt.error_code:
        fields.update(error_code="unknown_expired", safe_error_message=reason)
    if attempt.actual_cost_cents is None:
        fields["cost_source"] = "unknown"
    Attempt.objects.filter(pk=attempt.pk).update(**fields)


def _finalize(job_id, attempt_id, lease_token, result, provider):
    _record_metadata(attempt_id, result.metadata, received=True)
    job = Job.objects.select_related("asset", "project").get(pk=job_id)
    attempt = Attempt.objects.get(pk=attempt_id)
    if job.status=="succeeded" and job.output and not job.deleted_at:
        return False
    if (job.deleted_at or job.asset.deleted_at or (job.asset.media_expires_at and job.asset.media_expires_at<=timezone.now()) or job.status in {"cancelled", "failed"}
            or Reservation.objects.filter(job=job, status="released").exists()):
        with transaction.atomic():
            _tenant_lock(job.tenant_id)
            current = Job.objects.get(pk=job_id)
            if current.current_attempt_id == attempt_id:
                if Reservation.objects.filter(job=current, status="held").exists():
                    billing.release_job(current, reason="任务已关闭，迟到结果不再收费")
                if current.status in ACTIVE:
                    Job.objects.filter(pk=job_id).update(status="cancelled", finished_at=timezone.now(),
                        lease_expires_at=None, error_code="late_result_discarded",
                        error_message="任务已关闭，模型迟到结果已清理")
                Attempt.objects.filter(pk=attempt_id).update(
                    status="succeeded", finished_at=timezone.now(), error_code="late_result_discarded")
        _cleanup_if_closed(job_id, attempt)
        return False
    if job.status not in ACTIVE:
        return False
    output, thumbnail, info, quality = _assemble_result(job, attempt, result, provider.config, lease_token)
    success = False
    with transaction.atomic():
        _tenant_lock(job.tenant_id)
        current = Job.objects.select_related("asset").get(pk=job_id)
        now = timezone.now()
        held = Reservation.objects.filter(job=current, status="held").exists()
        if (current.current_attempt_id != attempt_id or current.lease_token != lease_token
                or current.status not in ACTIVE):
            pass
        elif current.deleted_at or current.asset.deleted_at or (current.asset.media_expires_at and current.asset.media_expires_at<=now) or not held:
            if held:
                billing.release_job(current, reason="照片已删除，迟到结果不再收费")
            Job.objects.filter(pk=job_id).update(status="cancelled", finished_at=now,
                lease_expires_at=None, error_code="late_result_discarded",
                error_message="任务已关闭，模型迟到结果已清理")
            Attempt.objects.filter(pk=attempt_id, lease_token=lease_token).update(
                status="succeeded", finished_at=now, error_code="late_result_discarded")
        elif (current.unknown_deadline
                and billing.received_result_deadline(current, attempt) <= now):
            _close_expired_result(current, attempt, now)
        elif current.lease_expires_at and current.lease_expires_at > now:
            changed = Job.objects.filter(pk=job_id, lease_token=lease_token,
                current_attempt_id=attempt_id, status__in=ACTIVE, deleted_at__isnull=True).update(progress=95)
            if changed:
                output_bytes=info.byte_size + thumbnail.stat().st_size
                try:
                    check_storage(current.tenant,output_bytes)
                except ApiError as exc:
                    raise ProviderError("storage_limit","生成期间照片空间已不足，未保存结果，未扣积分",definite=True) from exc
                fallback=bool(quality and quality["fallback"])
                snapshot=dict(current.recipe_snapshot)
                if quality:
                    snapshot["cloud_quality"]=quality
                warning=""
                if fallback:
                    snapshot["quoted_credits"]=current.credits
                    warning=quality["message"]+"。已恢复处理底图，请人工复核；本次未扣积分。"
                    billing.release_job(current,reason=warning)
                else:
                    billing.settle_job(current, attempt_id=attempt_id, lease_token=lease_token)
                Job.objects.filter(pk=job_id, lease_token=lease_token).update(
                    status="succeeded", output=_relative(output), output_thumbnail=_relative(thumbnail),
                    output_width=info.width, output_height=info.height,
                    output_bytes=output_bytes, progress=100,
                    error_code="cloud_quality_fallback" if fallback else "", error_message=warning,
                    review_status="rework" if fallback else current.review_status, credits=0 if fallback else current.credits,
                    recipe_snapshot=snapshot, finished_at=now, lease_expires_at=None)
                Attempt.objects.filter(pk=attempt_id, lease_token=lease_token).update(
                    status="succeeded", finished_at=now, error_code="", safe_error_message="")
                success = True
    if not success:
        _discard_unpublished(job_id, (output, thumbnail))
        _cleanup_if_closed(job_id, attempt)
    return success


def _failure(job_id, attempt_id, lease_token, error):
    if error.metadata:
        _record_metadata(attempt_id, error.metadata)
    with transaction.atomic():
        tenant_id = Job.objects.values_list("tenant_id", flat=True).get(pk=job_id)
        _tenant_lock(tenant_id)
        job = Job.objects.select_related("asset").get(pk=job_id)
        attempt = Attempt.objects.get(pk=attempt_id)
        if (job.current_attempt_id != attempt_id or job.lease_token != lease_token
                or attempt.lease_token != lease_token or job.status not in ACTIVE):
            return
        now = timezone.now()
        terminal = error.definite or attempt.dispatched_at is None
        if job.deleted_at or job.asset.deleted_at:
            terminal = True
            status = "cancelled"
        else:
            status = "failed" if terminal else "unknown"
        attempt_fields = {"status": "failed" if terminal else "unknown",
                          "error_code": error.code, "safe_error_message": error.safe_message}
        if terminal:
            attempt_fields["finished_at"] = now
        else:
            if attempt.actual_cost_cents is None:
                attempt_fields["cost_source"] = "unknown"
        Attempt.objects.filter(pk=attempt_id, lease_token=lease_token).update(**attempt_fields)
        fields = {"status": status, "error_code": error.code, "error_message": error.safe_message,
                  "lease_expires_at": None if terminal else now + timedelta(seconds=RECOVERY_INTERVAL)}
        if terminal:
            fields["finished_at"] = now
            fields["progress"] = 0
            billing.release_job(job, reason=error.safe_message)
        elif job.unknown_deadline is None:
            fields["unknown_deadline"] = now + timedelta(seconds=settings.IMAGE_UNKNOWN_TIMEOUT)
        Job.objects.filter(pk=job_id, lease_token=lease_token).update(**fields)
    _cleanup_if_closed(job_id, attempt)


def process_once() -> bool:
    """领取至多一个排队任务；True 表示本轮确实处理过一个队列项。"""
    close_old_connections()
    job_id = _claim_next()
    if job_id is None:
        return False
    job = Job.objects.select_related("asset", "project", "current_attempt").get(pk=job_id)
    if job.status != "processing" or not job.current_attempt_id:
        return True
    attempt, token = job.current_attempt, job.lease_token
    provider = ImageProvider()
    try:
        source = _prepare_input(job, attempt, provider.config)
        prompt = job.prompt
        if (job.options or {}).get("region"):
            prompt += "\n本次输入是用户选定的局部。仅修饰明确要求的内容，保留局部几何关系与边缘色调，不新增人物或重新构图。"
        result = provider.edit(
            source, prompt, checkpoint_dir=_attempt_dir(attempt),
            client_request_id=attempt.client_request_id,
            size="auto" if (job.options or {}).get("region") else job.recipe_snapshot.get("size", job.recipe_snapshot.get("image_size", "1024x1536")),
            quality=job.recipe_snapshot.get("quality", job.recipe_snapshot.get("image_quality", "high")),
            before_send=lambda: _mark_dispatched(job.pk, attempt.pk, token),
            on_checkpoint=lambda meta: _record_metadata(attempt.pk, meta, received=True),
        )
        _finalize(job.pk, attempt.pk, token, result, provider)
    except ProviderError as error:
        _failure(job.pk, attempt.pk, token, error)
    except Exception:
        # 不格式化底层异常；异常可能夹带 Authorization、签名 URL 或原始响应。
        _failure(job.pk, attempt.pk, token, ProviderError(
            "worker_interrupted", "任务处理暂时中断，系统将核对已有结果"))
    return True


def recover_stale_jobs(*, should_stop=None) -> dict:
    """恢复落盘响应或关闭到期预占；永远不发送新的图像编辑 POST。"""
    close_old_connections()
    now = timezone.now()
    stats = {"checked": 0, "requeued": 0, "unknown": 0, "recovered": 0,
             "expired": 0, "cancelled": 0}
    candidates = list(Job.objects.filter(status__in=ACTIVE).filter(
        Q(lease_expires_at__isnull=True) | Q(lease_expires_at__lte=now)
        | Q(unknown_deadline__lte=now) | Q(deleted_at__isnull=False)
    ).order_by("created_at").values_list("pk", "tenant_id")[:100])
    for job_id, tenant_id in candidates:
        # Finish the current checkpoint/settlement, then honor graceful shutdown
        # before leasing another recovery item. The default keeps one-shot callers unchanged.
        if should_stop is not None and should_stop():
            break
        recovery = None
        attempt = None
        try:
            with transaction.atomic():
                _tenant_lock(tenant_id)
                job = Job.objects.select_related("asset", "current_attempt").get(pk=job_id)
                if job.status not in ACTIVE:
                    continue
                now = timezone.now()
                attempt = job.current_attempt
                checkpoint = private_path(attempt.checkpoint_path) if attempt and attempt.checkpoint_path else None
                exists = bool(checkpoint and (checkpoint.is_file() or (checkpoint.parent / "response-image.bin").is_file()))
                effective_deadline = billing.received_result_deadline(job, attempt) if exists else job.unknown_deadline
                if (job.lease_expires_at and job.lease_expires_at > now and not job.deleted_at
                        and not (effective_deadline and effective_deadline <= now)):
                    continue
                stats["checked"] += 1
                if job.deleted_at or job.asset.deleted_at:
                    billing.release_job(job, reason="照片已删除")
                    Job.objects.filter(pk=job.pk).update(status="cancelled", finished_at=now,
                        lease_expires_at=None, error_code="asset_deleted", error_message="照片已删除，任务已关闭")
                    stats["cancelled"] += 1
                elif not attempt or not attempt.dispatched_at:
                    if attempt:
                        Attempt.objects.filter(pk=attempt.pk).update(status="failed", finished_at=now,
                            error_code="interrupted_before_dispatch", safe_error_message="派发前中断，未发送请求")
                    if job.cancelled_at:
                        billing.release_job(job, reason="派发前已取消")
                        Job.objects.filter(pk=job.pk).update(status="cancelled", finished_at=now,
                            lease_expires_at=None, current_attempt=None)
                        stats["cancelled"] += 1
                    else:
                        Job.objects.filter(pk=job.pk).update(status="queued", lease_token="",
                            lease_expires_at=None, current_attempt=None, progress=0, unknown_deadline=None)
                        stats["requeued"] += 1
                else:
                    deadline = job.unknown_deadline or attempt.dispatched_at + timedelta(seconds=settings.IMAGE_UNKNOWN_TIMEOUT)
                    if (effective_deadline or deadline) <= now:
                        _close_expired_result(job, attempt, now)
                        stats["expired"] += 1
                    else:
                        token = uuid.uuid4().hex
                        next_check = _lease_seconds() if exists else RECOVERY_INTERVAL
                        Job.objects.filter(pk=job.pk).update(status="unknown", lease_token=token,
                            lease_expires_at=now + timedelta(seconds=next_check), unknown_deadline=deadline,
                            error_code="awaiting_result", error_message="正在核对已有模型结果，不会重复生成")
                        Attempt.objects.filter(pk=attempt.pk).update(status="unknown", lease_token=token)
                        if exists:
                            recovery = (job.pk, attempt.pk, token)
                        else:
                            stats["unknown"] += 1
            if recovery:
                target_id, attempt_id, token = recovery
                provider = ImageProvider()
                try:
                    result = provider.resume(_attempt_dir(attempt))
                    if _finalize(target_id, attempt_id, token, result, provider):
                        stats["recovered"] += 1
                except ProviderError as error:
                    _failure(target_id, attempt_id, token, error)
                    stats["unknown"] += 1
                except Exception:
                    _failure(target_id, attempt_id, token, ProviderError(
                        "recovery_interrupted", "已有结果恢复暂时中断，将继续核对"))
                    stats["unknown"] += 1
            if attempt:
                _cleanup_if_closed(job_id, attempt)
        except DatabaseError:
            continue
    return stats

