"""Activate the isolated web patch; keep workers running their in-flight renders."""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import zipfile

base = Path("/srv/xinghui-image")
current = base / "current"
baseline = base / "releases/20261111-224904cabfa8"
payload = sys.stdin.buffer.read()
digest = hashlib.sha256(payload).hexdigest()
if digest != expected_digest:
    raise RuntimeError("package hash mismatch")
lock = (base / "shared/backup.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
if not current.is_symlink() or current.resolve(strict=True) != baseline:
    raise RuntimeError("production baseline has changed")
release = baseline.parent / ("20261111-" + digest[:12])

def switch(path):
    link = base / ("web-release-" + str(os.getpid()))
    link.symlink_to(path)
    link.replace(current)

def probe(path):
    request = urllib.request.Request("http://127.0.0.1:8790" + path, headers={
        "Host": "image.fatesage.cn", "X-Forwarded-Proto": "https",
    })
    with urllib.request.urlopen(request, timeout=3) as response:
        return response.read()

with zipfile.ZipFile(io.BytesIO(payload)) as archive:
    names = archive.namelist()
    if not {"frontend/dist/index.html", "backend/studio/views_jobs.py"}.issubset(names):
        raise RuntimeError("missing entry point")
    for name in names:
        if not re.fullmatch(r"backend/studio/views_jobs\.py|frontend/dist/(?:index\.html|assets/[\w.-]+\.(?:js|css))", name):
            raise RuntimeError("unexpected patch file")
    compile(archive.read("backend/studio/views_jobs.py"), "views_jobs.py", "exec")
    index = archive.read("frontend/dist/index.html")
    assets = re.findall(rb'(?:src|href)="(/assets/[^"]+)"', index)
    if not assets or any("frontend/dist" + asset.decode() not in names for asset in assets):
        raise RuntimeError("incomplete frontend build")
    shutil.copytree(baseline, release, symlinks=True, copy_function=os.link)
    for name in names:
        target = release / name
        if not target.resolve().is_relative_to(release):
            raise RuntimeError("file outside release")
        temp = target.with_name(target.name + ".incoming")
        temp.write_bytes(archive.read(name))
        temp.chmod(0o644)
        temp.replace(target)

switch(release)
try:
    subprocess.run(["systemctl", "restart", "xinghui-web"], check=True)
    for attempt in range(35):
        try:
            if json.loads(probe("/api/health"))["ok"] and probe("/") == index:
                break
        except OSError:
            pass
        time.sleep(1)
    else:
        raise RuntimeError("new release failed health check")
    subprocess.run(["systemctl", "is-active", "--quiet", "xinghui-web"], check=True)
except BaseException:
    switch(baseline)
    subprocess.run(["systemctl", "restart", "xinghui-web"], check=True)
    raise
print(json.dumps({"release":release.name, "rollback":baseline.name, "sha256":digest}))
