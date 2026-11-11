"""S01 星绘新库与私有生产环境初始化；输入仅通过 SSH 标准输入接收，不输出秘密。"""
import json
import os
from pathlib import Path
import pwd
import secrets
import subprocess
import sys
from urllib.parse import urlparse

BASE = Path("/srv/xinghui-image")
ENV_FILE = BASE / "shared/production.env"
ALLOWED_IMAGE = {"IMAGE_API_BASE_URL", "IMAGE_API_KEY", "IMAGE_MODEL", "IMAGE_ALLOWED_DOWNLOAD_HOSTS",
                 "IMAGE_REQUEST_TIMEOUT", "IMAGE_UNKNOWN_TIMEOUT", "IMAGE_DAILY_CALL_LIMIT"}
if os.geteuid() != 0 or os.uname().nodename != "iZw4sxp5o683taZ":
    raise RuntimeError("生产主机身份不符")
if not (BASE / "shared/infrastructure.json").exists():
    raise RuntimeError("缺少本项目基础环境归属记录")
incoming = json.load(sys.stdin)
if set(incoming) - ALLOWED_IMAGE or not incoming.get("IMAGE_API_KEY"):
    raise RuntimeError("供应商环境白名单/密钥检查失败")
if any(not isinstance(v, str) or "\n" in v or "\r" in v for v in incoming.values()):
    raise RuntimeError("环境配置必须为单行字符串")


def sql(statement, capture=False):
    result = subprocess.run(["runuser", "-u", "postgres", "--", "psql", "-X", "-v", "ON_ERROR_STOP=1",
                             "-At", "postgres"], input=statement.encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False)
    if result.returncode:
        raise RuntimeError("PostgreSQL 初始化失败；未输出可能含秘密的 SQL")
    return result.stdout.decode().strip() if capture else None


def read_env():
    if not ENV_FILE.exists():
        return {}
    result = {}
    for line in ENV_FILE.read_text().splitlines():
        if not line or line.startswith("#"): continue
        key, value = line.split("=", 1)
        result[key] = json.loads(value)
    return result


existing = read_env()
db_exists = sql("SELECT 1 FROM pg_database WHERE datname='xinghui_image';", True) == "1"
role_exists = sql("SELECT 1 FROM pg_roles WHERE rolname='xinghui_image';", True) == "1"
if not existing and (db_exists or role_exists):
    raise RuntimeError("同名数据库/角色已存在但缺少本项目配置，拒绝接管")
if existing:
    database_url = existing["DATABASE_URL"]
    parsed = urlparse(database_url)
    if parsed.hostname != "127.0.0.1" or parsed.path != "/xinghui_image" or parsed.username != "xinghui_image":
        raise RuntimeError("已有正式库归属不符")
    db_password = parsed.password
else:
    db_password = secrets.token_urlsafe(40)
    database_url = "postgresql://xinghui_image:" + db_password + "@127.0.0.1:5432/xinghui_image"
if not role_exists:
    sql("CREATE ROLE xinghui_image LOGIN PASSWORD '" + db_password + "' NOSUPERUSER NOCREATEDB NOCREATEROLE;")
if not db_exists:
    sql("CREATE DATABASE xinghui_image OWNER xinghui_image ENCODING 'UTF8';")

# 此集群由本项目在空 S01 环境新建，不改变 Caddy/fatesage。
memory = Path("/etc/postgresql/16/main/conf.d/xinghui-image.conf")
memory.write_text("listen_addresses = '127.0.0.1'\nmax_connections = 40\nshared_buffers = '96MB'\n"
                  "effective_cache_size = '384MB'\nwork_mem = '2MB'\nmaintenance_work_mem = '32MB'\n"
                  "max_parallel_workers = 2\nmax_parallel_workers_per_gather = 1\n"
                  "password_encryption = 'scram-sha-256'\n", encoding="utf-8")
subprocess.run(["systemctl", "restart", "postgresql@16-main"], check=True)
account = pwd.getpwnam("xinghui-image")
shared = BASE / "shared"
shared.chmod(0o750)
os.chown(str(shared), 0, account.pw_gid)
runtime = shared / "runtime"
runtime.mkdir(exist_ok=True)
runtime.chmod(0o750)
os.chown(str(runtime), account.pw_uid, account.pw_gid)
values = {
    "LOCAL_PREVIEW":"0", "DJANGO_SECRET_KEY":existing.get("DJANGO_SECRET_KEY") or secrets.token_urlsafe(64),
    "DJANGO_ALLOWED_HOSTS":"image.fatesage.cn", "CSRF_TRUSTED_ORIGINS":"https://image.fatesage.cn",
    "DATABASE_URL":database_url, "STUDIO_RUNTIME_DIR":str(runtime), "BIND_HOST":"127.0.0.1",
    "PORT":"8790", "TRUSTED_PROXY_IP":"127.0.0.1", **incoming,
}
temporary = ENV_FILE.with_suffix(".new")
fd = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    for key, value in values.items():
        f.write(key + "=" + json.dumps(value, ensure_ascii=False) + "\n")
os.chown(str(temporary), 0, account.pw_gid)
temporary.chmod(0o640)
os.replace(str(temporary), str(ENV_FILE))
print(json.dumps({"database":"xinghui_image", "new_database":not db_exists, "runtime":str(runtime),
                  "local_preview":False, "provider_key_configured":bool(values["IMAGE_API_KEY"]),
                  "database_access":"loopback SCRAM only; application role has no create-db privilege",
                  "bootstrap_secret_persisted":False}, ensure_ascii=False))

