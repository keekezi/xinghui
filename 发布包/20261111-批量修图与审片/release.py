"""Pack the changed web endpoint and browser assets, then activate the verified patch."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import zipfile

folder = Path(__file__).resolve().parent
project = folder.parents[1]
sys.path.insert(0, str(project / "scripts"))
from production_remote import remote_python

parser = argparse.ArgumentParser()
parser.add_argument("action", choices=("pack", "publish"))
parser.add_argument("--solo-review", action="store_true", help="发布单人门店连续审片补丁")
args = parser.parse_args()
output = folder.parent / "20261111-单人门店连续处理" if args.solo_review else folder
output.mkdir(exist_ok=True)
archive = output / "batch-review.zip"
if args.action == "pack":
    paths = [project / "backend/studio/views_jobs.py", project / "frontend/dist/index.html"]
    paths.extend(sorted((project / "frontend/dist/assets").glob("*")))
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for path in paths:
            bundle.write(path, path.relative_to(project).as_posix())
    print(hashlib.sha256(archive.read_bytes()).hexdigest())
else:
    payload = archive.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    baseline = "20261111-ad0264a14ba9" if args.solo_review else "20261111-224904cabfa8"
    source = f"expected_digest = {digest!r}\nexpected_baseline = {baseline!r}\n" + (folder / "activate.py").read_text("utf-8")
    result = remote_python(source, payload, capture=True)
    print(result)
    (output / "上线结果.json").write_text(json.dumps(json.loads(result), indent=2), "utf-8")
