"""Ubuntu x86_64/CPython 3.12 专用。默认只核对；不连接网络、不控制线上服务。"""
import argparse
import hashlib
import json
import os
import platform
import subprocess
import sys
from pathlib import Path


HERE = Path(__file__).resolve().parent
BASE = Path("/srv/xinghui-image")
NODE = BASE/"tools/modnet-onnx-cpu-1.23.2-r1"
PRIVATE_MODELS = BASE/"shared/runtime/isolated-model-lab"
DROPIN = Path("/etc/systemd/system/xinghui-web.service.d/70-modnet-cpu.conf")
STATE = NODE/"activation-state.json"
MODEL_SHA = "07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9"
RUNTIME_ENV = BASE/"shared/modnet-cpu.env"
CHILD = NODE/"venv/bin/python"
NOTICE = "MODNet与ONNX发行说明.txt"
REGISTRY = "Linux轮子与来源.json"


def sha(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file,"sha256").hexdigest()


def safe_path(path):
    if path.is_symlink() or path.resolve()!=path:
        raise SystemExit("路径经过符号链接，停止：" + str(path))


def verified():
    metadata = json.loads((HERE/REGISTRY).read_text(encoding="utf-8"))
    if sha(HERE/"modnet.onnx")!=MODEL_SHA:
        raise SystemExit("模型摘要不匹配")
    filenames = {w["filename"] for w in metadata["wheels"]}
    if {p.name for p in (HERE/"wheels").iterdir()}!=filenames:
        raise SystemExit("轮子清单与目录不匹配")
    allowed = {"coloredlogs","flatbuffers","humanfriendly","mpmath","numpy","onnxruntime","packaging","pillow","protobuf","sympy"}
    if {w["name"].lower() for w in metadata["wheels"]}!=allowed:
        raise SystemExit("依赖超出仅 CPU 包白名单")
    for w in metadata["wheels"]:
        file = HERE/"wheels"/w["filename"]
        if file.parent!=HERE/"wheels" or sha(file)!=w["sha256"]:
            raise SystemExit("wheel 摘要不匹配")
    if set(metadata["files"])!={NOTICE,"MODNet-LICENSE.txt","requirements-cpu.lock","stage_modnet.py","部署与回滚.md"}:
        raise SystemExit("辅助文件清单异常")
    for name,expected in metadata["files"].items():
        if sha(HERE/name)!=expected:
            raise SystemExit("包文件摘要不匹配：" + name)
    return sha(HERE/REGISTRY)


def initialize():
    if os.geteuid()!=0 or platform.machine()!="x86_64" or sys.version_info[:2]!=(3,12):
        raise SystemExit("要求 Linux x86_64 系统 Python 3.12 和 root")
    for p in (BASE,BASE/"tools",BASE/"shared/runtime",NODE,PRIVATE_MODELS,DROPIN.parent,RUNTIME_ENV):
        safe_path(p)


