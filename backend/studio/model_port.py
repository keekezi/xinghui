"""固定本地模型端口。Web 进程不用加载模型框架，不接收客户指定路径或命令。"""
import hashlib
import json
import os
import subprocess
import shutil
import tempfile
import time
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

from django.conf import settings
from PIL import Image
import psutil
from .helpers import ApiError
from .model_runner import MODULES, WEIGHTS

RUNNER = Path(__file__).with_name("model_runner.py").resolve()
LOCAL_INTERPRETER = Path("D:/ai绘画相关/ComfyUI-aki(1)/ComfyUI-aki-v3/python/python.exe")
DEPENDENCIES = {"modnet_cutout":("onnxruntime","PIL","numpy"), "modnet_background":("onnxruntime","PIL","numpy"),
                "realesrgan":("torch","spandrel","PIL","numpy"), "intel_sr4":("onnxruntime","PIL","numpy"), "face_qc":("onnxruntime","PIL","numpy")}
MIN_MEMORY = {"modnet_cutout":780, "modnet_background":780, "realesrgan":2400, "intel_sr4":350, "face_qc":550}


def small_cpu():
    return os.getenv("STUDIO_MODEL_PROFILE")=="small-cpu"


def memory_minimum(tool):
    if small_cpu():
        return {"modnet_cutout":350,"modnet_background":350,"realesrgan":300,"intel_sr4":350,"face_qc":360}[tool]
    return MIN_MEMORY[tool]


def interpreter():
    configured = os.environ.get("STUDIO_LOCAL_MODEL_PYTHON","")
    if configured:
        path = Path(configured)
        if not path.is_absolute():
            return None
        return path if path.is_file() else None
    if settings.LOCAL_PREVIEW and os.name=="nt" and LOCAL_INTERPRETER.is_file():
        return LOCAL_INTERPRETER
    return None


def weights_root():
    return (Path(settings.RUNTIME_DIR)/"isolated-model-lab").resolve()


