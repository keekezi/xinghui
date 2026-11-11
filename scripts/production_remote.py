"""星绘 S01 发布的固定主机 SSH 入口；不输出凭据，支持 UTF-8 脚本与二进制传输。"""
from __future__ import annotations

import argparse
import base64
import hashlib
from pathlib import Path
import shlex
import shutil
import subprocess
import sys

PROJECT = Path(__file__).resolve().parent.parent
WORKSPACE = PROJECT.parent
TARGET = "root@39.107.85.8"
EXPECTED_HOST_KEY = "SHA256:giB5kApIS7is7mjAVhBqtX8gtrasrvmOlj828lEEOfE"


def ssh_args() -> list[str]:
    root = WORKSPACE / "私密配置" / "服务器密钥"
    key, known = root / "fatesage_prod_20261019", root / "known_hosts"
    check = subprocess.run(["ssh-keygen", "-lf", str(known)], capture_output=True, text=True, check=True)
    if EXPECTED_HOST_KEY not in check.stdout:
        raise RuntimeError("S01 固定主机指纹不一致，停止连接")
    return [shutil.which("ssh") or "ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "UserKnownHostsFile=" + str(known), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
            "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3",
            "-i", str(key), TARGET]


def remote(command: str, payload: bytes | None = None, *, timeout: int = 1800, capture: bool = False) -> str:
    result = subprocess.run(ssh_args() + [command], input=payload, stdout=subprocess.PIPE if capture else None,
                            stderr=subprocess.PIPE if capture else None, timeout=timeout)
    if result.returncode:
        if capture:
            sys.stderr.write(result.stdout.decode("utf-8", "replace"))
            sys.stderr.write(result.stderr.decode("utf-8", "replace"))
        raise RuntimeError("S01 操作失败，退出码 " + str(result.returncode))
    return result.stdout.decode("utf-8", "replace") if capture else ""


def remote_python(source: str, payload: bytes | None = None, *, timeout: int = 1800, capture: bool = False) -> str:
    encoded = base64.b64encode(source.encode("utf-8")).decode("ascii")
    code = "import base64;exec(base64.b64decode(" + repr(encoded) + "))"
    return remote("python3 -c " + shlex.quote(code), payload, timeout=timeout, capture=capture)


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="action", required=True)
    c = sub.add_parser("command"); c.add_argument("command")
    s = sub.add_parser("script"); s.add_argument("path")
    u = sub.add_parser("upload"); u.add_argument("source"); u.add_argument("destination"); u.add_argument("--sha256")
    args = p.parse_args()
    if args.action == "command":
        remote(args.command)
    elif args.action == "script":
        source = (PROJECT / args.path).read_text(encoding="utf-8")
        remote_python(source)
    else:
        source = PROJECT / args.source
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if args.sha256 and digest != args.sha256:
            raise RuntimeError("发布文件 SHA256 不匹配")
        if not args.destination.startswith("/srv/xinghui-image/") or ".." in Path(args.destination).parts:
            raise RuntimeError("仅允许传入星绘专属发布目录")
        remote("sudo -n tee " + shlex.quote(args.destination) + " >/dev/null", data)
        print("已传输；SHA256=" + digest)


if __name__ == "__main__":
    main()
