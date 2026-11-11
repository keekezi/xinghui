"""通过本机 HTTP 服务进行真实模型联测，重跑沿用固定幂等键，不重复生成。"""
import argparse
import io
import json
from pathlib import Path
import sys
from datetime import datetime, timezone
from dotenv import dotenv_values
import requests
from PIL import Image, ImageChops

ROOT=Path(__file__).resolve().parent.parent
RUNTIME=ROOT/"backend"/"runtime"
FIXTURES=RUNTIME/"fixtures"
EVIDENCE=ROOT/"docs"/"验收"/"20261109-网站制作"
STATE=RUNTIME/"integration-state.json"
BASE="http://127.0.0.1:8790"
CATEGORIES={"maternity":("cream","standard"),"children":("fresh","standard"),"family":("warm","refined"),"wedding":("korean","refined")}

try: sys.stdout.reconfigure(encoding="utf-8")
except AttributeError: pass

class Client:
    def __init__(self, admin=False):
        env=dotenv_values(ROOT/"backend"/".env")
        self.s=requests.Session();self.s.trust_env=False
        self.request("GET","/api/bootstrap")
        prefix="PREVIEW_ADMIN" if admin else "PREVIEW_STUDIO"
        self.bootstrap=self.request("POST","/api/auth/login",json={"email":env[prefix+"_EMAIL"],"password":env[prefix+"_PASSWORD"]})
    def request(self,method,path,**kwargs):
        headers={"X-CSRFToken":self.s.cookies.get("csrftoken",""),"Origin":BASE}
        r=self.s.request(method,BASE+path,headers=headers,timeout=40,**kwargs)
        if r.status_code>=400:
            try: error=r.json().get("error",{})
            except ValueError: error={"code":"invalid_response","message":"响应非JSON"}
            raise RuntimeError(f"{method} {path} HTTP{r.status_code} "+str(error))
        if r.headers.get("Content-Type","").startswith("application/json"):return r.json()
        return r.content

def state():
    return json.loads(STATE.read_text(encoding="utf-8")) if STATE.exists() else {"jobs":{},"assets":{},"projects":{}}
def save(value):
    STATE.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding="utf-8")
def upload(client,project,category,name=None):
    filename=name or f"synthetic-{category}.jpg"
    assets=client.request("GET","/api/assets?project_id="+project)["assets"]
    found=next((a for a in assets if a["filename"]==filename),None)
    if found:return found
    with (FIXTURES/(category+".jpg")).open("rb") as stream:
        result=client.request("POST","/api/assets",data={"project_id":project},files={"files":(filename,stream,"image/jpeg")})
    if not result["assets"]:raise RuntimeError("合成样片导入失败")
    return result["assets"][0]
def recipe(client,category):
    style,tier=CATEGORIES[category]
    return next(t for t in client.bootstrap["templates"] if t["category"]==category and t["tier"]==tier and t["style_key"]==style)
def prepare():
    client=Client();data=state()
    data.setdefault("wallet_before",client.bootstrap["wallet"])
    projects=client.request("GET","/api/projects")["projects"]
    for category in CATEGORIES:
        project=next((p for p in projects if p["category"]==category and "接口联测" in p["name"]),None)
        if not project:project=client.request("POST","/api/projects",json={"category":category,"name":category+" · 接口联测"})["project"]
        asset=upload(client,project["id"],category);template=recipe(client,category)
        data["projects"][category]=project["id"];data["assets"][category]=asset["id"]
        payload={"asset_ids":[asset["id"]],"project_id":project["id"],"template_id":template["id"],"custom_prompt":"","options":{"preserve_moles":True,"skin_strength":"light","background_mode":"preserve_content"},"max_credits":template["credits"],"idempotency_key":"integration-20261109-"+category}
        quote=client.request("POST","/api/jobs/quote",json=payload)
        job=client.request("POST","/api/jobs",json=payload)["jobs"][0]
        data["jobs"][category]=job["id"];save(data)
        print(json.dumps({"category":category,"job":job["id"],"state":job["status"],"quoted_credits":quote["total_credits"]},ensure_ascii=False))
