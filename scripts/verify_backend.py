"""运行后端检查与离线回归，保存可复核结果；不会调用模型或支付服务。"""
import json
import argparse
from pathlib import Path
import re
import subprocess
import sys
import time
ROOT=Path(__file__).resolve().parent.parent
BACKEND=ROOT/"backend"
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument("--report-dir",default="docs/验收/20261109-网站制作")
args=parser.parse_args()
OUT=(ROOT/args.report_dir).resolve()
if not OUT.is_relative_to((ROOT/"docs"/"验收").resolve()):
    raise SystemExit("验收结果必须保存在项目 docs/验收 下")
OUT.mkdir(parents=True,exist_ok=True)
checks=[]
commands=[("Django接口与模型检查",["check"]),("迁移一致性",["makemigrations","--check","--dry-run"]),("功能与账务回归",["test","--verbosity","1","--noinput"])]
for label,args in commands:
    started=time.monotonic()
    result=subprocess.run([sys.executable,str(BACKEND/"manage.py"),*args],cwd=BACKEND,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,encoding="utf-8",errors="replace",timeout=300)
    output=result.stdout
    log_name={"Django接口与模型检查":"django-check.log","迁移一致性":"migration-check.log","功能与账务回归":"backend-tests.log"}[label]
    (OUT/log_name).write_text(output,encoding="utf-8")
    match=re.search(r"Ran (\d+) tests",output)
    checks.append({"check":label,"passed":result.returncode==0,"exit_code":result.returncode,"tests":int(match.group(1)) if match else None,"seconds":round(time.monotonic()-started,3),"log":log_name})
report={"checks":checks,"passed":all(x["passed"] for x in checks),"external_model_calls":0}
(OUT/"代码验证结果.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
try:sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:pass
print(json.dumps(report,ensure_ascii=False,indent=2))
raise SystemExit(0 if report["passed"] else 1)

