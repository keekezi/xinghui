"""星绘 S01 发布协调器；供应商密钥与正式密码通过 SSH 标准输入，绝不输出到终端。"""
from __future__ import annotations
import argparse
import datetime
import hashlib
import json
from pathlib import Path
import secrets
import shlex

from production_remote import PROJECT, remote


def upload_script(name: str) -> str:
    path = PROJECT / "scripts" / name
    destination = "/srv/xinghui-image/tools/" + name
    remote("tee " + shlex.quote(destination) + " >/dev/null", path.read_bytes())
    remote("chmod 700 " + shlex.quote(destination))
    return destination


def run_phase(name: str, phase: str = "", payload: dict | None = None, timeout: int = 1800) -> str:
    path = upload_script(name)
    command = "python3 " + shlex.quote(path) + (" " + shlex.quote(phase) if phase else "")
    result = remote(command, json.dumps(payload or {}, ensure_ascii=False).encode("utf-8"), timeout=timeout, capture=True)
    labels = {"install":"版本安装", "initialize":"正式初始化", "test":"PostgreSQL回归",
              "bootstrap":"管理员初始化", "services":"服务启动", "caddy":"Caddy增量上线",
              "inspect":"上线状态", "production_database.py":"环境配置", "production_backup.py":"备份恢复",
              "production_verify.py":"只读公网与供应商核验"}
    label = labels.get(phase or name, phase or name)
    evidence = PROJECT / "docs/验收/20261109-正式上线"
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / (label + ".log")).write_text(result, encoding="utf-8")
    print(result)
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="phase", required=True)
    sub.add_parser("configure")
    install = sub.add_parser("install")
    install.add_argument("--package", required=True)
    install.add_argument("--sha256", required=True)
    for phase in ["initialize", "bootstrap", "test", "services", "caddy", "backup", "inspect", "verify"]:
        sub.add_parser(phase)
    args = parser.parse_args()
    if args.phase == "configure":
        from dotenv import dotenv_values
        values = dotenv_values(PROJECT / "backend/.env")
        allowed = {"IMAGE_API_BASE_URL", "IMAGE_API_KEY", "IMAGE_MODEL", "IMAGE_ALLOWED_DOWNLOAD_HOSTS",
                   "IMAGE_REQUEST_TIMEOUT", "IMAGE_UNKNOWN_TIMEOUT", "IMAGE_DAILY_CALL_LIMIT"}
        incoming = {key:str(values[key]) for key in allowed if values.get(key) is not None}
        run_phase("production_database.py", payload=incoming)
    elif args.phase == "install":
        package = PROJECT / args.package
        data = package.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest != args.sha256:
            raise RuntimeError("发布包 SHA256 不一致")
        destination = "/srv/xinghui-image/tools/release-" + digest[:12] + ".tar.gz"
        remote("tee " + shlex.quote(destination) + " >/dev/null", data, timeout=180)
        run_phase("production_release.py", "install", {"archive":destination, "sha256":digest}, timeout=1800)
    elif args.phase == "bootstrap":
        path = PROJECT / "backend/runtime/正式管理员凭据.txt"
        if path.exists():
            credentials = json.loads(path.read_text(encoding="utf-8"))
            if credentials.get("url") != "https://image.fatesage.cn":
                raise RuntimeError("正式凭据属于不同站点，停止覆盖")
        else:
            credentials = {"url":"https://image.fatesage.cn", "email":"admin@studio.local",
                           "password":secrets.token_urlsafe(27),
                           "created_at":datetime.datetime.now(datetime.timezone.utc).isoformat()}
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(credentials, ensure_ascii=False, indent=2), encoding="utf-8")
        run_phase("production_release.py", "bootstrap", {"password":credentials["password"]})
        print("正式管理员凭据已保存在本机私密运行目录；未输出密码。")
    elif args.phase in ["initialize", "test"]:
        run_phase("production_release.py", args.phase, timeout=1800)
    elif args.phase == "backup":
        run_phase("production_backup.py", payload={"verify_restore":True,"install_timer":True}, timeout=3600)
    elif args.phase == "verify":
        run_phase("production_verify.py", timeout=300)
    else:
        run_phase("production_activate.py", args.phase, timeout=2400)


if __name__ == "__main__":
    main()

