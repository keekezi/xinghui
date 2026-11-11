"""将标准库桌面助手打包为帮助页下载资源，无凭据、运行数据库或环境配置。"""
from pathlib import Path
import tempfile
import zipfile

ROOT=Path(__file__).resolve().parents[1]
LAUNCH=r'''@echo off
chcp 65001 >nul
cd /d "%~dp0"
py -3 -c "import sys, tkinter; sys.exit(sys.version_info < (3, 11))" 2>nul
if not errorlevel 1 (
    py -3 desktop_assistant.py
    exit /b
)
python -c "import sys, tkinter; sys.exit(sys.version_info < (3, 11))" 2>nul
if not errorlevel 1 (
    python desktop_assistant.py
    exit /b
)
echo 请安装含 Tcl/Tk 的 Python 3.11 或更新版本，然后重新打开助手。
pause
'''


def package():
    target=ROOT/"frontend/public/downloads/xinghui-desktop.zip"
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as directory:
        staging=Path(directory)/target.name
        files={name:(ROOT/"scripts"/name).read_bytes() for name in ("desktop_api.py","desktop_assistant.py")}
        files["使用说明.md"]=(ROOT/"docs/Windows门店助手与选片打印交接.md").read_bytes()
        files["启动门店助手.cmd"]=LAUNCH.replace("\n","\r\n").encode("utf-8")
        with zipfile.ZipFile(staging,"w") as archive:
            for name,data in files.items():
                entry=zipfile.ZipInfo(name,date_time=(2026,11,10,0,0,0))
                archive.writestr(entry,data,compress_type=zipfile.ZIP_DEFLATED)
        with zipfile.ZipFile(staging) as archive:
            if archive.testzip() or set(archive.namelist())!=set(files):
                raise ValueError("桌面助手下载包校验失败")
        staging.replace(target)
    return target


if __name__=="__main__":
    print(package())
