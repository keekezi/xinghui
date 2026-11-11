"""在工作底图上执行有界、确定性的局部影调和纹理修饰。"""
import math
from PIL import Image, ImageChops, ImageDraw, ImageFilter
from .helpers import ApiError, integer
from .retouch_tools import ENLARGE, MODEL_TOOLS, edit_patch, tool_parameters


def parameters(data):
    tool = tool_parameters(data)
    face = data.get("check_faces", False)
    if not isinstance(face,bool):
        raise ApiError("invalid_face_check", "人脸检查选项无效")
    if face:
        tool["check_faces"] = True
    if tool["tool"] in ENLARGE | MODEL_TOOLS:
        return tool
    region = data.get("region")
    if not isinstance(region, dict):
        raise ApiError("missing_region", "请先框选皮肤区域")
    coords = {}
    for key in ("x", "y", "width", "height"):
        value = region.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= 1:
            raise ApiError("invalid_region", "选区坐标无效")
        coords[key] = value
    if (not coords["width"] or not coords["height"]
            or coords["x"] + coords["width"] > 1.000001 or coords["y"] + coords["height"] > 1.000001):
        raise ApiError("invalid_region", "选区超出图片")
    shape = data.get("shape")
    if shape not in ("ellipse", "rectangle"):
        raise ApiError("invalid_mask", "请选择椭圆或矩形蒙版")
    values = {key: integer(data.get(key), key, 0, 100)
              for key in ("smooth", "tone", "shine", "feather")}
    strokes = data.get("protect", [])
    if not isinstance(strokes, list) or len(strokes) > 32:
        raise ApiError("invalid_brush", "保护笔迹最多 32 条")
    normalized = []
    for stroke in strokes:
        if not isinstance(stroke, dict):
            raise ApiError("invalid_brush", "保护笔迹无效")
        points = stroke.get("points")
        width = integer(stroke.get("width"), "笔刷直径百分比", 1, 20)
        if not isinstance(points, list) or not 1 <= len(points) <= 256:
            raise ApiError("invalid_brush", "每条笔迹需要 1–256 个位置")
        for point in points:
            if (not isinstance(point, list) or len(point) != 2
                    or any(type(v) not in (int,float) or not 0 <= v <= 1 for v in point)):
                raise ApiError("invalid_brush", "笔迹坐标无效")
        normalized.append({"width": width, "points": points})
    return {**tool, **values, "shape": shape, "region": coords, "protect": normalized}


def region_pixels(size, region):
    w, h = size
    x, y = region["x"], region["y"]
    box = (int(w*x), int(h*y), min(w, math.ceil(w*(x+region["width"]))),
           min(h, math.ceil(h*(y+region["height"]))))
    width, height = box[2]-box[0], box[3]-box[1]
    if min(width, height) < 8 or width*height > 4_000_000:
        raise ApiError("region_size", "请框选宽高至少 8 像素、总面积不超过 400 万像素的单块皮肤")
    return box


def region_mask(size, shape, feather, strokes=(), full_size=None, origin=(0,0)):
    mask = Image.new("L", size)
    edge = round(min(size)*0.12*feather/100)
    bounds = (edge, edge, size[0]-1-edge, size[1]-1-edge)
    draw = ImageDraw.Draw(mask)
    if shape == "ellipse":
        draw.ellipse(bounds, fill=255)
    else:
        draw.rectangle(bounds, fill=255)
    if edge:
        mask = mask.filter(ImageFilter.GaussianBlur(edge/2))
    if strokes:
        draw = ImageDraw.Draw(mask)
        for stroke in strokes:
            width = max(1, round(min(full_size)*stroke["width"]/100))
            points = [(round(x*full_size[0])-origin[0], round(y*full_size[1])-origin[1])
                      for x,y in stroke["points"]]
            if len(points)>1:
                draw.line(points, fill=0, width=width, joint="curve")
            radius = width/2
            for x,y in [points[0],points[-1]]:
                draw.ellipse((x-radius,y-radius,x+radius,y+radius), fill=0)
    return mask


def apply_local(image, options):
    box = region_pixels(image.size, options["region"])
    size = (box[2]-box[0], box[3]-box[1])
    mask = region_mask(size, options["shape"], options["feather"],
                       options.get("protect", []), image.size, box[:2])
    if options.get("tool", "skin") != "skin":
        patch = edit_patch(image, box, options)
        image.paste(patch, box[:2], mask)
        return
    if not any(options[k] for k in ("smooth", "tone", "shine")):
        return
    original = image.crop(box)
    lum, blue, red = original.convert("YCbCr").split()
    # Strong local edges (lashes, hair, pronounced moles) receive less smoothing.
    soft_lum = lum.filter(ImageFilter.GaussianBlur(1.6))
    edge_weight = ImageChops.difference(lum, soft_lum).point(
        [round(255*max(0, 1 - i/18)*0.45*options["smooth"]/100) for i in range(256)])
    adjusted_lum = Image.composite(soft_lum, lum, edge_weight)
    # Reduce only upper luminance values, with a smooth roll-off.
    if options["shine"]:
        adjusted_lum = adjusted_lum.point([
            round(i - 28 * (max(0, i-160)/95)**2 * options["shine"]/100)
            for i in range(256)])
    if options["tone"]:
        radius = max(2, min(16, min(original.size)/32))
        strength = options["tone"]/100 * 0.65
        blue = Image.blend(blue, blue.filter(ImageFilter.GaussianBlur(radius)), strength)
        red = Image.blend(red, red.filter(ImageFilter.GaussianBlur(radius)), strength)
    target = Image.merge("YCbCr", (adjusted_lum, blue, red)).convert("RGB")
    # YCbCr round-trip rounding must not introduce a cast even in untouched flat areas.
    baseline = original.convert("YCbCr").convert("RGB")
    delta_up = ImageChops.subtract(target, baseline)
    delta_down = ImageChops.subtract(baseline, target)
    corrected = ImageChops.subtract(ImageChops.add(original, delta_up), delta_down)
    image.paste(corrected, box[:2], mask)
