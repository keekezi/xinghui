"""星绘空闲时一致性本机备份：两次确认无未终结任务，忙时跳过而不停止 worker。"""
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

BASE = Path("/srv/xinghui-image")
if os.geteuid() != 0 or os.uname().nodename != "iZw4sxp5o683taZ":
    raise RuntimeError("生产主机身份不符")
raw_input = sys.stdin.read()
options = json.loads(raw_input) if raw_input.strip() else {}
lock = (BASE / "shared/backup.lock").open("a+b")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
units = ["xinghui-web", "xinghui-worker@1", "xinghui-worker@2"]
active = [unit for unit in units if subprocess.run(["systemctl","is-active","--quiet",unit]).returncode == 0]
stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
# Separate prefix keeps previously approved full snapshots outside this rotation.
target = BASE / "backups" / ("metadata-" + stamp)
created_restore = False


def sql(statement, db="postgres"):
    result = subprocess.run(["runuser","-u","postgres","--","psql","-X","-v","ON_ERROR_STOP=1","-At",db],
                            input=statement.encode(),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    if result.returncode: raise RuntimeError("备份校验数据库操作失败")
    return result.stdout.decode().strip()


def digest(path):
    h=hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda:f.read(1024*1024),b""): h.update(chunk)
    return h.hexdigest()


def pending_jobs():
    # 包括已派发待核实项；只认可明确终态，新增未知状态也按忙处理。
    return int(sql("SELECT count(*) FROM studio_job WHERE status NOT IN ('succeeded','failed','cancelled');", "xinghui_image"))


def skipped(stage, count):
    report={"time":stamp,"backup_status":"skipped_busy","stage":stage,"unfinished_jobs":count,
            "workers_stop_requested":False,"next_action":"下次计划再试，或任务结束后人工补做"}
    status=BASE/"shared/backup-last-status.json"
    status.write_text(json.dumps(report,ensure_ascii=False,indent=2));status.chmod(0o600)
    print(json.dumps(report,ensure_ascii=False,indent=2))


before_pending=pending_jobs()
if before_pending:
    skipped("before_stop",before_pending)
    sys.exit(0)

try:
    # 先关闭新任务入口并等待 Web 退出，再查一次，消除首轮检查与提交之间的竞态。
    if "xinghui-web" in active: subprocess.run(["systemctl","stop","xinghui-web"],check=True)
    after_pending=pending_jobs()
    if after_pending:
        skipped("after_web_stop",after_pending)
        sys.exit(0)
    workers=[x for x in active if "worker@" in x]
    if workers: subprocess.run(["systemctl","stop",*workers],check=True)
    db_size=int(sql("SELECT pg_database_size('xinghui_image');"))
    if shutil.disk_usage(BASE).free < db_size + 512*1024*1024:
        raise RuntimeError("可用磁盘不足以安全生成新快照；既有备份保留，业务服务恢复")
    target.mkdir(mode=0o700)
    dump=target/"database.dump"
    with dump.open("wb") as f:
        subprocess.run(["runuser","-u","postgres","--","pg_dump","-Fc",
                        "--exclude-table-data=public.django_session",
                        "--exclude-table-data=public.studio_uploadsession","xinghui_image"],stdout=f,check=True)
    dump.chmod(0o600)
    shutil.copy2(BASE/"shared/production.env",target/"production.env")
    (target/"production.env").chmod(0o600)
    shutil.copy2("/etc/caddy/Caddyfile",target/"Caddyfile")
    (target/"Caddyfile").chmod(0o600)
    listing=subprocess.run(["pg_restore","--list",str(dump)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=True).stdout
    report={"time":stamp,"backup_status":"completed","release":str((BASE/"current").resolve()),"database":"xinghui_image",
            "unfinished_jobs_before_web_stop":before_pending,"unfinished_jobs_after_web_stop":after_pending,
            "snapshot_type":"metadata_v1","media_included":False,"private_file_count":0,"private_bytes":0,
            "dump_bytes":dump.stat().st_size,"dump_sha256":digest(dump),
            "restore_guard":"prepare_media_restore --apply in isolated database before serving",
            "dump_format_verified":bool(listing),"restore_verified":False}
    if options.get("verify_restore"):
        name="xinghui_restore_probe"
        if sql("SELECT count(*) FROM pg_database WHERE datname='xinghui_restore_probe';")!="0":
            raise RuntimeError("同名恢复校验库已存在，拒绝覆盖")
        sql("CREATE DATABASE xinghui_restore_probe;");created_restore=True
        with dump.open("rb") as f:
            subprocess.run(["runuser","-u","postgres","--","pg_restore","--no-owner","--no-privileges",
                            "--exit-on-error","-d",name],stdin=f,stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=True)
        actual=sql("SELECT count(*) FROM information_schema.tables WHERE table_schema='public';",name)
        expected=sql("SELECT count(*) FROM information_schema.tables WHERE table_schema='public';","xinghui_image")
        if actual!=expected: raise RuntimeError("恢复库结构数量不一致")
        report["restore_verified"]=True
        report["restored_table_count"]=int(actual)
    (target/"manifest.json").write_text(json.dumps(report,ensure_ascii=False,indent=2))
    (target/"manifest.json").chmod(0o600)
    status=BASE/"shared/backup-last-status.json"
    status.write_text(json.dumps({"backup":str(target),**report},ensure_ascii=False,indent=2));status.chmod(0o600)
finally:
    try:
        if created_restore: sql("DROP DATABASE xinghui_restore_probe WITH (FORCE);")
    finally:
        if active: subprocess.run(["systemctl","start",*active],check=True)

# Only rotate verified metadata snapshots; historical full archives remain available for the operator's review.
backup_root=(BASE/"backups").resolve()
snapshots=sorted(p for p in backup_root.glob("metadata-*") if not p.is_symlink() and
                 p.resolve().parent==backup_root and (p/"manifest.json").is_file() and
                 json.loads((p/"manifest.json").read_text()).get("snapshot_type")=="metadata_v1")
for old in snapshots[:-3]:
    shutil.rmtree(old)
if options.get("install_timer"):
    unit=Path("/etc/systemd/system/xinghui-backup.service")
    unit.write_text("[Unit]\nDescription=Xinghui Image consistent backup\nAfter=postgresql@16-main.service\n"
                    "[Service]\nType=oneshot\nUMask=0077\nTimeoutStartSec=infinity\n"
                    "ExecStart=/usr/bin/python3 /srv/xinghui-image/tools/production_backup.py\n")
    timer=Path("/etc/systemd/system/xinghui-backup.timer")
    timer.write_text("[Unit]\nDescription=Xinghui Image daily backup\n[Timer]\n"
                     "OnCalendar=*-*-* 04:20:00 Asia/Shanghai\nRandomizedDelaySec=300\nPersistent=true\n"
                     "[Install]\nWantedBy=timers.target\n")
    subprocess.run(["systemctl","daemon-reload"],check=True)
    subprocess.run(["systemctl","enable","--now","xinghui-backup.timer"],check=True)
print(json.dumps({"backup":str(target),**report},ensure_ascii=False,indent=2))

