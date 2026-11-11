"""按审片中心选择的交付规格打包，保留原候选与原片。"""
import re
import shutil
import tempfile
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from django.conf import settings
from .helpers import ApiError
from .retouch_urls import available_memory
from .views_assets import upload_decode_slot


def export_specs(data):
    rows = data.get("variants", [{"format": "original", "edge": 0}])
    watermark = data.get("watermark", False)
    if type(watermark) is not bool or not isinstance(rows, list) or not 1 <= len(rows) <= 4:
        raise ApiError("export_spec", "请选择 1 至 4 种交付规格")
    specs = []
    for row in rows:
        if not isinstance(row, dict):
            raise ApiError("export_spec", "交付规格格式无效")
        fmt, edge = row.get("format"), row.get("edge")
        if fmt not in ("original", "jpeg", "png", "webp") or type(edge) is not int or edge not in (0, 1080, 2048):
            raise ApiError("export_spec", "请选择原格式、JPEG、PNG 或 WebP，以及支持的长边尺寸")
        if (fmt, edge) in specs:
            raise ApiError("export_spec", "交付规格重复")
        specs.append((fmt, edge))
    return specs, watermark


def draw_proof(image):
    width, height = image.size
    font = ImageFont.load_default(size=max(8, min(64, width // 15, height // 12)))
    draw = ImageDraw.Draw(image)
    pad = max(2, min(width, height) // 60)
    label = "XINGHUI"
    _, _, w, h = draw.textbbox((0, 0), label, font=font)
    x, y = max(0, width - w - 3*pad), max(0, height - h - 3*pad)
    draw.rectangle((x, y, x+w+2*pad, y+h+2*pad), fill="black")
    draw.text((x+pad, y+pad), label, fill="white", font=font)


def save_variant(archive, source, stem, fmt, edge, watermark):
    with Image.open(source) as image:
        pixels = image.width * image.height
        output = image.format.lower() if fmt == "original" else fmt
        if output not in ("jpeg", "png", "webp") or pixels > settings.IMAGE_MAX_PIXELS:
            raise ApiError("export_image", "候选图片超出转换范围，请选择原格式原尺寸", 409)
        if edge:
            image.draft(image.mode, (edge, edge))
        expected_pixels = min(image.width*image.height, edge*edge) if edge else image.width*image.height
        memory = image.width*image.height*4 + expected_pixels*(14 if output == "webp" else 6)
        if memory + 64*1024*1024 > available_memory():
            raise ApiError("export_capacity", "当前内存不足，请改用较小尺寸或原样导出", 429)
        if edge:
            image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        render = image
        if output == "jpeg" and image.mode not in ("RGB", "L"):
            if "A" in image.getbands():
                render = Image.new("RGB", image.size, "white")
                render.paste(image, mask=image.getchannel("A"))
            else:
                render = image.convert("RGB")
        try:
            if watermark:
                draw_proof(render)
            ext = "jpg" if output == "jpeg" else output
            with archive.open(stem + "." + ext, "w") as target:
                opts = {"quality": 92} if output != "png" else {"compress_level": 3}
                render.save(target, format=output.upper(), **opts)
        finally:
            if render is not image:
                render.close()


def delivery_archive(jobs, specs, watermark):
    transform = watermark or specs != [("original", 0)]
    passes = sum(bool(watermark or fmt != "original" or edge) for fmt, edge in specs)
    if passes * sum(j.output_width*j.output_height for j in jobs) > 300_000_000:
        raise ApiError("export_batch_size", "本批转换量超过 3 亿像素，请减少照片或规格后分批导出", 413)
    if transform and not upload_decode_slot.acquire(blocking=False):
        raise ApiError("export_busy", "服务器正在处理照片，请稍后导出", 429)
    temp = None
    try:
        temp = tempfile.TemporaryFile(dir=settings.RUNTIME_DIR)
        with zipfile.ZipFile(temp, "w", compression=zipfile.ZIP_STORED) as archive:
            for index, job in enumerate(jobs, 1):
                if not job.output or not job.output.storage.exists(job.output.name):
                    raise ApiError("export_missing", "部分候选文件不可用，请重新核对所选照片", 409)
                clean = re.sub(r"[^\w.\-]", "_", Path(job.asset.filename).stem)[:100]
                base = f"{index:03d}-{clean}-{str(job.pk)[:8]}"
                for fmt, edge in specs:
                    copy = (fmt, edge) == ("original", 0) and not watermark
                    required = job.output.size if copy else max(job.output.size, (min(edge*edge, job.output_width*job.output_height) if edge else job.output_width*job.output_height)*4)
                    if shutil.disk_usage(settings.RUNTIME_DIR).free < required + 128*1024*1024:
                        raise ApiError("export_space", "导出暂存空间不足，请分批交付", 507)
                    stem = f"{fmt}-{edge or 'full'}/{base}" if len(specs) > 1 else base
                    with job.output.open("rb") as source:
                        if copy:
                            with archive.open(stem + Path(job.output.name).suffix, "w") as target:
                                shutil.copyfileobj(source, target)
                        else:
                            save_variant(archive, source, stem, fmt, edge, watermark)
        temp.seek(0)
        return temp
    except Exception:
        if temp is not None:
            temp.close()
        raise
    finally:
        if transform:
            upload_decode_slot.release()
