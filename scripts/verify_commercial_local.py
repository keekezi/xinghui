"""Read-only local acceptance of the 星绘-image commercial update; never submits image jobs."""
import csv
import io
import json
import re
import sys
import urllib.request
import http.cookiejar
from datetime import datetime,timezone
from pathlib import Path
from dotenv import dotenv_values

ROOT=Path(__file__).resolve().parent.parent
OUT=ROOT/(sys.argv[1] if len(sys.argv)>1 else "docs/验收/20261109-商业化重构")
ENV=dotenv_values(ROOT/"backend"/".env")
BASE="http://127.0.0.1:8790"
try: sys.stdout.reconfigure(encoding="utf-8")
except AttributeError: pass

class Client:
    def __init__(self):
        self.opener=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.csrf=""
    def request(self,path,method="GET",data=None,raw=False):
        headers={"Accept":"application/json"}
        payload=None
        if data is not None:
            payload=json.dumps(data).encode()
            headers.update({"Content-Type":"application/json","X-CSRFToken":self.csrf,"Referer":BASE+"/"})
        with self.opener.open(urllib.request.Request(BASE+path,data=payload,method=method,headers=headers),timeout=30) as response:
            value=response.read()
            return (response.headers,value) if raw else json.loads(value)
    def login(self,prefix):
        self.csrf=self.request("/api/bootstrap")["csrf_token"]
        result=self.request("/api/auth/login","POST",{"email":ENV[prefix+"_EMAIL"],"password":ENV[prefix+"_PASSWORD"]})
        self.csrf=result["csrf_token"]
        return result

def check(condition,message):
    if not condition: raise AssertionError(message)

checks=[]
anonymous=Client()
health=anonymous.request("/api/health")
check(health.get("app")=="xinghui-studio","new service identity not live")
boot=anonymous.request("/api/bootstrap")
check(boot["settings"]["model"]=="星际思维-星绘-flash","public model wording")
check(boot["settings"]["brand_name"]=="星绘-image","public brand wording")
check(len(boot["catalog"]["categories"])>=30,"category expansion")
check(len(boot["templates"])>=360,"template expansion")
check(all(not t["prompt"] for t in boot["templates"]),"anonymous prompts redacted")
check("gpt-image" not in json.dumps(boot),"provider route leaked publicly")
checks.append("匿名品牌、公开模型口径与30品类/360配方")

admin=Client()
admin_boot=admin.login("PREVIEW_ADMIN")
check(admin_boot["user"]["is_staff"] is True,"admin login")
checks.append("管理员真实登录")
categories=admin.request("/api/admin/categories")["categories"]
plans=admin.request("/api/admin/plans")["plans"]
check(len(categories)>=30 and len(plans)>=3,"admin catalog/plan data")
paged=admin.request("/api/admin/templates?page=1&page_size=12&category=wedding")
check(paged["total"]==12 and len(paged["templates"])==12,"template pagination/category filter")
check(all(t["category"]=="wedding" for t in paged["templates"]),"category filter mismatch")
overview=admin.request("/api/admin/overview")
check("operations" in overview and "summary" in overview,"operational metrics")
settings=admin.request("/api/admin/settings")
settings=settings.get("settings",settings)
check(settings["public_model"]=="星际思维-星绘-flash","admin public alias")
check(settings["model"]==ENV.get("IMAGE_MODEL","gpt-image-2.5"),"actual provider route altered")
checks.append("后台品类、会员产品、模板分页与经营总览")
csv_counts={}
for kind in ("summary","orders","refunds","calls"):
    headers,body=admin.request("/api/admin/finance/export?kind="+kind,raw=True)
    check("text/csv" in headers.get("Content-Type",""),"CSV mime")
    check("attachment" in headers.get("Content-Disposition",""),"CSV download")
    rows=list(csv.reader(io.StringIO(body.decode("utf-8-sig"))))
    check(len(rows)>=1,"CSV missing header")
    csv_counts[kind]=len(rows)-1
checks.append("经营、订单、退款、模型调用四类CSV下载")

studio=Client()
studio_boot=studio.login("PREVIEW_STUDIO")
dashboard=studio.request("/api/dashboard")
projects=studio.request("/api/projects")["projects"]
check("summary" in dashboard and len(projects)>=4,"dashboard/project migration")
check(all("client_name" in p and "status" in p and "approved_count" in p for p in projects),"project contract")
jobs=studio.request("/api/jobs")["jobs"]
check("gpt-image" not in json.dumps(jobs),"job internal model leak")
check(all("estimated_cost_cents" not in j["recipe_snapshot"] for j in jobs),"internal cost leak")
asset=studio.request("/api/assets")["assets"]
check(bool(asset),"existing assets preserved")
target=asset[0]
project=next(p for p in projects if p["id"]==target["project_id"])
template=next(t for t in studio_boot["templates"] if t["category"]==project["category"] and t["tier"]=="standard")
quote=studio.request("/api/jobs/quote","POST",{"asset_ids":[target["id"]],"project_id":project["id"],"template_id":template["id"],"custom_prompt":"","options":{}})
check(quote["recipe_summary"]["model"]=="星际思维-星绘-flash","quote public model")
check(quote["total_credits"]==template["credits"],"quote configured credits")
checks.append("影楼登录、项目统计、原有素材与报价链路")
check(all(c["styles"] for c in studio_boot["catalog"]["categories"]),"empty public category")

key=ENV.get("IMAGE_API_KEY","")
dist=ROOT/"frontend"/"dist"
scanned=0
for path in dist.rglob("*"):
    if path.suffix not in (".html",".js",".css"): continue
    text=path.read_text(encoding="utf-8")
    check(not key or key not in text,"secret found in frontend build")
    check("光叙修图" not in text and "拾光修图" not in text,"old public brand remains")
    scanned+=1
check(scanned>=3,"build files unavailable")
checks.append("前端品牌与密钥边界扫描")

for client in (admin,studio):
    client.request("/api/auth/logout","POST",{})
report={"time":datetime.now(timezone.utc).isoformat(),"passed":True,"checks":checks,"categories":len(boot["catalog"]["categories"]),
    "styles":sum(len(c["styles"]) for c in boot["catalog"]["categories"]),"templates":len(boot["templates"]),
    "project_count":len(projects),"existing_job_count":len(jobs),"csv_rows":csv_counts,
    "public_model":boot["settings"]["model"],"admin_login_verified":True,"internal_route_preserved":True,
    "wallet":studio_boot["wallet"],"external_model_calls":0,"frontend_files_scanned":scanned}
OUT.mkdir(parents=True,exist_ok=True)
(OUT/"本机功能验收.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
print(json.dumps(report,ensure_ascii=False,indent=2))
