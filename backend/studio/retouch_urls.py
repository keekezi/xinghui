"""本地局部精修候选。预览和保存使用相同的底图与像素函数。"""
import base64
import io
import tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path

import psutil
from PIL import Image
from django.conf import settings
from django.core.files import File
from django.db import transaction
from django.urls import re_path
from django.utils import timezone

from .helpers import OPERATOR_ROLES, ApiError, api, audit, body, text
from .local_retouch import apply_local, parameters, region_pixels
from .models import Asset, Job, Project, Tenant
from .catalog import is_portrait_category
from .recipes import canonical_hash
from .retouch_tools import ENLARGE, MODEL_TOOLS, TOOLS, enlarge, quality_gate
from .model_port import StreamedCandidate, memory_minimum, run_model, small_cpu, status as model_status
from .serializers import job_data
from .views_assets import check_storage, upload_decode_slot

ENGINE = "local_skin_v1"


def available_memory():
    available = psutil.virtual_memory().available
    # Linux systemd enforces the service cgroup limit even on a host with free RAM.
    try:
        groups = Path("/proc/self/cgroup").read_text().splitlines()
        entry = next(line[3:] for line in groups if line.startswith("0::"))
        root = Path("/sys/fs/cgroup")
        group = root / entry.lstrip("/")
        for location in (group, *group.parents):
            if not location.is_relative_to(root):
                break
            limit = (location / "memory.max").read_text().strip()
            if limit.isdigit():
                used = int((location / "memory.current").read_text())
                available = min(available, max(0, int(limit) - used))
    except (OSError, StopIteration, ValueError):
        pass
    return available


def source(tenant, data):
    asset = Asset.objects.select_related("project").get(
        pk=data.get("asset_id"), tenant=tenant, project__tenant=tenant,
        project__archived=False, project_id=data.get("project_id"), deleted_at=None)
    if asset.media_expires_at and asset.media_expires_at <= timezone.now():
        raise ApiError("source_expired","照片已过保留期限",404)
    parent = None
    if data.get("parent_job_id"):
        parent = Job.objects.get(pk=data["parent_job_id"], asset=asset, tenant=tenant,
                                 project_id=asset.project_id, status="succeeded",
                                 review_status="approved", deleted_at=None)
    field = parent.output if parent else asset.working
    if not field:
        raise ApiError("source_missing", "工作底图不可用", 404)
    return asset, parent, field


@contextmanager
def traditional(field, options):
    if not upload_decode_slot.acquire(blocking=False):
        raise ApiError("retouch_busy", "服务器正在处理其他照片，请稍后重试", 429)
    try:
        with field.open("rb") as handle, Image.open(handle) as picture:
            pixels = picture.width * picture.height
            upscale = options["tool"] in ENLARGE
            box = None if upscale else region_pixels(picture.size, options["region"])
            roi_pixels = (box[2]-box[0]) * (box[3]-box[1]) if box else 0
            if upscale and pixels > 4_000_000:
                raise ApiError("enlarge_limit", "本机放大限结果 1600 万像素，请使用 400 万像素以内的底图")
            if pixels > settings.IMAGE_MAX_PIXELS:
                raise ApiError("image_too_large", "底图超过可处理的像素上限")
            required = pixels*90 if upscale else pixels*6 + roi_pixels*60
            if available_memory() < required + 48*1024**2:
                raise ApiError("retouch_memory", "当前可用内存不足，请稍后重试或缩小选区", 503)
            # Both working JPGs and published candidate PNGs are already oriented RGB.
            image = picture if picture.mode == "RGB" else picture.convert("RGB")
            try:
                if upscale:
                    with enlarge(image, options["tool"]) as enlarged:
                        yield enlarged, {"check": "dimensions_v1", "fallback": False, "identity": "manual_review"}
                else:
                    original = image.crop(box)
                    apply_local(image, options)
                    qc = quality_gate(original, image.crop(box), options["tool"])
                    if qc["fallback"]:
                        image.paste(original, box[:2])
                    yield image, qc
            finally:
                if image is not picture:
                    image.close()
    except FileNotFoundError:
        raise ApiError("source_missing", "照片文件已不可用，请刷新项目", 404) from None
    finally:
        upload_decode_slot.release()


