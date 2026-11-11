"""确定性的修图工具。所有选区工具均由操作者指定位置。"""
import math
import re

from PIL import Image, ImageChops, ImageFilter, ImageStat
from .helpers import ApiError, integer


TOOLS = {
    "skin": "局部自然修肤", "red_spot": "局部红痘减淡", "heal": "取样修补", "clone": "仿制覆盖",
    "dodge": "局部减淡", "burn": "局部加深", "volume": "面部光影层次",
    "eye_shadow": "眼周阴影淡化", "eye_white": "眼白降偏色", "iris": "虹膜纹理",
    "teeth": "牙齿减黄", "fabric": "衣料明暗均衡", "background": "局部背景填色", "color_key": "同色背景替换",
    "warp": "保守形体微调", "lighting": "渐变布光",
    "lanczos": "2 倍常规插值", "backproject": "2 倍迭代重建",
    "modnet_cutout":"MODNet 透明人像抠图", "modnet_background":"MODNet 人像换背景",
    "realesrgan":"Real-ESRGAN 四倍超分", "intel_sr4":"Intel 轻量四倍超分",
}
ENLARGE = {"lanczos", "backproject"}
MODEL_TOOLS = {"modnet_cutout","modnet_background","realesrgan","intel_sr4"}


def tool_parameters(data):
    tool = data.get("tool", "skin")
    if not isinstance(tool, str) or tool not in TOOLS:
        raise ApiError("invalid_tool", "未知的精修工具")
    values = {"tool": tool}
    if tool not in ENLARGE | MODEL_TOOLS | {"skin"}:
        values["amount"] = integer(data.get("amount"), "处理强度", 0, 100)
    if tool in {"clone", "heal", "color_key"}:
        point = data.get("sample")
        if not isinstance(point, dict):
            raise ApiError("sample_missing", "请先选择取样中心")
        for axis in ("x", "y"):
            value = point.get(axis)
            if type(value) not in (float, int) or not math.isfinite(value) or not 0 <= value <= 1:
                raise ApiError("sample_invalid", "取样位置超出图片")
        values["sample"] = {k: point[k] for k in ("x", "y")}
    if tool in {"warp", "lighting"}:
        values["direction"] = integer(data.get("direction"), "方向角", -180, 180)
    if tool in {"background", "color_key", "modnet_background"}:
        color = data.get("color")
        if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
            raise ApiError("invalid_fill", "请选择填充颜色")
        values["color"] = color.lower()
    if tool == "color_key":
        values["tolerance"] = integer(data.get("tolerance"), "颜色容差", 0, 100)
    return values


def luma_delta(rgb, target, original):
    return ImageChops.subtract(
        ImageChops.add(rgb, ImageChops.subtract(target, original).convert("RGB")),
        ImageChops.subtract(original, target).convert("RGB"))


def shifted_patch(image, box, options, heal):
    width, height = box[2]-box[0], box[3]-box[1]
    left = round(options["sample"]["x"]*image.width - width/2)
    top = round(options["sample"]["y"]*image.height - height/2)
    if left < 0 or top < 0 or left+width > image.width or top+height > image.height:
        raise ApiError("sample_edge", "取样区域超出图片边缘，请向内移动取样中心或缩小选区")
    sample = image.crop((left, top, left+width, top+height))
    if heal:
        # Move source texture to the target, compensating its surrounding low-frequency tone.
        radius = max(2, min(20, min(width, height)*0.12))
        dest = image.crop(box).filter(ImageFilter.GaussianBlur(radius))
        low = sample.filter(ImageFilter.GaussianBlur(radius))
        sample = ImageChops.subtract(ImageChops.add(sample, ImageChops.subtract(dest, low)),
                                     ImageChops.subtract(low, dest))
    return sample


def warp_patch(patch, direction, strength):
    w, h = patch.size
    angle = math.radians(direction)
    step = max(2, math.ceil(max(w, h)/18))
    amplitude = min(w, h)*0.075*strength
    def mapped(x, y):
        distance = ((x-w/2)/(w/2))**2 + ((y-h/2)/(h/2))**2
        delta = amplitude*max(0, 1-distance)**2
        return x-delta*math.cos(angle), y-delta*math.sin(angle)
    mesh = []
    for y in range(0, h, step):
        for x in range(0, w, step):
            right, bottom = min(w, x+step), min(h, y+step)
            points = [mapped(x, y), mapped(x, bottom), mapped(right, bottom), mapped(right, y)]
            mesh.append(((x, y, right, bottom), tuple(v for point in points for v in point)))
    return patch.transform(patch.size, Image.Transform.MESH, mesh, resample=Image.Resampling.BICUBIC)


