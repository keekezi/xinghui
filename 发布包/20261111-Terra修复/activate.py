"""Single scoped Xinghui rollout. Validated staged release, consistent rollback anchor."""
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.request
import zipfile

base = Path("/srv/xinghui-image")
current = base / "current"
old = (base/"releases/20261110-c8f91a323dba").resolve(strict=True)
assert current.is_symlink() and current.resolve() == old and os.geteuid() == 0
archive = base/"tools"/("upgrade-"+digest+".zip")
assert hashlib.sha256(archive.read_bytes()).hexdigest()==digest
release = old.parent / ("20261111-"+digest[:12])
units = ["xinghui-web","xinghui-worker@1","xinghui-worker@2"]
backup_script = base / "tools/production_backup.py"
env_file = base/"shared/production.env"
def check(*args,**kwargs):
    return subprocess.run(list(args),check=True,**kwargs)
def busy():
    result = check("/usr/sbin/runuser","-u","postgres","--","psql","-XAt","xinghui_image","-c",
        "select count(*) from studio_job where status not in ('succeeded','failed','cancelled')",
        capture_output=True,text=True)
    return int(result.stdout.strip())
def switch(folder):
    link = base/("current.next-"+str(os.getpid()))
    link.symlink_to(folder)
    os.replace(link,current)
def atomic_file(path,data,mode):
    temp = path.with_suffix(".install-"+str(os.getpid()))
    temp.write_bytes(data)
    temp.chmod(mode)
    os.replace(temp,path)
def health():
    for _ in range(30):
        try:
            req=urllib.request.Request("http://127.0.0.1:8790/api/health",headers={"Host":"image.fatesage.cn","X-Forwarded-Proto":"https"})
            with urllib.request.urlopen(req,timeout=3) as r:
                if json.load(r)["ok"]: return
        except OSError: pass
        time.sleep(1)
    raise RuntimeError("web health probe failed")
lock=(base/"shared/backup.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
if action=="prepare":
    if not release.exists():
        shutil.copytree(old,release,symlinks=True,copy_function=os.link)
    with zipfile.ZipFile(archive) as z:
        for name in z.namelist():
            if name=="production_backup.py": continue
            dest=(release/name).resolve()
            assert dest.is_relative_to(release) and (name.startswith("backend/") and name.endswith(".py") or name.startswith("frontend/dist/") or name in ("scripts/desktop_assistant.py","scripts/desktop_api.py"))
            dest.parent.mkdir(parents=True,exist_ok=True)
            atomic_file(dest,z.read(name),0o644)
    print("staged",release.name)
elif action=="activate":
    assert release.is_dir()
    if busy(): raise RuntimeError("active production jobs; retry after drain")
    creds=json.load(sys.stdin)
    assert set(creds)=={"text_key"} and creds["text_key"]
    timestamp=datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup=base/"backups"/("upgrade-"+timestamp)
    backup.mkdir(mode=0o700)
    old_env=env_file.read_bytes()
    old_tool=backup_script.read_bytes()
    with (backup/"production.env").open("wb") as handle: handle.write(old_env)
    (backup/"production.env").chmod(0o600)
    (backup/"production_backup.py").write_bytes(old_tool)
    model_script = base/"tools/portrait-cpu-increment-r1/stage_signals.py"
    model_attempted = False
    check("systemctl","stop","xinghui-web")
    try:
        if busy(): raise RuntimeError("new jobs arrived during drain")
        check("systemctl","stop",*units[1:])
        with (backup/"database.dump").open("wb") as handle:
            check("/usr/sbin/runuser","-u","postgres","--","pg_dump","-Fc","xinghui_image",stdout=handle)
        check("pg_restore","--list",str(backup/"database.dump"),stdout=subprocess.DEVNULL)
        env={k:json.loads(v) for k,v in (line.split("=",1) for line in old_env.decode().splitlines() if line and not line.startswith("#"))}
        env["XINGHUI_TEXT_KEY"]=creds["text_key"]
        runenv={"PATH":"/usr/local/bin:/usr/bin:/bin","LANG":"C.UTF-8","PYTHONDONTWRITEBYTECODE":"1",**env}
        for args in [["check"],["migrate","--noinput"]]:
            check("/usr/sbin/runuser","-u","xinghui-image","--",str(release/"venv/bin/python"),"manage.py",*args,cwd=release/"backend",env=runenv)
        gid=env_file.stat().st_gid
        atomic_file(env_file,("".join(k+"="+json.dumps(v,ensure_ascii=False)+"\n" for k,v in env.items())).encode(),0o640)
        os.chown(env_file,0,gid)
        with zipfile.ZipFile(archive) as z:
            atomic_file(backup_script,z.read("production_backup.py"),0o700)
        model_attempted = True
        check("/usr/bin/python3","-I","-B",str(model_script),"enable-files","--scope","both")
        check("systemctl","daemon-reload")
        switch(release)
        check("systemctl","start",*units)
        health()
        check("systemctl","is-active",*units)
    except BaseException:
        if current.resolve()==release: switch(old)
        atomic_file(backup_script,old_tool,0o700)
        gid=env_file.stat().st_gid
        atomic_file(env_file,old_env,0o640)
        os.chown(env_file,0,gid)
        if model_attempted:
            check("/usr/bin/python3","-I","-B",str(model_script),"disable-files")
            check("systemctl","daemon-reload")
        check("systemctl","restart",*units)
        raise
    print(json.dumps({"release":release.name,"rollback":old.name,"backup":str(backup),"sha256":digest}))