@contextmanager
def rendered(field, options):
    guard = small_cpu() and options["tool"] in MODEL_TOOLS
    if guard and not upload_decode_slot.acquire(blocking=False):
        raise ApiError("model_busy","节点正在解码其他照片，请稍后重试",429)
    try:
        with checked_render(field,options) as result:
            yield result
    finally:
        if guard:
            upload_decode_slot.release()


@contextmanager
def checked_render(field, options):
    tool = options["tool"]
    if small_cpu() and tool=="realesrgan":
        with field.open("rb") as handle, Image.open(handle) as base:
            if max(base.size)>512:
                raise ApiError("small_model_limit","低内存模型节点只处理长边 512 像素以内的底图")
    if tool in MODEL_TOOLS:
        with field.open("rb") as handle, Image.open(handle) as base:
            width, height = base.size
        if width*height > (1_000_000 if tool in {"realesrgan","intel_sr4"} else settings.IMAGE_MAX_PIXELS):
            raise ApiError("model_input_limit","超分输入限 100 万像素，抠图及换背景输入限 60MP")
        if tool in {"modnet_cutout","modnet_background"} and small_cpu() and available_memory()<width*height*4+144*1024**2:
            raise ApiError("model_memory","当前节点没有足够可用内存展开这张原图，请稍后再试或先上传一份较小的工作副本。",503)
        context = run_model(tool, field, available_memory,color=options.get("color","#ffffff"))
    else:
        context = traditional(field,options)
    with context as (image, quality):
        if tool in MODEL_TOOLS:
            scale = 4 if tool in {"realesrgan","intel_sr4"} else 1
            if image.size != (width*scale,height*scale):
                raise ApiError("invalid_model_result","模型输出尺寸不匹配",502)
            quality.update(fallback=False, identity="manual_review")
        if options.get("check_faces"):
            with run_model("face_qc",field,available_memory,comparison=image) as (_,comparison):
                quality["faces"] = comparison
                quality["identity"] = comparison["decision"]
                if comparison.get("fallback"):
                    quality.update(fallback=True,fallback_reason=comparison["reason"],fallback_source="input_version")
                    image = StreamedCandidate.base_version(field)
        elif options.get("face_check_skipped"):
            quality["identity"]="not_applicable"
        yield image,quality


def jpeg_preview(image, edge):
    if isinstance(image,StreamedCandidate):
        with Image.open(image.thumbnail) as thumb:
            return jpeg_preview(thumb,edge)
    image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
    output = io.BytesIO()
    if image.mode == "RGBA":
        paper = Image.new("RGB",image.size,"#e9e9e9")
        paper.paste(image,mask=image.getchannel("A"))
        paper.save(output,"JPEG",quality=92)
        return output
    image.save(output, "JPEG", quality=92)
    return output


@api(["POST"], roles=OPERATOR_ROLES)
def preview(request):
    data = body(request)
    asset, _, field = source(request.tenant, data)
    options = permitted_options(asset, data)
    with rendered(field, options) as (image, qc):
        encoded = base64.b64encode(jpeg_preview(image, 1400).getvalue()).decode("ascii")
    source(request.tenant, data)
    return {"image": "data:image/jpeg;base64," + encoded, "quality": qc}


def permitted_options(asset, data):
    options = parameters(data)
    if options.get("check_faces") and not is_portrait_category(asset.project.category):
        del options["check_faces"]
        options["face_check_skipped"] = "not_portrait"
    if options["tool"] == "warp" and asset.project.category in {"children", "newborn"}:
        raise ApiError("child_protection", "儿童和新生儿项目保留自然身形")
    return options


@api(["GET"],roles=OPERATOR_ROLES)
def capabilities(request):
    states = {}
    allow_face = True
    if request.GET.get("project_id"):
        project=Project.objects.get(pk=request.GET["project_id"],tenant=request.tenant)
        allow_face=is_portrait_category(project.category)
    for tool in sorted(MODEL_TOOLS | {"face_qc"}):
        reason = model_status(tool)
        installed = not reason
        if not reason and available_memory() < memory_minimum(tool)*1024**2:
            reason = "此节点当前可用内存不足"
        states[tool] = {"installed":installed,"available":not reason,"reason":reason,"max_long_edge":512 if small_cpu() and tool=="realesrgan" else None}
    return {"models":states,"portrait":allow_face}