def edit_patch(image, box, options):
    tool = options["tool"]
    patch = image.crop(box)
    strength = options["amount"]/100
    if strength == 0:
        return patch
    if tool in {"clone", "heal"}:
        candidate = shifted_patch(image, box, options, tool == "heal")
    elif tool == "red_spot":
        # Select isolated excess redness compared with the nearby skin. Flat fields and
        # neutral dark marks acquire zero weight. This is a color heuristic, not diagnosis.
        r, g, _ = patch.split()
        redness = ImageChops.subtract(r, g)
        radius = max(2, min(12, min(patch.size)/32))
        local_redness = ImageChops.subtract(redness, redness.filter(ImageFilter.GaussianBlur(radius)))
        spots = local_redness.point([max(0,min(255,(v-10)*9)) for v in range(256)])
        candidate = Image.composite(patch.filter(ImageFilter.GaussianBlur(radius)), patch, spots)
    elif tool == "background":
        candidate = Image.new("RGB", patch.size, options["color"])
    elif tool == "color_key":
        px = min(image.width-1, int(options["sample"]["x"]*image.width))
        py = min(image.height-1, int(options["sample"]["y"]*image.height))
        key = Image.new("RGB", patch.size, image.getpixel((px,py)))
        d1, d2, d3 = ImageChops.difference(patch, key).split()
        distance = ImageChops.lighter(ImageChops.lighter(d1,d2),d3)
        tolerance = 2 + options["tolerance"]*.8
        mask = distance.point([round(255*max(0,min(1,(tolerance+12-i)/12))) for i in range(256)])
        candidate = Image.composite(Image.new("RGB",patch.size,options["color"]), patch, mask)
    elif tool == "warp":
        return warp_patch(patch, options["direction"], strength)
    elif tool in {"teeth", "eye_white"}:
        gray = patch.convert("L").convert("RGB")
        if tool == "teeth":
            r, g, b = patch.split()
            # Prefer yellow over pink gum regions inside the user-drawn mask.
            weight = ImageChops.subtract(ImageChops.darker(r, g), b).point(
                [min(235, i*6) for i in range(256)])
            neutral = ImageChops.add(gray, Image.new("RGB", patch.size, (5,5,5)))
        else:
            weight = patch.convert("L").point([round(195*max(0, i-85)/170) for i in range(256)])
            neutral = gray
        candidate = Image.composite(neutral, patch, weight)
    else:
        lum = patch.convert("L")
        if tool in {"dodge", "burn", "eye_shadow"}:
            sign = -1 if tool == "burn" else 1
            lift = 26 if tool == "eye_shadow" else 38
            target = lum.point([round(i + sign*lift*math.sin(math.pi*i/255)
                             * (1-i/255 if tool == "eye_shadow" else 1)) for i in range(256)])
        elif tool == "iris":
            target = lum.filter(ImageFilter.UnsharpMask(radius=1.3, percent=75, threshold=3))
        elif tool in {"volume", "fabric"}:
            low = lum.filter(ImageFilter.GaussianBlur(max(2, min(48, min(patch.size)/12))))
            mid = ImageStat.Stat(low).mean[0]
            multiplier = .24 if tool == "volume" else -.35
            offset = low.point([round(128 + multiplier*(i-mid)) for i in range(256)])
            target = ImageChops.add(lum, offset, offset=-128)
        elif tool == "lighting":
            # Define the gradient in normalized patch coordinates, keeping hue and geometry stable.
            angle = math.radians(options["direction"])
            samples = [round(128 + 22*((x/63-.5)*math.cos(angle)+(y/63-.5)*math.sin(angle)))
                       for y in range(64) for x in range(64)]
            gradient = Image.new("L", (64,64))
            gradient.putdata(samples)
            target = ImageChops.add(lum, gradient.resize(lum.size, Image.Resampling.BILINEAR), offset=-128)
        else:
            raise ApiError("invalid_tool", "工具不支持局部处理")
        candidate = luma_delta(patch, target, lum)
    return Image.blend(patch, candidate, strength)


def enlarge(image, method):
    size = (2*image.width, 2*image.height)
    if size[0]*size[1] > 16_000_000:
        raise ApiError("enlarge_limit", "本机放大限结果 1600 万像素，请使用 400 万像素以内的底图")
    result = image.resize(size, Image.Resampling.LANCZOS)
    if method == "backproject":
        # Iterative back-projection constrains the enlarged image to reproduce the measured input.
        # The forward model is area downsampling. No learned texture or recognition is involved.
        for _ in range(2):
            observed = result.resize(image.size, Image.Resampling.BOX)
            positive = ImageChops.subtract(image, observed).resize(size, Image.Resampling.BILINEAR)
            negative = ImageChops.subtract(observed, image).resize(size, Image.Resampling.BILINEAR)
            result = ImageChops.subtract(ImageChops.add(result, positive), negative)
    return result


def quality_gate(base, candidate, tool):
    # Measure only selected pixels in a common working color space. These are technical checks,
    # never biometric scores. The thresholds are intentionally labelled as engineering guards.
    ratio = min(1, 192/max(base.size))
    size = (max(1, round(base.width*ratio)), max(1, round(base.height*ratio)))
    before = base.resize(size, Image.Resampling.BOX)
    after = candidate.resize(size, Image.Resampling.BOX)
    mean_delta = ImageStat.Stat(ImageChops.difference(before, after)).mean
    luma_shift = ImageStat.Stat(after.convert("L")).mean[0] - ImageStat.Stat(before.convert("L")).mean[0]
    rejected = tool in {"skin", "red_spot", "iris", "eye_white", "eye_shadow", "teeth", "volume"} and (
        abs(luma_shift) > 29 or max(mean_delta) > 44)
    return {"check": "local_signal_v1", "fallback": rejected, "luma_shift": round(luma_shift, 2),
            "channel_change": [round(v,2) for v in mean_delta], "identity": "manual_review"}
