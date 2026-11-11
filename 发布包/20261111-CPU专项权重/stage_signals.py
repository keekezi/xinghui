"""在既有 MODNet CPU 节点旁暂存已审核权重。只显式执行 enable-files 才写开关。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE=Path(__file__).resolve().parent
SITE=Path("/srv/xinghui-image")
NODE=SITE/"tools/portrait-signals-20261111-r1"
PYTHON=SITE/"tools/modnet-onnx-cpu-1.23.2-r1/venv/bin/python"
WEIGHTS=SITE/"shared/runtime/isolated-model-lab"
ENV=SITE/"shared/portrait-signals.env"
DROP=Path("/etc/systemd/system/xinghui-web.service.d/80-portrait-signals.conf")
STATE=NODE/"activation.json"
MODELS={
    "intel-sr1032.onnx":"59878561399cf3db74f1c1a9b4e9f6e196aa112e0d52f68a1d351c5da18f785f",
    "face_detection_yunet_2023mar.onnx":"8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    "face_recognition_sface_2021dec.onnx":"0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"}
LICENSES=["专项来源与安装说明.md","Intel-APACHE-2.0.txt","SFace-APACHE-2.0.txt","YuNet-MIT.txt","Intel官方模型清单.yml"]


def digest(path):
    with path.open("rb") as handle: return hashlib.file_digest(handle,"sha256").hexdigest()


def safe(path):
    if path.resolve()!=path or path.is_symlink(): raise SystemExit("检测到非预期链接："+str(path))


def verify():
    for name,expected in MODELS.items():
        if digest(HERE/name)!=expected: raise SystemExit("权重摘要错误："+name)
    for name in LICENSES:
        if not (HERE/name).is_file(): raise SystemExit("缺少："+name)
    print("三份专项权重摘要正确")


def stage():
    verify()
    safe(NODE)
    NODE.mkdir(exist_ok=True,mode=0o755)
    for name in [*MODELS,*LICENSES]:
        target=NODE/name
        safe(target)
        if target.exists():
            if digest(target)!=digest(HERE/name): raise SystemExit("同名暂存内容不同："+name)
            continue
        with tempfile.NamedTemporaryFile(dir=NODE,delete=False) as out:
            tmp=Path(out.name)
            try:
                with (HERE/name).open("rb") as inp: shutil.copyfileobj(inp,out)
                out.flush()
                os.fsync(out.fileno())
            except BaseException:
                tmp.unlink(missing_ok=True)
                raise
        try:
            if digest(tmp)!=digest(HERE/name): raise SystemExit("写入摘要错误")
            tmp.chmod(0o444)
            os.link(tmp,target)
        finally: tmp.unlink(missing_ok=True)
    smoke="""import sys, numpy as np, onnxruntime as ort
from pathlib import Path
root=Path(sys.argv[1])
opt=ort.SessionOptions(); opt.log_severity_level=3; opt.intra_op_num_threads=1; opt.inter_op_num_threads=1; opt.enable_cpu_mem_arena=False; opt.enable_mem_pattern=False
for model in sys.argv[2:]:
    s=ort.InferenceSession(str(root/model),opt,providers=['CPUExecutionProvider'])
    vals={}
    for i in s.get_inputs():
        shape=([1,3,32,32] if i.name=='v1' else [1,3,128,128]) if model.startswith('intel') else i.shape
        vals[i.name]=np.zeros(shape,dtype=np.float32)
    result=s.run(None,vals)
    assert all(np.isfinite(x).all() for x in result)
    print(model,[(o.shape) for o in result])
    del s,result
"""
    subprocess.run([str(PYTHON),"-I","-B","-c",smoke,str(NODE),*MODELS],check=True)
    (NODE/"ready").write_text("verified\n")
    print("暂存和 CPU 真推理完成，未切换服务。")


def plan(scope):
    keys=["modnet_cutout","modnet_background"]
    files=[]
    if scope in {"sr","both"}:
        keys.append("intel_sr4"); files.append("intel-sr1032.onnx")
    if scope in {"qc","both"}:
        keys.append("face_qc"); files.extend(["face_detection_yunet_2023mar.onnx","face_recognition_sface_2021dec.onnx"])
    items=[(WEIGHTS/name,None,MODELS[name]) for name in files]
    for path,data in [(ENV,("STUDIO_MODEL_TOOLS="+",".join(keys)+"\n").encode()),
                      (DROP,("[Service]\nEnvironmentFile="+str(ENV)+"\n").encode())]:
        items.append((path,data,hashlib.sha256(data).hexdigest()))
    return items


def enable(scope):
    if not (NODE/"ready").is_file() or not PYTHON.is_file(): raise SystemExit("先用既有模型解释器完成 stage")
    if not (WEIGHTS/"modnet.onnx").is_file(): raise SystemExit("既有 MODNet 节点未就绪")
    items=plan(scope)
    for path,data,expected in items:
        safe(path)
        if data is None and digest(NODE/path.name)!=expected: raise SystemExit("暂存权重已变化")
        if path.exists() and digest(path)!=expected: raise SystemExit("同名文件不同，停止："+str(path))
    if STATE.exists():
        if json.loads(STATE.read_text())["scope"]!=scope: raise SystemExit("先撤销上一组专项开关")
    else:
        STATE.write_text(json.dumps({"scope":scope,"created":[str(p) for p,_,_ in items if not p.exists()]}))
    DROP.parent.mkdir(exist_ok=True,mode=0o755)
    for path,data,_ in items:
        if path.exists(): continue
        if data is None: os.link(NODE/path.name,path)
        else:
            with path.open("xb") as out: out.write(data)
            path.chmod(0o644)
    print("专项文件已就绪；由运维决定何时 reload/restart xinghui-web。")


def disable():
    if not STATE.exists(): return
    saved=json.loads(STATE.read_text())
    items=plan(saved["scope"])
    for path,_,expected in items:
        safe(path)
        if str(path) in saved["created"] and path.exists() and digest(path)!=expected:
            raise SystemExit("专项文件已有其他修改，停止撤销")
    for path,_,_ in reversed(items):
        if str(path) in saved["created"]: path.unlink(missing_ok=True)
    STATE.unlink()
    print("只撤销本次专项权重与开关；原 MODNet 配置保留。由运维决定 Web 刷新时机。")


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=["verify","stage","enable-files","disable-files"],nargs="?",default="verify")
    parser.add_argument("--scope",choices=["sr","qc","both"],default="both")
    args=parser.parse_args()
    if args.action=="verify": verify()
    else:
        if os.name!="posix" or os.geteuid()!=0: raise SystemExit("此操作需要在目标 Linux 节点由 root 执行")
        if args.action=="stage": stage()
        elif args.action=="enable-files": enable(args.scope)
        else: disable()