def status():
    client=Client();admin=Client(admin=True);data=state()
    jobs={j["id"]:j for j in admin.request("GET","/api/admin/jobs")["jobs"]}
    records=[]
    for category,job_id in data["jobs"].items():
        job=jobs[job_id]
        records.append({k:job.get(k) for k in ("id","category","tier","status","review_status","credits","output_width","output_height","error_code","error_message","attempts","recognized_revenue_cents")}|{"case":category})
    report={"time":datetime.now(timezone.utc).isoformat(),"provider":"https://api.kabuai.cn/v1","model":"gpt-image-2.5","fixture":"AI合成虚构人物；未使用顾客照片","wallet":client.request("GET","/api/wallet")["wallet"],"jobs":records}
    EVIDENCE.mkdir(parents=True,exist_ok=True)
    (EVIDENCE/"真实模型联测.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps(report,ensure_ascii=False,indent=2))
def approve():
    client=Client();data=state()
    for case,job_id in data["jobs"].items():
        j=client.request("GET","/api/jobs/"+job_id)["job"]
        if j["status"]=="succeeded":
            client.request("POST","/api/jobs/"+job_id+"/review",json={"status":"approved","note":"联测合成样片，经人工查看后用于流程验收"})
            print(json.dumps({"case":case,"approved":True},ensure_ascii=False))
def region():
    client=Client();data=state()
    parent=client.request("GET","/api/jobs/"+data["jobs"]["maternity"])["job"]
    if parent["review_status"]!="approved":raise RuntimeError("请先实际查看并批准孕妇样片")
    t=recipe(client,"maternity")
    payload={"asset_ids":[data["assets"]["maternity"]],"project_id":data["projects"]["maternity"],"template_id":t["id"],"parent_job_id":parent["id"],"custom_prompt":"只轻微整理局部肤色和临时小瑕疵，保持相貌与表情。","options":{"preserve_moles":True,"skin_strength":"light","background_mode":"locked","region":{"x":.22,"y":.02,"width":.56,"height":.32}},"max_credits":t["credits"],"idempotency_key":"integration-20261109-region"}
    j=client.request("POST","/api/jobs",json=payload)["jobs"][0]
    data["jobs"]["region"]=j["id"];save(data);print(json.dumps({"region_job":j["id"],"status":j["status"]}))
def batch():
    client=Client();data=state();template=recipe(client,"maternity")
    asset=upload(client,data["projects"]["maternity"],"maternity","synthetic-maternity-batch.jpg")
    payload={"asset_ids":[data["assets"]["maternity"],asset["id"]],"project_id":data["projects"]["maternity"],"template_id":template["id"],"sample_job_id":data["jobs"]["maternity"],"custom_prompt":"","options":{"preserve_moles":True,"skin_strength":"light","background_mode":"preserve_content"},"max_credits":template["credits"]*2,"idempotency_key":"integration-20261109-batch"}
    result=client.request("POST","/api/jobs",json=payload)
    assert len(result["jobs"])==1,"已通过样片应被复用"
    data["jobs"]["batch"]=result["jobs"][0]["id"];save(data);print(json.dumps({"batch":result["batch_id"],"new_jobs":len(result["jobs"]),"reused_sample":True}))
def download():
    client=Client();data=state()
    for case,job_id in data["jobs"].items():
        j=client.request("GET","/api/jobs/"+job_id)["job"]
        if j["status"]!="succeeded":continue
        raw=client.request("GET","/api/jobs/"+job_id+"/download")
        target=FIXTURES/(case+"-retouched.png");target.write_bytes(raw)
        with Image.open(io.BytesIO(raw)) as picture:
            print(json.dumps({"case":case,"size":list(picture.size),"bytes":len(raw)}))
    if (FIXTURES/"region-retouched.png").exists():
        import math
        original=Image.open(FIXTURES/"maternity-retouched.png").convert("RGB")
        output=Image.open(FIXTURES/"region-retouched.png").convert("RGB")
        w,h=original.size
        box=(math.floor(.22*w),math.floor(.02*h),math.ceil(.78*w),math.ceil(.34*h))
        difference=ImageChops.difference(original,output)
        difference.paste((0,0,0),box)
        result={"same_dimensions":original.size==output.size,"outside_region_pixel_identical":difference.getbbox() is None,"region_box":box}
        (EVIDENCE/"局部返工像素验证.json").write_text(json.dumps(result,indent=2),encoding="utf-8")
        print(json.dumps(result))
        assert result["outside_region_pixel_identical"],"区域外像素必须完全保持"
def main():
    p=argparse.ArgumentParser();p.add_argument("action",choices=["prepare","status","approve","region","batch","download"]);a=p.parse_args()
    globals()[a.action]()
if __name__=="__main__":main()

