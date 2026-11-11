import argparse
import hashlib
import json
from pathlib import Path
import sys
import zipfile

here=Path(__file__).resolve().parent
root=here.parents[1]
sys.path.insert(0,str(root/"scripts"))
from production_remote import remote,remote_python

archive=here/"xinghui-upgrade.zip"
action=argparse.ArgumentParser()
action.add_argument("phase",choices=["pack","prepare","activate","test"])
phase=action.parse_args().phase
if phase=="pack":
    records={}
    paths=[*sorted((root/"backend/studio").rglob("*.py")),*sorted((root/"backend/config").rglob("*.py")),
        root/"scripts/desktop_assistant.py",root/"scripts/desktop_api.py",root/"backend/serve.py",root/"backend/manage.py",*sorted(p for p in (root/"frontend/dist").rglob("*") if p.is_file()),root/"scripts/production_backup.py"]
    from dotenv import dotenv_values
    secrets=[v.encode() for k,v in dotenv_values(root/"backend/.env").items() if v and ("KEY" in k or "PASSWORD" in k) and len(v)>8]
    with zipfile.ZipFile(archive,"w",zipfile.ZIP_DEFLATED) as z:
        for p in paths:
            name="production_backup.py" if p.name=="production_backup.py" else p.relative_to(root).as_posix()
            data=p.read_bytes()
            if any(secret in data for secret in secrets): raise RuntimeError("private data detected")
            z.writestr(name,data)
            records[name]=hashlib.sha256(data).hexdigest()
    (here/"文件白名单.json").write_text(json.dumps(records,indent=2,ensure_ascii=False),encoding="utf-8")
digest=hashlib.sha256(archive.read_bytes()).hexdigest()
if phase=="prepare":
    remote("umask 077 && cat > /srv/xinghui-image/tools/upgrade-"+digest+".zip",archive.read_bytes())
if phase in ("prepare","activate"):
    source="action="+repr(phase)+"\ndigest="+repr(digest)+"\n"+(here/"activate.py").read_text("utf-8")
    payload=None
    if phase=="activate":
        from dotenv import dotenv_values
        payload=json.dumps({"text_key":dotenv_values(root/"backend/.env")["XINGHUI_TEXT_KEY"]}).encode()
    report=remote_python(source,payload,capture=True,timeout=600)
    (here/(phase+".log")).write_text(report,encoding="utf-8")
    print(report)
elif phase=="test":
    # Production test workflow uses only isolated DB, role and runtime; bind CURRENT to staged release.
    src=(root/"scripts/production_release.py").read_text("utf-8")
    src=src.replace('CURRENT = BASE / "current"', 'CURRENT = BASE / "releases" / '+repr("20261111-"+digest[:12]))
    src=src.replace("phase = sys.argv[1]","phase = 'test'")
    log=remote_python(src,b"{}",capture=True,timeout=900)
    (here/"隔离PostgreSQL.log").write_text(log,encoding="utf-8")
    print(log[-1300:])
else: print(digest)
