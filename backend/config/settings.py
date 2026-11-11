import os
import sys
from pathlib import Path
from dotenv import load_dotenv
import dj_database_url
BASE_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BASE_DIR.parent
load_dotenv(BASE_DIR / ".env", override=False)
LOCAL_PREVIEW = os.getenv("LOCAL_PREVIEW", "1") == "1"
DEBUG = False
SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "")
if not SECRET_KEY and "test" not in sys.argv:
    raise RuntimeError("请先运行scripts/setup_local.py初始化私密配置")
if not SECRET_KEY:
    SECRET_KEY = "isolated-test-secret-not-for-production"
ALLOWED_HOSTS = [s.strip() for s in os.getenv("DJANGO_ALLOWED_HOSTS", "127.0.0.1,localhost").split(",") if s.strip()]
if "test" in sys.argv: ALLOWED_HOSTS.append("testserver")
INSTALLED_APPS = ["django.contrib.auth","django.contrib.contenttypes","django.contrib.sessions","django.contrib.messages","django.contrib.staticfiles","studio.apps.StudioConfig"]
MIDDLEWARE = ["django.middleware.security.SecurityMiddleware","studio.middleware.RequestGuardMiddleware","django.contrib.sessions.middleware.SessionMiddleware","django.middleware.common.CommonMiddleware","django.middleware.csrf.CsrfViewMiddleware","django.contrib.auth.middleware.AuthenticationMiddleware","django.middleware.clickjacking.XFrameOptionsMiddleware","studio.middleware.ResponseSecurityMiddleware"]
ROOT_URLCONF = "config.urls"
WSGI_APPLICATION = "config.wsgi.application"
TEMPLATES = [{"BACKEND":"django.template.backends.django.DjangoTemplates","DIRS":[],"APP_DIRS":True,"OPTIONS":{}}]
RUNTIME_DIR = Path(os.getenv("STUDIO_RUNTIME_DIR", str(BASE_DIR / "runtime")))
RUNTIME_DIR.mkdir(parents=True, exist_ok=True)
PRIVATE_STORAGE_ROOT = RUNTIME_DIR / "private"
PRIVATE_STORAGE_ROOT.mkdir(parents=True, exist_ok=True)
MEDIA_ROOT = PRIVATE_STORAGE_ROOT
MEDIA_URL = "/private-disabled/"
FRONTEND_DIST = PROJECT_DIR / "frontend" / "dist"
STATIC_URL = "/static/"
STATIC_ROOT = RUNTIME_DIR / "static"
DATABASES = {"default":dj_database_url.parse(os.getenv("DATABASE_URL", "sqlite:///" + str(RUNTIME_DIR / "studio.sqlite3")),conn_max_age=60)}
if DATABASES["default"]["ENGINE"] == "django.db.backends.sqlite3":
    DATABASES["default"]["OPTIONS"] = {"timeout":30,"transaction_mode":"IMMEDIATE"}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
LANGUAGE_CODE = "zh-hans"
TIME_ZONE = "Asia/Shanghai"
USE_I18N = True
USE_TZ = True
APPEND_SLASH = False
AUTH_PASSWORD_VALIDATORS = [
 {"NAME":"django.contrib.auth.password_validation.MinimumLengthValidator","OPTIONS":{"min_length":10}},
 {"NAME":"django.contrib.auth.password_validation.CommonPasswordValidator"},
 {"NAME":"django.contrib.auth.password_validation.NumericPasswordValidator"}]
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
SESSION_COOKIE_SECURE = not LOCAL_PREVIEW
SESSION_COOKIE_AGE = 43200
CSRF_COOKIE_HTTPONLY = False
CSRF_COOKIE_SAMESITE = "Lax"
CSRF_COOKIE_SECURE = not LOCAL_PREVIEW
CSRF_TRUSTED_ORIGINS = [s.strip() for s in os.getenv("CSRF_TRUSTED_ORIGINS","http://127.0.0.1:8790,http://localhost:8790").split(",") if s.strip()]
CSRF_FAILURE_VIEW = "studio.helpers.csrf_failure"
SECURE_CONTENT_TYPE_NOSNIFF = True
SECURE_SSL_REDIRECT = not LOCAL_PREVIEW
SECURE_HSTS_SECONDS = 0 if LOCAL_PREVIEW else 31536000
SECURE_HSTS_INCLUDE_SUBDOMAINS = not LOCAL_PREVIEW
X_FRAME_OPTIONS = "DENY"
DATA_UPLOAD_MAX_MEMORY_SIZE = 2 * 1024 * 1024
FILE_UPLOAD_MAX_MEMORY_SIZE = 2 * 1024 * 1024
DATA_UPLOAD_MAX_NUMBER_FILES = 20
IMAGE_API_BASE_URL = os.getenv("IMAGE_API_BASE_URL","https://api.kabuai.cn/v1").rstrip("/")
IMAGE_API_KEY = os.getenv("IMAGE_API_KEY","")
IMAGE_MODEL = os.getenv("IMAGE_MODEL","gpt-image-2.5")
IMAGE_ALLOWED_DOWNLOAD_HOSTS = [s.strip().lower() for s in os.getenv("IMAGE_ALLOWED_DOWNLOAD_HOSTS","api.kabuai.cn").split(",") if s.strip()]
IMAGE_REQUEST_TIMEOUT = int(os.getenv("IMAGE_REQUEST_TIMEOUT","240"))
IMAGE_UNKNOWN_TIMEOUT = int(os.getenv("IMAGE_UNKNOWN_TIMEOUT","7200"))
IMAGE_MAX_BYTES = 50 * 1024 * 1024
IMAGE_MAX_PIXELS = 60 * 1024 * 1024
IMAGE_DAILY_CALL_LIMIT = int(os.getenv("IMAGE_DAILY_CALL_LIMIT","100"))
IMAGE_WORKER_POLL = 2
PREVIEW_ADMIN_EMAIL = os.getenv("PREVIEW_ADMIN_EMAIL","admin@studio.local")
PREVIEW_ADMIN_PASSWORD = os.getenv("PREVIEW_ADMIN_PASSWORD","")
PREVIEW_STUDIO_EMAIL = os.getenv("PREVIEW_STUDIO_EMAIL","demo@studio.local")
PREVIEW_STUDIO_PASSWORD = os.getenv("PREVIEW_STUDIO_PASSWORD","")
EMAIL_BACKEND = os.getenv("EMAIL_BACKEND","django.core.mail.backends.console.EmailBackend")
DEFAULT_FROM_EMAIL = os.getenv("DEFAULT_FROM_EMAIL","noreply@studio.local")
LOGGING = {"version":1,"disable_existing_loggers":False,"handlers":{"console":{"class":"logging.StreamHandler"}},"root":{"handlers":["console"],"level":"INFO"}}
