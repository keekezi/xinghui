from pathlib import Path
import json,urllib.request,urllib.error,time
root=Path(__file__).resolve().parent.parent
env={}
for line in (root/'backend'/'.env').read_text(encoding='utf-8').splitlines():
    if '=' in line and not line.startswith('#'):
        key,value=line.split('=',1);env[key]=value
req=urllib.request.Request(env['IMAGE_API_BASE_URL'].rstrip('/')+'/models',headers={'Authorization':'Bearer '+env['IMAGE_API_KEY'],'Accept':'application/json'})
start=time.monotonic()
try:
    with urllib.request.urlopen(req,timeout=45) as res:
        data=json.load(res)
        models=[row.get('id','') for row in data.get('data',[]) if isinstance(row,dict)]
        out={'ok':True,'http_status':res.status,'requested_model':env['IMAGE_MODEL'],'exact_model_listed':env['IMAGE_MODEL'] in models,'image_model_ids':[x for x in models if 'image' in x.lower()][:30],'elapsed_seconds':round(time.monotonic()-start,2)}
except urllib.error.HTTPError as e:
    out={'ok':False,'http_status':e.code,'error':'供应商拒绝模型列表查询；未记录响应正文'}
except Exception as e:
    out={'ok':False,'error_type':type(e).__name__}
evidence=root/'docs'/'验收'/'20261109-网站制作'
evidence.mkdir(parents=True,exist_ok=True)
(evidence/'模型接入检查.json').write_text(json.dumps(out,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps(out,ensure_ascii=False))
