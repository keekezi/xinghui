"""Build a server release from an explicit source allowlist; excludes all local runtime data."""
import argparse
import hashlib
import json
import tarfile
from datetime import datetime, timezone
from pathlib import Path
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tag", default=datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S"))
    args = parser.parse_args()
    if not args.tag or any(c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_" for c in args.tag):
        raise SystemExit("Invalid release tag")
    target = ROOT / "发布包" / "20261109-正式上线"
    target.mkdir(parents=True, exist_ok=True)
    dist = ROOT / "frontend" / "dist"
    if not (dist / "index.html").is_file():
        raise SystemExit("Build frontend before packaging")
    files = [ROOT / "backend" / name for name in ("manage.py", "serve.py", "requirements.txt", "requirements-lock.txt")]
    for folder in ("config", "studio"):
        files += sorted(p for p in (ROOT / "backend" / folder).rglob("*.py") if "__pycache__" not in p.parts)
    files += sorted(p for p in dist.rglob("*") if p.is_file())
    private = dotenv_values(ROOT / "backend" / ".env")
    forbidden = [str(private[k]).encode() for k in ("IMAGE_API_KEY", "DJANGO_SECRET_KEY", "PREVIEW_ADMIN_PASSWORD", "PREVIEW_STUDIO_PASSWORD") if private.get(k)]
    records = []
    for path in files:
        content = path.read_bytes()
        if any(token in content for token in forbidden):
            raise SystemExit("Private configuration detected in release input; packaging refused")
        records.append({"path": path.relative_to(ROOT).as_posix(), "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()})
    archive = target / f"xinghui-image-{args.tag}.tar.gz"
    if archive.exists():
        raise SystemExit("Release archive already exists; use a new tag")
    with tarfile.open(archive, "w:gz") as tar:
        for path in files:
            info = tar.gettarinfo(str(path), arcname=path.relative_to(ROOT).as_posix())
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.mode = 0o644
            with path.open("rb") as stream:
                tar.addfile(info, stream)
    result = {"created_at": datetime.now(timezone.utc).isoformat(), "archive": str(archive.relative_to(ROOT)),
              "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(), "bytes": archive.stat().st_size,
              "private_data_included": False, "file_count": len(records), "files": records}
    (target / f"xinghui-image-{args.tag}.manifest.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k:v for k,v in result.items() if k!="files"}, ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