def existing_job(tenant, key, fingerprint):
    job = Job.objects.filter(tenant=tenant, idempotency_key=key).first()
    if job and (job.deleted_at or job.recipe_snapshot.get("request_hash") != fingerprint):
        raise ApiError("idempotency_conflict", "提交标识已用于其他结果，请重新创建候选", 409)
    return job


@api(["POST"], roles=OPERATOR_ROLES)
def save(request):
    data = body(request)
    tenant = request.tenant
    asset, parent, field = source(tenant, data)
    options = permitted_options(asset, data)
    nonce = text(data.get("idempotency_key"), "提交标识", 120, True)
    key = "local:" + canonical_hash([str(tenant.pk), nonce])
    fingerprint = canonical_hash([ENGINE, str(asset.pk), str(parent.pk) if parent else None, options])
    prior = existing_job(tenant, key, fingerprint)
    if prior:
        return {"job": job_data(prior)}
    snapshot = {"engine": ENGINE, "style_name": TOOLS[options["tool"]], "request_hash": fingerprint,
                "options": options, "credits": 0}
    with ExitStack() as stack:
        image, qc = stack.enter_context(rendered(field, options))
        snapshot["technical_quality"] = qc
        width, height = image.size
        if isinstance(image,StreamedCandidate):
            png = stack.enter_context(image.file.open("rb"))
            encoded_bytes = image.file.stat().st_size
            suffix=image.extension
        else:
            suffix=".png"
            png = stack.enter_context(tempfile.TemporaryFile(dir=settings.RUNTIME_DIR))
            image.save(png, "PNG", compress_level=2)
            encoded_bytes = png.tell()
        thumbnail = jpeg_preview(image, 640)
        size = encoded_bytes + thumbnail.tell()
        png.seek(0)
        thumbnail.seek(0)
        saved = []
        try:
            with transaction.atomic():
                locked = Tenant.objects.select_for_update().get(pk=tenant.pk, is_active=True)
                asset, parent, current = source(locked, data)
                if current.name != field.name:
                    raise ApiError("source_changed", "底图已变化，请重新预览", 409)
                prior = existing_job(locked, key, fingerprint)
                if prior:
                    return {"job": job_data(prior)}
                check_storage(locked, size)
                job = Job(tenant=locked, asset=asset, project=asset.project, created_by=request.user,
                          parent_job=parent, category=asset.project.category, style_key="local_skin",
                          options=options, recipe_snapshot=snapshot, prompt="按选区和记录的参数进行局部自然精修",
                          review_note=qc.get("fallback_reason") or ("技术检查触发回退，候选已恢复至处理底图，请人工复核。" if qc["fallback"] else
                                      (qc["faces"]["reason"] if qc.get("identity")=="undetermined" else "")),
                          status="succeeded", progress=100, credits=0, finished_at=timezone.now(),
                          output_width=width, output_height=height, output_bytes=size, idempotency_key=key)
                directory = f"tenants/{tenant.pk}/jobs/{job.pk}/local/"
                for attr, filename, content in [(job.output, "result"+suffix, png),
                                               (job.output_thumbnail, "thumbnail.jpg", thumbnail)]:
                    name = attr.storage.save(directory + filename, File(content))
                    saved.append((attr.storage, name))
                    attr.name = name
                job.save(force_insert=True)
                Project.objects.filter(pk=asset.project_id).exclude(status="active").update(status="active")
                audit(request, "job.local_retouch", job, locked, {"credits": 0, "engine": ENGINE})
        except Exception:
            for storage, name in saved:
                storage.delete(name)
            raise
    return {"job": job_data(job)}


urlpatterns = [
    re_path(r"^retouch/capabilities/?$", capabilities),
    re_path(r"^retouch/preview/?$", preview),
    re_path(r"^retouch/save/?$", save),
]
