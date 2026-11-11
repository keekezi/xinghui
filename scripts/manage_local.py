"""本机服务启停；独立文件锁、原子进程登记、等待在途任务自然完成。"""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.request
import psutil
from dotenv import dotenv_values

ROOT=Path(__file__).resolve().parent.parent
BACKEND=ROOT/"backend"
RUNTIME=BACKEND/"runtime"
RUNTIME.mkdir(parents=True,exist_ok=True)
REGISTRY=RUNTIME/"local-processes.json"
STOP_REQUEST=RUNTIME/"worker-stop.request"
PYTHON=BACKEND/".venv"/("Scripts/python.exe" if os.name=="nt" else "bin/python")
PORT=8790
BASE=f"http://127.0.0.1:{PORT}"
try: sys.stdout.reconfigure(encoding="utf-8")
except AttributeError: pass

@contextmanager
def management_lock():
    with (RUNTIME/"local-management.lock").open("a+b") as handle:
        if handle.tell()==0:
            handle.write(b"0");handle.flush()
        handle.seek(0)
        try:
            if os.name=="nt":
                import msvcrt
                msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError:
            raise SystemExit("另一个本项目启停操作正在进行，请等待其完成。")
        try: yield
        finally:
            handle.seek(0)
            if os.name=="nt":
                import msvcrt
                msvcrt.locking(handle.fileno(),msvcrt.LK_UNLCK,1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(),fcntl.LOCK_UN)

def records():
    try:
        value=json.loads(REGISTRY.read_text(encoding="utf-8"))
        return value if isinstance(value,list) else []
    except (OSError,ValueError): return []
def write_records(value):
    temp=REGISTRY.with_suffix(".tmp")
    temp.write_text(json.dumps(value,indent=2),encoding="utf-8")
    os.replace(temp,REGISTRY)
def owned_process(record):
    try:
        proc=psutil.Process(int(record["pid"]))
        if abs(proc.create_time()-float(record["created"]))>1:return None
        if Path(proc.cwd()).resolve()!=BACKEND.resolve():return None
        expected=str((BACKEND/("serve.py" if record["kind"]=="web" else "manage.py")).resolve()).lower()
        args=[str(x).lower() for x in proc.cmdline()]
        if expected not in args:return None
        if record["kind"]!="web" and "runworker" not in args:return None
        return proc
    except (psutil.Error,KeyError,ValueError):return None
def healthy():
    try:
        with urllib.request.urlopen(BASE+"/api/health",timeout=2) as response:
            return json.loads(response.read()).get("app") in ("xinghui-studio","guangxu-studio")
    except Exception:return False
def occupied():
    with socket.socket() as sock:return sock.connect_ex(("127.0.0.1",PORT))==0
def kill_owned(record):
    proc=owned_process(record)
    if proc:
        try:
            proc.terminate()
            try:proc.wait(timeout=8)
            except psutil.TimeoutExpired:proc.kill();proc.wait(timeout=5)
        except psutil.NoSuchProcess:pass

def stop(force=False):
    current=records()
    STOP_REQUEST.write_text(str(time.time()),encoding="ascii")
    env=dotenv_values(BACKEND/".env")
    grace=max(30,int(env.get("IMAGE_REQUEST_TIMEOUT","240"))*2+90)
    deadline=time.monotonic()+grace
    announced=False
    while not force:
        active=[r for r in current if r["kind"]!="web" and owned_process(r)]
        if not active:break
        if not announced:
            print("已停止领取新任务，正在等待在途请求保存结果后退出。",flush=True);announced=True
        if time.monotonic()>=deadline:
            write_records([r for r in current if owned_process(r)])
            raise SystemExit("在途任务仍未退出，已保留进程登记。可等待后再停止；确需强停请使用 stop --force，未收到响应的调用将进入结果核对。")
        time.sleep(.5)
    stopped=0
    for record in current:
        if owned_process(record):
            kill_owned(record);stopped+=1
    write_records([r for r in current if owned_process(r)])
    print(json.dumps({"stopped":stopped,"forced":force,"note":"已完成有记录任务的保存；强停且尚无响应记录的请求只核对原结果，不自动重发。"},ensure_ascii=False))

