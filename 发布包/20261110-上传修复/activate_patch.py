"""Install a verified, additive Xinghui patch. Retain the old release and asset hashes."""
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

BASE = Path("/srv/xinghui-image")
current = BASE / "current"
old = current.resolve(strict=True)
payload = sys.stdin.buffer.read()
digest = hashlib.sha256(payload).hexdigest()
if digest != EXPECTED_DIGEST or old.parent != BASE / "releases" or old.name != EXPECTED_RELEASE:
    raise SystemExit("release baseline or package mismatch")
lock = (BASE / "tools/patch.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
if old != current.resolve():
    raise SystemExit("current changed")
new = old.parent / ("20261110-" + digest[:12])
with zipfile.ZipFile(io.BytesIO(payload)) as z:
    for name in z.namelist():
        if not re.fullmatch(r"(backend/studio/views_assets\.py|frontend/dist/(index\.html|assets/[\w.-]+\.(js|css)))", name):
            raise SystemExit("unexpected patch path")
    if new.exists():
        raise SystemExit("release already exists")
    shutil.copytree(old, new, symlinks=True, copy_function=os.link)
    for name in z.namelist():
        target = new / name
        data = z.read(name)
        tmp = target.with_suffix(target.suffix + ".incoming")
        tmp.write_bytes(data)
        tmp.chmod(0o644)
        tmp.replace(target)

def switch(target):
    link = BASE / ("current-" + str(os.getpid()))
    link.symlink_to(target)
    link.replace(current)
    subprocess.run(["systemctl", "restart", "xinghui-web"], check=True)

try:
    switch(new)
    for _ in range(35):
        try:
            request = urllib.request.Request("http://127.0.0.1:8790/api/health",headers={"Host":"image.fatesage.cn","X-Forwarded-Proto":"https"})
            with urllib.request.urlopen(request,timeout=3) as response:
                assert json.load(response)["ok"]
            break
        except Exception:
            time.sleep(1)
    else:
        raise RuntimeError("new release failed health check")
except Exception:
    switch(old)
    raise
print(json.dumps({"current":new.name,"rollback":old.name,"sha256":digest}))
