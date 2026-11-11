@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "backend\.venv\Scripts\python.exe" python scripts\setup_local.py
if errorlevel 1 goto fail
"backend\.venv\Scripts\python.exe" scripts\manage_local.py start
if errorlevel 1 goto fail
start "" "http://127.0.0.1:8790"
exit /b 0
:fail
echo 启动未完成，请查看上方提示。
pause
exit /b 1