def spawn(kind):
    command=[str(PYTHON),str(BACKEND/"serve.py")] if kind=="web" else [str(PYTHON),str(BACKEND/"manage.py"),"runworker"]
    options={"cwd":str(BACKEND),"stdin":subprocess.DEVNULL}
    if os.name=="nt":options["creationflags"]=subprocess.DETACHED_PROCESS|subprocess.CREATE_NEW_PROCESS_GROUP
    else:options["start_new_session"]=True
    env=os.environ.copy();env.update(PYTHONUNBUFFERED="1",PYTHONIOENCODING="utf-8",BIND_HOST="127.0.0.1",PORT=str(PORT))
    with (RUNTIME/(kind+".log")).open("ab",buffering=0) as log:
        proc=subprocess.Popen(command,stdout=log,stderr=log,env=env,**options)
    try:
        process=psutil.Process(proc.pid)
        return {"pid":process.pid,"created":process.create_time(),"kind":kind}
    except Exception:
        if proc.poll() is None:
            proc.terminate()
            try:proc.wait(timeout=8)
            except subprocess.TimeoutExpired:proc.kill()
        raise

def start(allow_unbuilt=False):
    live=[r for r in records() if owned_process(r)]
    if not any(r["kind"]=="web" for r in live) and occupied():
        raise SystemExit("8790端口被未登记进程占用。请自行关闭占用应用；不会结束其他进程。")
    if not live:
        if not allow_unbuilt:
            npm="npm.cmd" if os.name=="nt" else "npm"
            if not (ROOT/"frontend"/"node_modules").exists():subprocess.run([npm,"ci"],cwd=ROOT/"frontend",check=True)
            subprocess.run([npm,"run","build"],cwd=ROOT/"frontend",check=True)
        subprocess.run([str(PYTHON),"manage.py","migrate","--noinput"],cwd=BACKEND,check=True)
        subprocess.run([str(PYTHON),"manage.py","init_studio","--preview"],cwd=BACKEND,check=True)
    STOP_REQUEST.unlink(missing_ok=True)
    write_records(live)
    new=[]
    try:
        if not any(r["kind"]=="web" for r in live):
            item=spawn("web");live.append(item);new.append(item);write_records(live)
        for _ in range(30):
            if healthy():break
            time.sleep(.3)
        else:raise RuntimeError("HTTP服务未就绪，请检查backend/runtime/web.log")
        for number in (1,2):
            kind=f"worker{number}"
            if not any(r["kind"]==kind for r in live):
                item=spawn(kind);live.append(item);new.append(item);write_records(live)
        time.sleep(.25)
        if any(not owned_process(r) for r in new):raise RuntimeError("服务进程启动后退出，请查看本项目runtime日志")
    except Exception:
        # 所有成功启动的进程已登记；回滚采用同一正常停止流程，避免丢失付费响应。
        stop()
        raise
    print(json.dumps({"url":BASE,"healthy":True,"workers":sum(r["kind"]!="web" for r in live),"account_file":str(RUNTIME/"预览账号.txt")},ensure_ascii=False))

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("action",choices=("start","stop","status","restart"))
    parser.add_argument("--allow-unbuilt",action="store_true")
    parser.add_argument("--force",action="store_true",help="仅确需强制结束进程时使用；无响应的在途调用将进入结果核对")
    args=parser.parse_args()
    if args.action=="status":
        print(json.dumps({"url":BASE,"healthy":healthy(),"stopping":STOP_REQUEST.exists(),"processes":[{"kind":r["kind"],"pid":r["pid"],"running":bool(owned_process(r))} for r in records()]},ensure_ascii=False));return
    with management_lock():
        if args.action in ("stop","restart"):stop(args.force)
        if args.action in ("start","restart"):start(args.allow_unbuilt)
if __name__=="__main__":main()

