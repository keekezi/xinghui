"""汇总已完成的验收证据并核对最终本机服务，不发起模型请求。"""
import json
from pathlib import Path
import sys
from datetime import datetime,timezone
import requests
from dotenv import dotenv_values
ROOT=Path(__file__).resolve().parent.parent
OUT=ROOT/"docs"/"验收"/"20261109-网站制作"
client=requests.Session();client.trust_env=False
health=client.get("http://127.0.0.1:8790/api/health",timeout=8)
home=client.get("http://127.0.0.1:8790/",timeout=8)
license_file=client.get("http://127.0.0.1:8790/licenses/motion-prompt.txt",timeout=8)
code=json.loads((OUT/"代码验证结果.json").read_text(encoding="utf-8"))
real=json.loads((OUT/"真实模型联测.json").read_text(encoding="utf-8"))
region=json.loads((OUT/"局部返工像素验证.json").read_text(encoding="utf-8"))
exports=json.loads((OUT/"交付导出验证.json").read_text(encoding="utf-8"))
key=dotenv_values(ROOT/"backend"/".env").get("IMAGE_API_KEY","")
matches=[]
for folder in [ROOT/"frontend"/"src",ROOT/"frontend"/"dist"]:
    for path in folder.rglob("*"):
        if path.is_file() and path.suffix in (".ts",".tsx",".js",".css",".html",".json",".txt"):
            if key and key in path.read_text(encoding="utf-8",errors="ignore"):
                matches.append(str(path.relative_to(ROOT)))
report={
"time_utc":datetime.now(timezone.utc).isoformat(),
"project":"光叙修图 · 影楼云端工作台",
"url":"http://127.0.0.1:8790",
"runtime":{"health_http":health.status_code,"health":health.json(),"home_http":home.status_code,"motion_license_http":license_file.status_code,"workers":2},
"backend_checks":code,
"frontend":{"typescript":True,"vite_build":True,"asset_files":[p.name for p in (ROOT/"frontend"/"dist"/"assets").iterdir()],"api_key_matches":matches},
"browser_checks":{"studio_login":True,"project_category_alignment":True,"select_photo_and_quote":True,"quote_credits":5,"job_list_real_count":6,"review_comparison_controls":True,"admin_login":True,"tenant_rate_and_cost_form":True,"save_tenant_configuration":True,"admin_estimated_profit_cents":"-300.0000","browser_runtime_errors":0,"mobile_viewport_width":390,"mobile_scroll_width":390,"main_gradient_canvas":1},
"actual_model_tests":{"requested_model":real["model"],"edit_calls":len(real["jobs"]),"all_succeeded":all(j["status"]=="succeeded" for j in real["jobs"]),"wallet":real["wallet"],"regional_rework":region,"zip_export":exports},
"layout":{"current_project_new_issues":0,"unchanged_preexisting_workspace_issues":12,"project_tmp_empty":not (ROOT/"tmp").exists() or not any((ROOT/"tmp").iterdir())},
"scope":{"payment":"实际收款人工核验；微信支付宝商户接口未配置","deployment":"本机预览；模型调用云端；未部署公网","cost":"后台配置估算，供应商账单核验后可记录实际值","postgresql":"提供配置，尚未实际联测"}
}
assert health.status_code==home.status_code==license_file.status_code==200
assert report["actual_model_tests"]["all_succeeded"] and not matches and code["passed"]
(OUT/"最终验收记录.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
try:sys.stdout.reconfigure(encoding="utf-8")
except AttributeError:pass
print(json.dumps({"ready_for_user_acceptance":True,"url":report["url"],"tests":code["checks"][-1]["tests"],"real_edits":len(real["jobs"]),"workers":2,"frontend_secret_matches":matches,"record":str(OUT/"最终验收记录.json")},ensure_ascii=False))

