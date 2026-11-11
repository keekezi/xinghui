"""星绘 S01 服务、Caddy 最小增量配置与脱敏上线检查。"""
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = Path("/srv/xinghui-image")
CURRENT = BASE / "current"
CADDY = Path("/etc/caddy/Caddyfile")
ORIGINAL_CADDY_SHA = "b3a4102446d2267098f9abee0abbe7dbf22a732919c2aaeec63f5d59466531eb"
phase = sys.argv[1]
payload = json.load(sys.stdin)
if os.geteuid() != 0 or os.uname().nodename != "iZw4sxp5o683taZ":
    raise RuntimeError("生产主机身份不符")


def capture(args):
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if r.returncode:
        raise RuntimeError("命令执行失败：" + " ".join(args[:3]) + "\n" + r.stdout[-3000:])
    return r.stdout.strip()


def write_unit(name, content):
    path = Path("/etc/systemd/system") / name
    if path.exists() and "Xinghui Image" not in path.read_text():
        raise RuntimeError("服务单元名已有其他用途，拒绝覆盖")
    path.write_text(content, encoding="utf-8")
    path.chmod(0o644)


def probe(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method="HEAD"), timeout=12) as r:
            return {"url":url, "status":r.status, "final_url":r.url}
    except urllib.error.HTTPError as exc:
        return {"url":url, "status":exc.code}
    except Exception as exc:
        return {"url":url, "error":str(exc)}


if phase == "services":
    if not (CURRENT / "backend/manage.py").exists():
        raise RuntimeError("缺少正式发布")
    worker_source = (CURRENT / "backend/studio/management/commands/runworker.py").read_text()
    if "request_graceful_stop" not in worker_source or "should_stop" not in worker_source:
        raise RuntimeError("正式包缺少逐项停止修复")
    common = """[Unit]
Description=Xinghui Image {description}
After=network.target postgresql@16-main.service
Requires=postgresql@16-main.service

[Service]
Type=simple
User=xinghui-image
Group=xinghui-image
WorkingDirectory=/srv/xinghui-image/current/backend
EnvironmentFile=/srv/xinghui-image/shared/production.env
Environment=PYTHONUNBUFFERED=1
Environment=PYTHONDONTWRITEBYTECODE=1
ExecStart=/srv/xinghui-image/current/venv/bin/python {command}
Restart=on-failure
RestartSec=5s
KillSignal=SIGTERM
KillMode=control-group
TimeoutStopSec={timeout}
UMask=0027
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/srv/xinghui-image/shared/runtime
MemoryHigh={memory_high}
MemoryMax=768M
CPUWeight=50
OOMScoreAdjust=200

[Install]
WantedBy=multi-user.target
"""
    write_unit("xinghui-web.service", common.format(description="Web", command="serve.py", timeout="180s", memory_high="256M"))
    write_unit("xinghui-worker@.service", common.format(description="Worker %i", command="manage.py runworker --poll 2", timeout="1800s", memory_high="384M"))
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", "xinghui-web", "xinghui-worker@1", "xinghui-worker@2"], check=True)
    for _ in range(30):
        with socket.socket() as s:
            s.settimeout(1)
            if s.connect_ex(("127.0.0.1",8790)) == 0:
                break
        time.sleep(1)
    else:
        raise RuntimeError("Web 回环端口未就绪")
    print(capture(["systemctl", "is-active", "xinghui-web", "xinghui-worker@1", "xinghui-worker@2"]))