def stage():
    stamp = verified()
    initialize()
    NODE.mkdir(mode=0o755,exist_ok=True)
    marker = NODE/"verified-build.sha256"
    if marker.exists() and marker.read_text().strip()!=stamp:
        raise SystemExit("同名节点材料不同，停止覆盖")
    if not marker.exists():
        if any(NODE.iterdir()):
            raise SystemExit("此节点目录包含未确认文件；请人工核对后再重试")
        # Mark the exact package before creating anything. An interrupted staging run can
        # resume only with this same package; service configuration is not touched.
        marker.write_text(stamp+"\n")
    subprocess.run([sys.executable,"-m","venv",str(NODE/"venv")],check=True)
    subprocess.run([str(CHILD),"-I","-m","pip","--disable-pip-version-check","install","--no-index",
                    "--no-cache-dir","--no-compile","--only-binary=:all:","--require-hashes",
                    "--find-links",str(HERE/"wheels"),"-r",str(HERE/"requirements-cpu.lock")],check=True)
    subprocess.run([str(CHILD),"-I","-m","pip","check"],check=True)
    for name in ("modnet.onnx",NOTICE,"MODNet-LICENSE.txt"):
        destination = NODE/name
        if destination.exists() and sha(destination)==sha(HERE/name): continue
        if destination.exists():
            raise SystemExit("节点原有文件不同，停止覆盖")
        import shutil
        shutil.copyfile(HERE/name,destination)
        destination.chmod(0o444)
    # Use CPU only and one synthetic RGB input. No imports from the website or private media.
    smoke = """import sys,numpy as np,onnxruntime as ort
o=ort.SessionOptions()
o.intra_op_num_threads=1
o.inter_op_num_threads=1
o.enable_cpu_mem_arena=False
o.enable_mem_pattern=False
s=ort.InferenceSession(sys.argv[1],o,providers=['CPUExecutionProvider'])
x=np.zeros((1,3,512,512),dtype=np.float32)
y=s.run(None,{s.get_inputs()[0].name:x})[0]
assert np.isfinite(y).all() and y.shape[-2:]==(512,512)
print('cpu-smoke',s.get_providers(),y.shape)
"""
    subprocess.run([str(CHILD),"-I","-B","-c",smoke,str(NODE/"modnet.onnx")],check=True)
    (NODE/"ready.sha256").write_text(stamp+"\n")
    print("暂存成功；未写线上配置，未切换服务。")


def managed():
    env = (f"STUDIO_LOCAL_MODEL_PYTHON={CHILD}\nSTUDIO_MODEL_PROFILE=small-cpu\n"
           "STUDIO_MODEL_DEVICE=cpu\nSTUDIO_MODEL_TOOLS=modnet_cutout,modnet_background\n").encode()
    drop = ("[Service]\nEnvironmentFile="+str(RUNTIME_ENV)+"\n").encode()
    return [(PRIVATE_MODELS/"modnet.onnx",None,MODEL_SHA),
            (RUNTIME_ENV,env,hashlib.sha256(env).hexdigest()),
            (DROPIN,drop,hashlib.sha256(drop).hexdigest())]


def enable_files():
    stamp = verified()
    initialize()
    if not (NODE/"ready.sha256").is_file() or (NODE/"ready.sha256").read_text().strip()!=stamp:
        raise SystemExit("节点尚未完成独立暂存与 CPU 验证")
    if sha(NODE/"modnet.onnx")!=MODEL_SHA: raise SystemExit("暂存权重摘要不符")
    files = managed()
    for path,_,expected in files:
        safe_path(path)
        if path.exists() and sha(path)!=expected:
            raise SystemExit("发现不同的原有配置，停止覆盖：" + str(path))
    if not STATE.exists():
        created = [str(path) for path,_,_ in files if not path.exists()]
        STATE.write_text(json.dumps(created))
    PRIVATE_MODELS.mkdir(exist_ok=True,mode=0o755)
    DROPIN.parent.mkdir(exist_ok=True,mode=0o755)
    for path,contents,_ in files:
        if path.exists(): continue
        if contents is None: os.link(NODE/"modnet.onnx",path)
        else:
            with path.open("xb") as out: out.write(contents)
            path.chmod(0o644)
    print("已准备开关文件；需运维执行 daemon-reload 及平滑重启 xinghui-web.service 后生效。")


def disable_files():
    initialize()
    if not STATE.exists():
        print("无本包创建的激活记录")
        return
    owned = json.loads(STATE.read_text())
    for path,_,expected in managed():
        safe_path(path)
        if str(path) in owned and path.exists() and sha(path)!=expected:
            raise SystemExit("文件已变化，停止撤销：" + str(path))
    for path,_,_ in reversed(managed()):
        if str(path) in owned: path.unlink(missing_ok=True)
    STATE.unlink()
    print("已撤销本包创建的开关文件；运维可执行 daemon-reload 与平滑重启。已生成的客户候选照常保存。")


if __name__=="__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=["verify","stage","enable-files","disable-files"],default="verify",nargs="?")
    action = parser.parse_args().action
    if action=="verify":
        print("verified manifest sha256",verified())
    elif action=="stage": stage()
    elif action=="enable-files": enable_files()
    else: disable_files()
