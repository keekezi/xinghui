"""Compare the public entry point and its assets with the independently tested build."""
import hashlib
import json
from pathlib import Path
import re
import argparse
from urllib.request import Request, urlopen

folder = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("--solo-review", action="store_true")
output = folder.parent / "20261111-单人门店连续处理" if parser.parse_args().solo_review else folder
dist = folder.parents[1] / "frontend/dist"
origin = "https://image.fatesage.cn"

def read(route):
    request = Request(origin + route, headers={"Cache-Control": "no-cache"})
    with urlopen(request, timeout=25) as response:
        return response.read()

index = (dist / "index.html").read_bytes()
routes = ["/", *(url.decode() for url in re.findall(rb'(?:src|href)="(/assets/[^"]+)"', index))]
assert len(routes) >= 3
assert json.loads(read("/api/health"))["ok"]
hashes = {}
for route in routes:
    expected = index if route == "/" else (dist / route.lstrip("/")).read_bytes()
    actual = read(route)
    if actual != expected:
        raise RuntimeError("Public file differs from the tested build: " + route)
    hashes[route] = hashlib.sha256(actual).hexdigest()
report = {"origin": origin, "health": True, "sha256": hashes}
(output / "公网核对.json").write_text(json.dumps(report, indent=2), "utf-8")
print(json.dumps(report))