elif phase == "caddy":
    raw = CADDY.read_bytes()
    backup = BASE / "backups/Caddyfile.before-xinghui"
    block = """
# BEGIN xinghui-image / image.fatesage.cn
image.fatesage.cn {
    encode zstd gzip
    request_body {
        max_size 110100480
    }
    reverse_proxy 127.0.0.1:8790 {
        header_up Host {host}
        header_up -Forwarded
        header_up -X-Forwarded-Host
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-For {remote_host}
    }
}
# END xinghui-image
"""
    marker = b"# BEGIN xinghui-image / image.fatesage.cn"
    before_pid = capture(["systemctl","show","caddy","--property=MainPID","--value"])
    prior = [probe(url) for url in ["https://www.fatesage.cn/","https://harness.fatesage.cn/","https://devspace.fatesage.cn/"]]
    if marker in raw:
        if block.encode() not in raw:
            raise RuntimeError("已有不同星绘站点块，停止覆盖")
    else:
        if hashlib.sha256(raw).hexdigest() != ORIGINAL_CADDY_SHA:
            raise RuntimeError("既有 Caddyfile 与已核验快照不同，停止追加")
        if not backup.exists():
            backup.write_bytes(raw);backup.chmod(0o600)
        elif backup.read_bytes() != raw:
            raise RuntimeError("原 Caddyfile 备份内容冲突")
        candidate = BASE / "tools/Caddyfile.candidate"
        candidate.write_bytes(raw + block.encode("utf-8"))
        candidate.chmod(0o600)
        print(capture(["caddy","validate","--config",str(candidate),"--adapter","caddyfile"]))
        adapted_result=subprocess.run(["caddy","adapt","--config",str(candidate),"--adapter","caddyfile"],
                                      stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,check=True)
        adapted=json.loads(adapted_result.stdout)
        def dictionaries(value):
            if isinstance(value,dict):
                yield value
                for child in value.values(): yield from dictionaries(child)
            elif isinstance(value,list):
                for child in value: yield from dictionaries(child)
        image_routes=[node for node in dictionaries(adapted) if any(
            "image.fatesage.cn" in match.get("host",[]) for match in node.get("match",[]) if isinstance(match,dict))]
        limits=[node.get("max_size") for route in image_routes for node in dictionaries(route) if node.get("handler")=="request_body"]
        if 110100480 not in limits:
            raise RuntimeError("Caddy适配后的星绘上传上限与Waitress不一致")
        existing = CADDY.stat()
        candidate.chmod(stat.S_IMODE(existing.st_mode))
        os.chown(str(candidate), existing.st_uid, existing.st_gid)
        os.replace(str(candidate), str(CADDY))
        try:
            subprocess.run(["systemctl","reload","caddy"],check=True)
        except Exception:
            CADDY.write_bytes(raw)
            os.chown(str(CADDY),existing.st_uid,existing.st_gid)
            CADDY.chmod(stat.S_IMODE(existing.st_mode))
            subprocess.run(["systemctl","reload","caddy"],check=False)
            raise
    after_pid = capture(["systemctl","show","caddy","--property=MainPID","--value"])
    after = [probe(item["url"]) for item in prior]
    report = {"caddy_pid_before":before_pid,"caddy_pid_after":after_pid,
              "same_process":before_pid==after_pid,"previous_sites_before":prior,"previous_sites_after":after,
              "original_caddy_sha256":ORIGINAL_CADDY_SHA,"current_caddy_sha256":hashlib.sha256(CADDY.read_bytes()).hexdigest(),
              "backup":str(backup),"domain":"image.fatesage.cn","request_body_max_bytes":110100480}
    (BASE / "backups/caddy-change.json").write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(json.dumps(report,ensure_ascii=False,indent=2))

elif phase == "inspect":
    report = {"time":datetime.datetime.now(datetime.timezone.utc).isoformat(),"domain":"https://image.fatesage.cn",
              "release":str(CURRENT.resolve()) if CURRENT.is_symlink() else None,
              "web":probe("https://image.fatesage.cn/"),
              "existing_sites":[probe(x) for x in ["https://www.fatesage.cn/","https://harness.fatesage.cn/","https://devspace.fatesage.cn/"]],
              "services":capture(["systemctl","is-active","caddy","fatesage","postgresql@16-main","xinghui-web","xinghui-worker@1","xinghui-worker@2"]),
              "enabled":capture(["systemctl","is-enabled","xinghui-web","xinghui-worker@1","xinghui-worker@2"]),
              "sockets":capture(["ss","-ltnp"]),
              "swap":Path("/proc/swaps").read_text(),
              "memory":capture(["free","-m"]),
              "worker_stop_timeout":capture(["systemctl","show","xinghui-worker@1","--property=TimeoutStopUSec","--property=KillSignal","--property=KillMode"]),
              "bootstrap_secret_persisted":"XINGHUI_BOOTSTRAP_PASSWORD" in (BASE/"shared/production.env").read_text()}
    report["existing_service_pids"]=capture(["systemctl","show","caddy","fatesage","--property=Id","--property=MainPID"])
    report["backup_timer"]=capture(["systemctl","show","xinghui-backup.timer","--property=ActiveState","--property=NextElapseUSecRealtime"])
    report["backup_timer_enabled"]=capture(["systemctl","is-enabled","xinghui-backup.timer"])
    report["validation_runtime_removed"]=not (BASE/"shared/validation-runtime").exists() and not (CURRENT/"backend/runtime").exists() and not (CURRENT/"backend/runtime").is_symlink()
    cleanup_query="SELECT json_build_object('temporary_database_count',(SELECT count(*) FROM pg_database WHERE datname IN ('xinghui_validation','test_xinghui_validation','xinghui_restore_probe')),'temporary_role_count',(SELECT count(*) FROM pg_roles WHERE rolname='xinghui_validation'));"
    report["validation_cleanup"]=json.loads(capture(["runuser","-u","postgres","--","psql","-X","-At","-v","ON_ERROR_STOP=1","postgres","-c",cleanup_query]))
    report["permissions"]={}
    for path in [CURRENT.resolve(),CURRENT/"backend",BASE/"shared/production.env",BASE/"shared/runtime"]:
        info=path.stat()
        report["permissions"][str(path)]={"uid":info.st_uid,"gid":info.st_gid,"mode":oct(stat.S_IMODE(info.st_mode))}
    print(json.dumps(report,ensure_ascii=False,indent=2))
else:
    raise RuntimeError("不支持的激活阶段")

