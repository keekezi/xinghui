"""空闲发布：锁定、停写复核、元数据备份、切换、健康检查及失败回滚。"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
from urllib.request import Request, urlopen

base = Path("/srv/xinghui-image")
current = base / "current"
baseline = base / "releases/20261111-a66cfec5992d"
target = base / "releases" / release_name
manifest = json.loads((target / "patch-manifest.json").read_text())
if manifest["sha256"] != expected_digest or current.resolve() != baseline:
    raise RuntimeError("发布基线不符")
if json.loads((target / "patch-pg-passed.json").read_text()) != {"sha256":expected_digest,"passed":True}:
    raise RuntimeError("候选 PostgreSQL 验证未通过")
for name, digest in manifest["files"].items():
    if hashlib.sha256((target/name).read_bytes()).hexdigest() != digest:
        raise RuntimeError("候选文件变化")
lock = (base / "shared/backup.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
units = ["xinghui-web","xinghui-worker@1","xinghui-worker@2"]
def run(*args):
    return subprocess.run(args, check=True, capture_output=True).stdout
def pending():
    value = run("runuser","-u","postgres","--","psql","-X","-At","xinghui_image","-c",
        "SELECT count(*) FROM studio_job WHERE status NOT IN ('succeeded','failed','cancelled');")
    return int(value.strip())
def switch(path):
    link=base/("patch-switch-"+str(os.getpid()))
    link.symlink_to(path);link.replace(current)
if pending():
    raise RuntimeError("仍有未终结任务，本次未停止服务")
for unit in units: run("systemctl","is-active","--quiet",unit)
stopped = False
backup = base / "backups" / ("release-"+release_name)
try:
    run("systemctl","stop","xinghui-web");stopped=True
    if pending(): raise RuntimeError("停写复核发现新任务，恢复旧版后再发布")
    run("systemctl","stop",*units[1:])
    backup.mkdir(mode=0o700)
    with (backup/"database.dump").open("wb") as f:
        subprocess.run(["runuser","-u","postgres","--","pg_dump","-Fc",
            "--exclude-table-data=public.django_session",
            "--exclude-table-data=public.studio_uploadsession","xinghui_image"],stdout=f,check=True)
    (backup/"database.dump").chmod(0o600)
    run("pg_restore","--list",str(backup/"database.dump"))
    shutil.copy2(base/"shared/production.env",backup/"production.env")
    (backup/"production.env").chmod(0o600)
    (backup/"manifest.json").write_text(json.dumps({"release":baseline.name,
        "dump_sha256":hashlib.sha256((backup/"database.dump").read_bytes()).hexdigest(),
        "media_changed":False,"schema_changed":False}))
    switch(target)
    run("systemctl","start",*units)
    expected=(target/"frontend/dist/index.html").read_bytes()
    for _ in range(30):
        try:
            def probe(route):
                with urlopen(Request("http://127.0.0.1:8790"+route,headers={
                    "Host":"image.fatesage.cn","X-Forwarded-Proto":"https"}),timeout=3) as r:return r.read()
            if json.loads(probe("/api/health"))["ok"] and probe("/")==expected:break
        except OSError:pass
        time.sleep(1)
    else:raise RuntimeError("新版本健康检查失败")
    for unit in units: run("systemctl","is-active","--quiet",unit)
except BaseException:
    if current.resolve()==target:switch(baseline)
    if stopped:subprocess.run(["systemctl","start",*units],check=True)
    raise
print(json.dumps({"release":release_name,"rollback":baseline.name,"backup":str(backup),
    "schema_changed":False,"media_changed":False,"services":"active"}))