def child_env():
    # Keep dynamic-library search paths needed by the installed interpreter. No application
    # tokens, database URLs, client credentials or user-controlled Python import paths cross.
    safe = {k:v for k,v in os.environ.items() if k.upper() in {
        "PATH","SYSTEMROOT","WINDIR","TEMP","TMP","TMPDIR","LD_LIBRARY_PATH","CUDA_PATH",
        "PROGRAMFILES","PROGRAMFILES(X86)","SYSTEMDRIVE","LOCALAPPDATA"}}
    safe.update(CUDA_CACHE_DISABLE="1", HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", OMP_NUM_THREADS="2")
    if os.getenv("STUDIO_MODEL_DEVICE")=="cpu":
        safe["CUDA_VISIBLE_DEVICES"]="-1"
    if small_cpu():
        safe.update(STUDIO_MODEL_PROFILE="small-cpu",CUDA_VISIBLE_DEVICES="-1",OMP_NUM_THREADS="1")
    return safe


@lru_cache(maxsize=4)
def packages(executable, stamp):
    names = ["onnxruntime","PIL","numpy","torch","spandrel","cv2"]
    code = "import importlib.util,json;print(json.dumps([k for k in "+repr(names)+" if importlib.util.find_spec(k)]))"
    try:
        p = subprocess.run([executable,"-I","-B","-c",code],capture_output=True,check=True,timeout=8,env=child_env())
        return set(json.loads(p.stdout))
    except (OSError,subprocess.SubprocessError,ValueError):
        return set()


@lru_cache(maxsize=24)
def matches(path,size,modified,expected):
    with Path(path).open("rb") as handle:
        return hashlib.file_digest(handle,"sha256").hexdigest()==expected


def status(tool):
    if not settings.LOCAL_PREVIEW and tool not in os.getenv("STUDIO_MODEL_TOOLS","").split(","):
        return "此节点尚未启用此模型"
    exe = interpreter()
    if exe is None:
        return "此节点尚未配置独立模型解释器"
    try:
        deps = ("onnxruntime","PIL","numpy") if small_cpu() and tool=="realesrgan" else DEPENDENCIES[tool]
        if set(deps)-packages(str(exe),exe.stat().st_mtime_ns):
            return "此节点的独立模型依赖尚未就绪"
        root = weights_root()
        keys = ("sr_onnx",) if small_cpu() and tool=="realesrgan" else MODULES[tool]
        for key in keys:
            filename,expected = WEIGHTS[key]
            path = (root/filename).resolve(strict=True)
            if path.parent!=root:
                return "模型位置无效"
            stat = path.stat()
            if not matches(str(path),stat.st_size,stat.st_mtime_ns,expected):
                return "模型权重校验失败"
    except OSError:
        return "此节点尚未安装已核验的模型权重"
    return ""


@contextmanager
def model_slot(root):
    file = (root/"inference.lock").open("a+b")
    try:
        if os.name=="nt":
            import msvcrt
            file.seek(0)
            if not file.read(1):
                file.seek(0)
                file.write(b"0")
                file.flush()
            file.seek(0)
            acquire = lambda: msvcrt.locking(file.fileno(),msvcrt.LK_NBLCK,1)
        else:
            import fcntl
            acquire = lambda: fcntl.flock(file.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
        try:
            acquire()
        except OSError:
            raise ApiError("model_busy","本机模型正在处理另一张照片，请稍后重试",429) from None
        yield
    finally:
        file.close()


def checked_source(field):
    private = Path(settings.PRIVATE_STORAGE_ROOT).resolve()
    path = Path(field.path).resolve(strict=True)
    if not path.is_relative_to(private/"tenants"/str(field.instance.tenant_id)):
        raise ApiError("private_source_required","模型输入必须来自已授权的项目照片",403)
    return path


def expire_abandoned_work(scratch,active):
    # A Web restart can kill the parent before TemporaryDirectory has a chance to clean up.
    known={"source.rgb","geometry.json","guide.png","face-guide.png","result.png","metrics.json","preview.jpg","comparison.png"}
    cutoff=time.time()-900
    for directory in scratch.glob("run-*"):
        if directory==active or directory.is_symlink() or not directory.is_dir():
            continue
        try:
            if directory.stat().st_mtime>=cutoff: continue
            entries=list(directory.iterdir())
            if any(p.name not in known or p.is_symlink() or not p.is_file() for p in entries): continue
            for p in entries: p.unlink()
            directory.rmdir()
        except (FileNotFoundError,PermissionError):
            continue


class StreamedCandidate:
    """PNG already encoded in bounded memory; hand its stream to Django without decoding it."""
    def __init__(self, directory, size):
        self.size = size
        self.file = directory/"result.png"
        self.extension = ".png"
        self.thumbnail = directory/"preview.jpg"
        self.guide = directory/"guide.png"

    def save(self,file,*args,**kwargs):
        with self.file.open("rb") as source:
            shutil.copyfileobj(source,file,256*1024)

    def copy(self):
        with Image.open(self.thumbnail) as image:
            return image.copy()

    @classmethod
    def base_version(cls,field):
        item=cls.__new__(cls)
        item.file=checked_source(field)
        item.extension=item.file.suffix.lower()
        if item.extension not in {".jpg",".jpeg",".png"}:
            raise ApiError("invalid_base","无法恢复该格式的工作底图",422)
        with Image.open(item.file) as img: item.size=img.size
        parent=field.instance
        thumb=getattr(parent,"output_thumbnail",None) or getattr(parent,"thumbnail",None)
        if not thumb: raise ApiError("missing_thumbnail","底图缺少可复核缩略图",422)
        item.thumbnail=checked_source(thumb)
        return item


def execute(args,work,available):
    deadline = time.monotonic()+80
    started = time.monotonic()
    web = psutil.Process()
    base = web.memory_info().rss
    combined = base
    floor = available()
    with tempfile.TemporaryFile() as log:
        with subprocess.Popen(args,cwd=work,env=child_env(),stdout=subprocess.DEVNULL,stderr=log,
                              creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0)) as child:
            try:
                process = psutil.Process(child.pid)
                while child.poll() is None:
                    try:
                        used = process.memory_info().rss
                        combined = max(combined,web.memory_info().rss+used)
                    except psutil.NoSuchProcess:
                        break
                    if small_cpu():
                        floor = min(floor,available())
                        if floor < 96*1024**2 or used > 300*1024**2:
                            raise ApiError("model_memory","可用内存接近保护线，本次模型处理已停止",503)
                    if time.monotonic()>deadline:
                        raise ApiError("model_timeout","模型达到本机处理时限，未保存本次结果",504)
                    try:
                        child.wait(timeout=.08)
                    except subprocess.TimeoutExpired:
                        pass
            finally:
                if child.poll() is None:
                    child.kill()
                child.wait()
        if child.returncode:
            known = {"超分输入超过 100 万像素","底图像素超出此模型上限","人像前景过少或覆盖几乎整图，请检查素材后使用手工选区",
                     "可用磁盘不足以生成原尺寸结果，请释放空间后重试","底图格式或像素超过工作图限制"}
            log.seek(0)
            message = log.read(2048).decode("utf-8","replace").strip()
            raise ApiError("model_failed",message if message in known else "模型未生成有效结果，请检查节点配置或使用手工修图",422)
    return {"web_rss_at_start_mb":round(base/1048576,1),"sampled_combined_peak_mb":round(combined/1048576,1),
            "child_wall_seconds":round(time.monotonic()-started,3)}


@contextmanager
def run_model(tool, source, available, *, color="#ffffff", comparison=None):
    reason = status(tool)
    if reason:
        raise ApiError("model_unavailable",reason,503)
    if available() < memory_minimum(tool)*1024**2:
        raise ApiError("model_memory","当前节点可用内存不足，暂不能执行这种模型",503)
    private = Path(settings.PRIVATE_STORAGE_ROOT).resolve()
    scratch = private/".model-work"
    scratch.mkdir(mode=0o700,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch,prefix="run-") as folder:
        work = Path(folder)
        peer = work/"comparison.png"
        with model_slot(scratch):
            expire_abandoned_work(scratch,work)
            if comparison is not None:
                # Keep only a bounded comparison copy. No biometric descriptors are stored.
                if isinstance(comparison,StreamedCandidate):
                    replica = comparison.copy()
                    replica.thumbnail((512,512),Image.Resampling.LANCZOS)
                    with Image.open(comparison.guide) as original:
                        original.thumbnail((512,512),Image.Resampling.LANCZOS)
                        original.save(work/"face-guide.png")
                else:
                    scale=min(1,512/max(comparison.size))
                    replica=comparison.resize(tuple(max(1,round(v*scale)) for v in comparison.size),Image.Resampling.LANCZOS)
                replica.save(peer,"PNG")
                replica.close()
            args = [str(interpreter()),"-I","-B","-X","utf8",str(RUNNER),tool,str(weights_root()),str(private),
                    str(checked_source(source)),str(peer) if comparison is not None else "",color]
            try:
                decode_metrics = None
                if tool in {"modnet_cutout","modnet_background"}:
                    decode_metrics = execute(args+["decode"],work,available)
                if tool=="face_qc" and not (work/"face-guide.png").is_file():
                    decode_metrics = execute(args+["face-guide"],work,available)
                peak = execute(args+["run"],work,available)
                if decode_metrics:
                    peak["decode"] = decode_metrics
            except OSError:
                raise ApiError("model_unavailable","本机模型解释器无法启动",503) from None
        metadata_path = work/"metrics.json"
        if not metadata_path.is_file() or metadata_path.stat().st_size>8192:
            raise ApiError("invalid_model_result","模型结果信息无效",502)
        metrics = json.loads(metadata_path.read_text(encoding="utf-8"))
        metrics.update(peak)
        if metrics.get("tool")!=tool:
            raise ApiError("invalid_model_result","模型结果来源不匹配",502)
        if tool=="face_qc":
            yield None,metrics
        else:
            result_path = work/"result.png"
            matting = tool in {"modnet_cutout","modnet_background"}
            byte_limit = 260*1024**2 if matting else 70*1024**2
            if not result_path.is_file() or result_path.stat().st_size>byte_limit:
                raise ApiError("invalid_model_result","模型输出超过本机限制",502)
            with Image.open(result_path) as result:
                pixel_limit = 60*1024**2 if matting else 16_000_000
                if result.format!="PNG" or result.width*result.height>pixel_limit:
                    raise ApiError("invalid_model_result","模型返回的图片格式或尺寸无效",502)
                yield (StreamedCandidate(work,result.size) if matting else result),metrics
