"""星绘正式发布与隔离 PostgreSQL 回归；不把演示数据迁入正式数据库。"""
import datetime
import hashlib
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import subprocess
import sys
import tarfile

BASE = Path("/srv/xinghui-image")
ENV_FILE = BASE / "shared/production.env"
CURRENT = BASE / "current"
if os.geteuid() != 0 or os.uname().nodename != "iZw4sxp5o683taZ":
    raise RuntimeError("生产主机身份不符")
phase = sys.argv[1]
payload = json.load(sys.stdin)


def configuration():
    values = {}
    for line in ENV_FILE.read_text().splitlines():
        if line and not line.startswith("#"):
            key, value = line.split("=", 1)
            values[key] = json.loads(value)
    return values


def sql(statement):
    r = subprocess.run(["runuser", "-u", "postgres", "--", "psql", "-X", "-v", "ON_ERROR_STOP=1", "-At", "postgres"],
                       input=statement.encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode:
        raise RuntimeError("数据库操作失败，未输出SQL中的秘密")
    return r.stdout.decode().strip()


def manage(arguments, overrides=None, label="manage"):
    values = configuration()
    values.update(overrides or {})
    env = {"PATH":"/usr/local/bin:/usr/bin:/bin", "LANG":"C.UTF-8", "PYTHONUNBUFFERED":"1",
           "PYTHONDONTWRITEBYTECODE":"1", **values}
    r = subprocess.run(["/usr/sbin/runuser", "-u", "xinghui-image", "--", str(CURRENT / "venv/bin/python"),
                        "manage.py", *arguments], cwd=str(CURRENT / "backend"), env=env,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = r.stdout.decode("utf-8", "replace")
    for key in ["IMAGE_API_KEY", "DJANGO_SECRET_KEY", "DATABASE_URL", "XINGHUI_BOOTSTRAP_PASSWORD"]:
        if values.get(key):
            output = output.replace(values[key], "[redacted]")
    log = BASE / "backups" / (label + ".log")
    log.write_text(output, encoding="utf-8");log.chmod(0o600)
    print(output, flush=True)
    if r.returncode:
        raise RuntimeError(label + " 失败，退出码 " + str(r.returncode))
    return output


if phase == "install":
    archive = Path(payload["archive"])
    expected = payload["sha256"]
    if archive.parent != BASE / "tools" or hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        raise RuntimeError("远端发布包归属或 SHA256 不符")
    release = BASE / "releases" / ("20261109-" + expected[:12])
    if not release.exists():
        release.mkdir(mode=0o755)
        with tarfile.open(str(archive)) as t:
            members = t.getmembers()
            for member in members:
                candidate = (release / member.name).resolve()
                if release.resolve() not in candidate.parents or not (member.isdir() or member.isfile()):
                    raise RuntimeError("发布包路径/链接无效")
                parts = Path(member.name).parts
                if ".env" in parts or "runtime" in parts or any(x.endswith(".sqlite3") for x in parts):
                    raise RuntimeError("禁止部署本机环境、运行数据或演示数据库")
            t.extractall(str(release), filter="data")
        for path in release.rglob("*"):
            path.chmod(0o755 if path.is_dir() else 0o644)
    marker = release / ".installed.json"
    if not marker.exists():
        subprocess.run(["python3.12", "-m", "venv", str(release / "venv")], check=True)
        result = subprocess.run([str(release / "venv/bin/python"), "-m", "pip", "install",
                                 "--disable-pip-version-check", "--no-input", "--only-binary=:all:",
                                 "--timeout", "30", "--retries", "2", "-r",
                                 str(release / "backend/requirements-lock.txt")],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        output = result.stdout.decode("utf-8", "replace")
        (BASE / "backups/dependencies.log").write_text(output, encoding="utf-8")
        if result.returncode:
            print(output)
            raise RuntimeError("锁定依赖安装失败")
        marker.write_text(json.dumps({"sha256":expected,"installed_at":datetime.datetime.now(datetime.timezone.utc).isoformat()}))
    if CURRENT.exists() and not CURRENT.is_symlink():
        raise RuntimeError("current 不是发布符号链接，拒绝覆盖")
    previous = str(CURRENT.resolve()) if CURRENT.exists() else None
    next_link = BASE / "current.next"
    if next_link.is_symlink(): next_link.unlink()
    next_link.symlink_to(release)
    os.replace(str(next_link), str(CURRENT))
    print(json.dumps({"release":str(release),"previous":previous,"sha256":expected,"dependencies_installed":True}))

elif phase == "initialize":
    if not CURRENT.is_symlink(): raise RuntimeError("缺少正式发布目录")
    if "request_graceful_stop" not in (CURRENT / "backend/studio/management/commands/runworker.py").read_text():
        raise RuntimeError("正式包缺少 SIGTERM 优雅停止修复")
    manage(["migrate", "--noinput"], label="migrate")
    manage(["init_studio"], label="catalog-initialize")
    manage(["check", "--deploy"], label="deploy-check")

elif phase == "bootstrap":
    if not payload.get("password"): raise RuntimeError("缺少本次内存中正式密码")
    manage(["bootstrap_admin", "--email", "admin@studio.local", "--credits", "100000"],
           {"XINGHUI_BOOTSTRAP_PASSWORD":payload["password"]}, label="bootstrap-admin")
    if "XINGHUI_BOOTSTRAP_PASSWORD" in ENV_FILE.read_text():
        raise RuntimeError("启动密码不应存在持续环境中")
    print("正式密码只经本次子进程环境使用，未写入持续服务环境。")

elif phase == "test":
    database = "xinghui_validation"
    role = "xinghui_validation"
    runtime = BASE / "shared/validation-runtime"
    runtime_link = CURRENT / "backend/runtime"
    if runtime.exists() or runtime_link.exists() or runtime_link.is_symlink():
        raise RuntimeError("验证临时目录已存在，拒绝覆盖")
    if sql("SELECT count(*) FROM pg_database WHERE datname IN ('xinghui_validation','test_xinghui_validation');") != "0":
        raise RuntimeError("验证数据库已存在，拒绝覆盖")
    if sql("SELECT count(*) FROM pg_roles WHERE rolname='xinghui_validation';") != "0":
        raise RuntimeError("验证角色已存在，拒绝覆盖")
    password = secrets.token_urlsafe(40)
    sql("CREATE ROLE xinghui_validation LOGIN CREATEDB PASSWORD '" + password + "';")
    sql("CREATE DATABASE xinghui_validation OWNER xinghui_validation;")
    runtime.mkdir(exist_ok=False)
    account = pwd.getpwnam("xinghui-image")
    os.chown(str(runtime), account.pw_uid, account.pw_gid)
    runtime.chmod(0o700)
    # 旧测试以 BASE_DIR/runtime 创建 TemporaryDirectory。仅测试期间挂接独立可写目录。
    runtime_link.symlink_to(runtime, target_is_directory=True)
    try:
        # 测试线程可仍持有连接；由本脚本在子进程退出后统一销毁专属库，不留测试数据。
        manage(["test", "studio", "--noinput", "--keepdb"], {
            "DATABASE_URL":"postgresql://xinghui_validation:" + password + "@127.0.0.1:5432/xinghui_validation",
            "LOCAL_PREVIEW":"1", "DJANGO_SECRET_KEY":secrets.token_urlsafe(64),
            "IMAGE_API_KEY":"", "STUDIO_RUNTIME_DIR":str(runtime),
        }, label="postgresql-validation")
        print(json.dumps({"postgresql_regression":"passed","production_database_used":False,"paid_provider_key_available":False}))
    finally:
        try:
            sql("DROP DATABASE IF EXISTS test_xinghui_validation WITH (FORCE);")
            sql("DROP DATABASE IF EXISTS xinghui_validation WITH (FORCE);")
            sql("DROP ROLE xinghui_validation;")
        finally:
            if runtime_link.is_symlink(): runtime_link.unlink()
            shutil.rmtree(str(runtime))
else:
    raise RuntimeError("不支持的发布阶段")

