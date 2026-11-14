"""打包、隔离验证及发布已授权的星绘维护版本；SSH 统一走服务器别名。"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import shlex
import subprocess
import zipfile

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
ARCHIVE = HERE / "release.zip"
BACKEND = ["studio/worker.py", "studio/provider.py", "studio/billing.py", "studio/serializers.py",
           "studio/tests_worker.py", "studio/tests_billing.py", "studio/tests_delivery_export.py"]

def remote(source, payload=b"", timeout=180):
    encoded = base64.b64encode(source.encode()).decode()
    command = "python3 -c " + shlex.quote("import base64;exec(base64.b64decode(" + repr(encoded) + "))")
    r = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                        "fatesage-web", command], input=payload, capture_output=True, timeout=timeout)
    if r.returncode:
        print(r.stdout.decode("utf-8", "replace"))
        print(r.stderr.decode("utf-8", "replace"))
        raise SystemExit(r.returncode)
    return r.stdout.decode()

parser = argparse.ArgumentParser()
parser.add_argument("action", choices=["pack", "stage", "pgcheck", "publish", "verify"])
args = parser.parse_args()
if args.action == "pack":
    files = [PROJECT / "backend" / name for name in BACKEND]
    files += [PROJECT / "frontend/dist/index.html", *sorted((PROJECT / "frontend/dist/assets").glob("*"))]
    with zipfile.ZipFile(ARCHIVE, "w", zipfile.ZIP_DEFLATED) as z:
        for f in files:
            z.write(f, f.relative_to(PROJECT).as_posix())
    print(hashlib.sha256(ARCHIVE.read_bytes()).hexdigest())
else:
    payload = ARCHIVE.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    release = "20261114-" + digest[:12]
    preamble = f"release_name={release!r}\nexpected_digest={digest!r}\n"
    if args.action == "verify":
        from urllib.request import Request, urlopen
        import re
        origin = "https://image.fatesage.cn"
        dist = PROJECT / "frontend/dist"
        index = (dist / "index.html").read_bytes()
        def read(route):
            with urlopen(Request(origin+route, headers={"Cache-Control":"no-cache"}), timeout=25) as r:
                return r.read()
        assert json.loads(read("/api/health"))["ok"]
        routes = ["/", *[s.decode() for s in re.findall(rb'(?:src|href)="(/assets/[^"]+)"', index)]]
        hashes = {}
        for route in routes:
            actual = read(route)
            assert actual == (index if route == "/" else (dist / route.lstrip("/")).read_bytes()), route
            hashes[route] = hashlib.sha256(actual).hexdigest()
        report = {"release":release, "health":True, "sha256":hashes}
        (HERE / "公网核对.json").write_text(json.dumps(report, indent=2), "utf-8")
        print(json.dumps(report))
    else:
        source = preamble + (HERE / (args.action + "_server.py")).read_text("utf-8")
        result = remote(source, payload if args.action == "stage" else b"", timeout=600)
        (HERE / (args.action + "-结果.log")).write_text(result, "utf-8")
        print(result)
