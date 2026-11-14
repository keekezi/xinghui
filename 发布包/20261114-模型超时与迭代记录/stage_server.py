import fcntl
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import sys
import zipfile

base = Path("/srv/xinghui-image")
baseline = base / "releases/20261111-a66cfec5992d"
target = base / "releases" / release_name
if (base / "current").resolve() != baseline or target.exists():
    raise RuntimeError("基线已改变或候选目录已存在，停止覆盖")
if not re.fullmatch(r"20261114-[a-f0-9]{12}", release_name):
    raise RuntimeError("发布目录无效")
lock = (base / "shared/backup.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
data = sys.stdin.buffer.read()
if hashlib.sha256(data).hexdigest() != expected_digest:
    raise RuntimeError("发布包校验失败")
with zipfile.ZipFile(io.BytesIO(data)) as z:
    names = z.namelist()
    if len(set(names)) != len(names):
        raise RuntimeError("重复文件")
    for name in names:
        if not re.fullmatch(r"backend/studio/(?:worker|provider|billing|serializers|tests_worker|tests_billing|tests_delivery_export)\.py|frontend/dist/(?:index\.html|assets/[\w.-]+\.(?:js|css))", name):
            raise RuntimeError("白名单外文件")
        if name.endswith(".py"): compile(z.read(name), name, "exec")
    shutil.copytree(baseline, target, symlinks=True, copy_function=__import__("os").link)
    hashes = {}
    for name in names:
        path = target / name
        if not path.resolve().is_relative_to(target):
            raise RuntimeError("路径超出候选目录")
        content = z.read(name)
        incoming = path.with_name(path.name+".incoming")
        incoming.write_bytes(content);incoming.chmod(0o644);incoming.replace(path)
        hashes[name] = hashlib.sha256(content).hexdigest()
report = {"release":release_name, "baseline":baseline.name, "sha256":expected_digest, "files":hashes}
(target / "patch-manifest.json").write_text(json.dumps(report), "utf-8")
print(json.dumps(report))
