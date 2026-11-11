from pathlib import Path
import secrets, subprocess, sys
ROOT=Path(__file__).resolve().parent.parent
BACKEND=ROOT/"backend"
ENV_FILE=BACKEND/".env"
if not ENV_FILE.exists():
    admin_password=secrets.token_urlsafe(13)
    studio_password=secrets.token_urlsafe(13)
    config=(BACKEND/".env.example").read_text(encoding="utf-8")
    config=config.replace("DJANGO_SECRET_KEY=replace-with-random-server-secret","DJANGO_SECRET_KEY="+secrets.token_urlsafe(48))
    config=config.replace("PREVIEW_ADMIN_PASSWORD=","PREVIEW_ADMIN_PASSWORD="+admin_password)
    config=config.replace("PREVIEW_STUDIO_PASSWORD=","PREVIEW_STUDIO_PASSWORD="+studio_password)
    ENV_FILE.write_text(config,encoding="utf-8")
    private=BACKEND/"runtime"
    private.mkdir(parents=True,exist_ok=True)
    (private/"预览账号.txt").write_text("本机预览账号，请勿上传或公开\n平台管理员：admin@studio.local\n密码："+admin_password+"\n影楼账户：demo@studio.local\n密码："+studio_password+"\n",encoding="utf-8")
venv=BACKEND/".venv"
if not venv.exists(): subprocess.run([sys.executable,"-m","venv",str(venv)],check=True)
python=venv/("Scripts/python.exe" if sys.platform=="win32" else "bin/python")
subprocess.run([str(python),"-m","pip","install","-r",str(BACKEND/"requirements.txt")],check=True)
print("本机依赖已准备；私密配置保存在backend/.env，账号在backend/runtime/预览账号.txt。")
