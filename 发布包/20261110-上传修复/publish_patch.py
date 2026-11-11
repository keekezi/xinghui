"""Build and publish only changed release files for this incident."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import zipfile

folder = Path(__file__).resolve().parent
root = folder.parents[1]
sys.path.insert(0, str(root / "scripts"))
from production_remote import remote_python

parser = argparse.ArgumentParser()
parser.add_argument("stage",choices=["hotfix","upgrade"])
parser.add_argument("baseline")
parser.add_argument("--publish",action="store_true")
args = parser.parse_args()
out = folder if args.stage == "hotfix" else root / "发布包/20261110-局部修饰"
out.mkdir(exist_ok=True)
manifest = json.loads(next((root / "发布包/20261109-正式上线").glob("*verified.manifest.json")).read_text("utf-8"))
known = {row["path"]:row["sha256"] for row in manifest["files"]}
files = [root/"frontend/dist/index.html", *sorted((root/"frontend/dist/assets").glob("*"))]
if args.stage == "hotfix":
    files.append(root/"backend/studio/views_assets.py")
patch = out / (args.stage+".zip")
if not args.publish:
    with zipfile.ZipFile(patch,"w",zipfile.ZIP_DEFLATED) as z:
        for path in files:
            name = path.relative_to(root).as_posix()
            if known.get(name) != hashlib.sha256(path.read_bytes()).hexdigest():
                z.write(path,name)
    with zipfile.ZipFile(patch) as z:
        print(z.namelist())
else:
    data = patch.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    src = "EXPECTED_RELEASE="+repr(args.baseline)+"\nEXPECTED_DIGEST="+repr(digest)+"\n"+(folder/"activate_patch.py").read_text("utf-8-sig")
    result = remote_python(src,data,capture=True)
    (out/"上线结果.json").write_text(result,encoding="utf-8")
    print(result)
