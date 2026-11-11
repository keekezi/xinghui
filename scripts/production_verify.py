"""S01 的只读公开入口、TLS、静态手册与供应商模型目录验证；不提交生成任务。"""
import datetime
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import socket
import ssl
import sys
import urllib.error
import urllib.request

BASE=Path("/srv/xinghui-image")
if os.uname().nodename!="iZw4sxp5o683taZ": raise RuntimeError("主机身份不符")
config={}
for line in (BASE/"shared/production.env").read_text().splitlines():
    if line:
        key,value=line.split("=",1);config[key]=json.loads(value)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(url, headers=None):
    opener=urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(urllib.request.Request(url, headers=headers or {}),timeout=25) as response:
            return response.status,response.headers,response.read(2*1024*1024)
    except urllib.error.HTTPError as exc:
        return exc.code,exc.headers,b""


report={"time":datetime.datetime.now(datetime.timezone.utc).isoformat(),"origin":"S01 server","read_only":True}
origin="https://image.fatesage.cn"
for suffix in ["/","/api/health","/docs/xinghui-image-guide.pdf","/api/jobs","/api/wallet","/api/projects"]:
    status,headers,body=request(origin+suffix)
    item={"status":status,"content_type":headers.get("Content-Type"),
          "hsts_present":bool(headers.get("Strict-Transport-Security"))}
    if suffix.endswith(".pdf"):
        item["pdf_header_valid"]=body.startswith(b"%PDF")
        item["content_length"]=headers.get("Content-Length")
    report[suffix]=item
status,headers,body=request(origin+"/api/bootstrap")
data=json.loads(body) if status==200 else {}
cookies=SimpleCookie()
for value in headers.get_all("Set-Cookie",[]): cookies.load(value)
report["bootstrap"]={"status":status,"is_preview":data.get("is_preview"),
                     "category_count":len(data.get("catalog",{}).get("categories",[])),
                     "template_count":len(data.get("templates",[])),
                     "anonymous_user":data.get("user") is None,
                     "csrf_cookie_secure":bool(cookies.get("csrftoken") and cookies["csrftoken"]["secure"])}
context=ssl.create_default_context()
with socket.create_connection(("image.fatesage.cn",443),timeout=15) as raw:
    with context.wrap_socket(raw,server_hostname="image.fatesage.cn") as tls:
        cert=tls.getpeercert()
        report["tls"]={"version":tls.version(),"subject_alt_names":cert.get("subjectAltName"),
                       "issuer":cert.get("issuer"),"not_after":cert.get("notAfter"),"verified":True}
try:
    model_status,_,model_body=request(config["IMAGE_API_BASE_URL"].rstrip("/")+"/models",
        {"Authorization":"Bearer "+config["IMAGE_API_KEY"],"User-Agent":"xinghui-readonly-deployment-check/1.0"})
    visible=None
    if model_status==200:
        try:
            model_data=json.loads(model_body)
            visible=any(isinstance(row,dict) and row.get("id")==config["IMAGE_MODEL"] for row in model_data.get("data",[]))
        except (ValueError,AttributeError,TypeError):
            pass
    report["provider_models"]={"http_status":model_status,"configured_model":config["IMAGE_MODEL"],
                               "configured_model_visible":visible,"generation_submitted":False}
except Exception as exc:
    report["provider_models"]={"error_type":type(exc).__name__,"generation_submitted":False}
print(json.dumps(report,ensure_ascii=False,indent=2))

