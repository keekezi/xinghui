"""在已核验的 S01 为星绘安装隔离依赖；保留既有 Caddy 与 fatesage 服务。"""
import datetime
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess

BASE = Path("/srv/xinghui-image")


def run(args, **kwargs):
    print("执行：" + " ".join(str(x) for x in args), flush=True)
    return subprocess.run([str(x) for x in args], check=True, **kwargs)


if os.geteuid() != 0 or os.uname().nodename != "iZw4sxp5o683taZ":
    raise RuntimeError("仅允许在已核验 S01 以 root 执行")
if subprocess.run(["pgrep", "-x", "postgres"], stdout=subprocess.PIPE).returncode == 0 and not (BASE / "shared/infrastructure.json").exists():
    raise RuntimeError("发现预检以外的 PostgreSQL 进程，先核实归属")
for name in ["tools", "releases", "shared", "backups"]:
    (BASE / name).mkdir(parents=True, exist_ok=True)
BASE.chmod(0o755)
for name in ["tools", "releases"]:
    (BASE / name).chmod(0o755)
for name in ["shared", "backups"]:
    (BASE / name).chmod(0o700)
try:
    account = pwd.getpwnam("xinghui-image")
    if account.pw_dir != str(BASE):
        raise RuntimeError("同名服务账户归属不符")
except KeyError:
    run(["useradd", "--system", "--home-dir", str(BASE), "--shell", "/usr/sbin/nologin", "xinghui-image"])

# 仅增加本项目所有的 swap，原 fstab 和既有 swap 保持原样。
swap = BASE / "shared/system.swap"
fstab = Path("/etc/fstab")
backup = BASE / "backups/fstab.before-xinghui"
if not backup.exists():
    shutil.copy2(str(fstab), str(backup))
    backup.chmod(0o600)
if not swap.exists():
    run(["fallocate", "-l", "2G", swap])
    swap.chmod(0o600)
    run(["mkswap", swap])
active = Path("/proc/swaps").read_text()
if str(swap) not in active:
    run(["swapon", swap])
entry = str(swap) + " none swap sw 0 0"
if entry not in fstab.read_text().splitlines():
    with fstab.open("a") as f:
        f.write("\n# xinghui-image dedicated swap; remove only with this project\n" + entry + "\n")

previous = {}
for name in ["caddy", "fatesage"]:
    previous[name] = subprocess.run(["systemctl", "show", name, "--property=MainPID", "--value"],
                                    stdout=subprocess.PIPE, text=True, check=True).stdout.strip()
env = dict(os.environ, DEBIAN_FRONTEND="noninteractive", NEEDRESTART_MODE="l")
run(["apt-get", "update"], env=env)
run(["apt-get", "-y", "--no-install-recommends", "install", "python3.12-venv", "postgresql-16", "postgresql-client-16"], env=env)
after = {}
for name in previous:
    after[name] = subprocess.run(["systemctl", "show", name, "--property=MainPID", "--value"],
                                 stdout=subprocess.PIPE, text=True, check=True).stdout.strip()
    run(["systemctl", "is-active", name])
report = {"host":"S01 / 39.107.85.8", "time":datetime.datetime.now(datetime.timezone.utc).isoformat(),
          "existing_pids_before":previous, "existing_pids_after":after,
          "existing_processes_unchanged":previous==after, "swap":str(swap)}
(BASE / "shared/infrastructure.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
run(["python3.12", "--version"])
run(["/usr/lib/postgresql/16/bin/postgres", "--version"])
print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)

