"""固定模型子进程入口。只由 model_port 用服务端白名单参数启动。"""
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

WEIGHTS = {
    "matting": ("modnet.onnx","07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9"),
    "sr": ("realesr-general-x4v3.pth","8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292"),
    "sr_onnx": ("realesr-general-x4v3.onnx","8000b415238d47226ca7a879f07cb67f938c1fce031ad9c67c1d7cdd4ae379b1"),
    "intel_sr4": ("intel-sr1032.onnx","59878561399cf3db74f1c1a9b4e9f6e196aa112e0d52f68a1d351c5da18f785f"),
    "detect": ("face_detection_yunet_2023mar.onnx","8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    "recognize": ("face_recognition_sface_2021dec.onnx","0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
}
MODULES = {"modnet_cutout":("matting",), "modnet_background":("matting",),
           "realesrgan":("sr",),"intel_sr4":("intel_sr4",),"face_qc":("detect","recognize")}


def checked(root, key):
    filename, expected = WEIGHTS[key]
    path = (root/filename).resolve(strict=True)
    if path.parent != root:
        raise ValueError("invalid model location")
    with path.open("rb") as file:
        if hashlib.file_digest(file,"sha256").hexdigest() != expected:
            raise ValueError("model hash mismatch")
    return path


def ort_cpu(path, small):
    import onnxruntime as ort
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    opts.intra_op_num_threads = 1 if small else 2
    opts.inter_op_num_threads = 1
    if small:
        opts.enable_cpu_mem_arena = False
        opts.enable_mem_pattern = False
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    return ort.InferenceSession(str(path),opts,providers=["CPUExecutionProvider"])


def matte(image, path, small=False):
    import numpy as np
    from PIL import Image
    session = ort_cpu(path,small)
    # Pad rather than distort portrait/landscape geometry for the 512px inference canvas.
    scale = 512/max(image.size)
    scaled = image.resize((max(1,round(image.width*scale)),max(1,round(image.height*scale))),Image.Resampling.LANCZOS)
    canvas = Image.new("RGB",(512,512))
    left, top = (512-scaled.width)//2,(512-scaled.height)//2
    canvas.paste(scaled,(left,top))
    array = np.asarray(canvas,dtype=np.float32)/127.5-1
    alpha = session.run(None,{session.get_inputs()[0].name:array.transpose(2,0,1)[None]})[0].squeeze()
    mask = Image.fromarray((np.clip(alpha,0,1)*255).astype(np.uint8))
    return mask.crop((left,top,left+scaled.width,top+scaled.height)).resize(image.size,Image.Resampling.BILINEAR)


def superresolve(image,path):
    import numpy as np
    import torch
    from PIL import Image
    from spandrel import ModelLoader
    if image.width*image.height > 1_000_000:
        raise ValueError("超分输入超过 100 万像素")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    torch.set_num_threads(2)
    state = torch.load(path,map_location="cpu",weights_only=True)
    model = ModelLoader().load_from_state_dict(state).to(device).eval()
    if model.scale != 4: raise ValueError("模型倍率异常")
    result = Image.new("RGB",(image.width*4,image.height*4))
    tile, overlap = 192,32
    with torch.inference_mode():
        for y in range(0,image.height,tile):
            for x in range(0,image.width,tile):
                r,b = min(x+tile,image.width),min(y+tile,image.height)
                left,top = max(0,x-overlap),max(0,y-overlap)
                padded = image.crop((left,top,min(image.width,r+overlap),min(image.height,b+overlap)))
                data = np.asarray(padded,dtype=np.float32)/255
                tensor = torch.from_numpy(data.transpose(2,0,1)[None]).to(device)
                prediction = model(tensor)[0].permute(1,2,0).clamp(0,1).mul(255).round().byte().cpu().numpy()
                center = Image.fromarray(prediction).crop(((x-left)*4,(y-top)*4,(r-left)*4,(b-top)*4))
                result.paste(center,(x*4,y*4))
    return result, device


def superresolve_cpu(image,path,intel=False):
    import numpy as np
    from PIL import Image
    session = ort_cpu(path,True)
    result = Image.new("RGB",(image.width*4,image.height*4))
    # 32 3x3 hidden convolutions plus input/output convolutions: pad enough neighbouring
    # samples to avoid visible tile seams, without reflecting the physical image edges.
    tile,halo = (96,16) if intel else (128,36)
    for y in range(0,image.height,tile):
        for x in range(0,image.width,tile):
            r,b = min(x+tile,image.width),min(y+tile,image.height)
            l,t = max(0,x-halo),max(0,y-halo)
            patch = image.crop((l,t,min(r+halo,image.width),min(b+halo,image.height)))
            if intel:
                # Intel's published graph accepts BGR pixel values and a bicubic BGR reference.
                enlarged = patch.resize((patch.width*4,patch.height*4),Image.Resampling.BICUBIC)
                low = np.asarray(patch,dtype=np.float32)[...,::-1].transpose(2,0,1)[None]
                high = np.asarray(enlarged,dtype=np.float32)[...,::-1].transpose(2,0,1)[None]
                prediction = session.run(None,{"v1":low,"v0":high})[0][0][::-1]
            else:
                array = np.asarray(patch,dtype=np.float32)/255
                prediction = session.run(["output"],{"rgb":array.transpose(2,0,1)[None]})[0][0]
            middle = prediction[:,(y-t)*4:(b-t)*4,(x-l)*4:(r-l)*4].transpose(1,2,0)
            result.paste(Image.fromarray(np.rint(middle.clip(0,1)*255).astype(np.uint8)),(x*4,y*4))
    return result




def main():
    started = time.monotonic()
    from PIL import Image
    tool, model_root, private_dir, source_path, peer_path, color, phase = sys.argv[1:]
    weights = Path(model_root).resolve(strict=True)
    private = Path(private_dir).resolve(strict=True)
    directory = Path.cwd().resolve(strict=True)
    if directory.parent != private/".model-work" or tool not in MODULES:
        raise ValueError("invalid work path")
    source = Path(source_path).resolve(strict=True)
    if not source.is_relative_to(private/"tenants"):
        raise ValueError("private input required")
    sys.path.insert(0,str(Path(__file__).resolve().parent))
    from matte_stream import MATTE_TOOLS, composite, decode_source
    if phase=="decode" and tool in MATTE_TOOLS:
        decode_source(source,directory)
        return
    if phase=="face-guide" and tool=="face_qc":
        with Image.open(source) as raw:
            if raw.width*raw.height>60*1024**2: raise ValueError("底图像素超出此模型上限")
            raw.draft("RGB",(640,640))
            raw.thumbnail((512,512),Image.Resampling.LANCZOS)
            raw.convert("RGB").save(directory/"face-guide.png")
        return
    if phase!="run":
        raise ValueError("invalid phase")
    small = os.getenv("STUDIO_MODEL_PROFILE")=="small-cpu"
    keys = ("sr_onnx",) if small and tool=="realesrgan" else MODULES[tool]
    paths = {k:checked(weights,k) for k in keys}
    def read_source(value, limit, allow_temporary=False):
        path = Path(value).resolve(strict=True)
        if not path.is_relative_to(private/"tenants") and not (allow_temporary and path.parent==directory):
            raise ValueError("private input required")
        with Image.open(path) as raw:
            if raw.width*raw.height>limit:
                raise ValueError("底图像素超出此模型上限")
            return raw.convert("RGB")
    limit = 1_000_000 if tool=="intel_sr4" else (262144 if small else (1_000_000 if tool=="realesrgan" else 16_000_000))
    if tool in MATTE_TOOLS:
        before = Image.open(directory/"guide.png").convert("RGB")
    elif tool=="face_qc":
        before = read_source(directory/"face-guide.png",512*512,True)
    else:
        before = read_source(source_path,limit)
    if small and tool=="realesrgan" and max(before.size)>512:
        raise ValueError("低内存模式要求输入长边不超过 512 像素")
    metrics = {"tool":tool,"profile":"small-cpu" if small else "standard"}
    if tool=="face_qc":
        from face_signal import compare
        metrics.update(compare(before,read_source(peer_path,16_000_000,True),paths,ort_cpu))
    else:
        if tool=="intel_sr4":
            image = superresolve_cpu(before,paths["intel_sr4"],intel=True)
            metrics.update(device="onnxruntime-cpu", model="Intel OMZ 1032", tile=96)
        elif tool=="realesrgan":
            if small:
                image,device = superresolve_cpu(before,paths["sr_onnx"]),"onnxruntime-cpu"
            else:
                image,device = superresolve(before,paths["sr"])
            metrics["device"] = device
        else:
            from PIL import ImageStat
            alpha = matte(before,paths["matting"],small)
            coverage = ImageStat.Stat(alpha).mean[0]/255
            metrics["foreground_fraction"] = round(coverage,4)
            if coverage<.005 or coverage>.995:
                raise ValueError("人像前景过少或覆盖几乎整图，请检查素材后使用手工选区")
            if not re.fullmatch(r"#[0-9a-fA-F]{6}",color): raise ValueError("颜色无效")
            metrics.update(composite(directory,alpha,before,tool,color))
        if tool not in MATTE_TOOLS:
            image.save(directory/"result.png","PNG",compress_level=2)
    try:
        import psutil
        memory = psutil.Process(os.getpid()).memory_info()
        metrics["resident_mb_at_end"] = round(memory.rss/1048576,1)
        if hasattr(memory,"peak_wset"): metrics["peak_working_set_mb"] = round(memory.peak_wset/1048576,1)
    except ImportError:
        pass
    metrics["processing_seconds"] = round(time.monotonic()-started,3)
    (directory/"metrics.json").write_text(json.dumps(metrics,ensure_ascii=False),encoding="utf-8")


if __name__=="__main__":
    try:
        main()
    except ValueError as exc:
        allowed = {"超分输入超过 100 万像素","底图像素超出此模型上限","人像前景过少或覆盖几乎整图，请检查素材后使用手工选区",
                   "可用磁盘不足以生成原尺寸结果，请释放空间后重试","底图格式或像素超过工作图限制"}
        reason = str(exc) if str(exc) in allowed else "模型参数或完整性校验失败"
        print(reason,file=sys.stderr)
        sys.exit(2)
