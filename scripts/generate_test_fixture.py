from pathlib import Path
import json,time,base64,hashlib
import requests
from dotenv import dotenv_values
from PIL import Image
from io import BytesIO

ROOT=Path(__file__).resolve().parent.parent
env=dotenv_values(ROOT/'backend'/'.env')
outdir=ROOT/'backend'/'runtime'/'fixtures'
outdir.mkdir(parents=True,exist_ok=True)
target=outdir/'synthetic-contact-sheet.png'
evidence=ROOT/'docs'/'验收'/'20261109-网站制作'
evidence.mkdir(parents=True,exist_ok=True)
if target.exists():
    print(json.dumps({'ok':True,'reused_existing':True,'file':str(target)},ensure_ascii=False))
    raise SystemExit(0)
if (outdir/'generation-checkpoint.json').exists():
    raise SystemExit('此联测请求已生成供应商结果，请用安全下载恢复检查点；禁止重复付费生成。')
prompt="""Create a single image as an exact 2 by 2 contact sheet containing four independent realistic photography portraits of entirely fictional people. No text, no logos, no borders or gaps; each panel occupies exactly one quarter of the canvas. Upper left: a fully clothed pregnant East Asian adult woman in a modest cream long dress, studio maternity portrait, natural skin texture. Upper right: a cheerful East Asian child about 7 years old in a simple yellow sweater, bright studio portrait, childlike face, fully clothed. Lower left: a family portrait of exactly three fictional East Asian people, two adult parents and one child, fully clothed, all three faces fully visible. Lower right: a wedding portrait of two fictional East Asian adults, a bride in a modest white wedding gown with lace and a groom in a dark suit, both faces fully visible. All panels photographed in soft imperfect studio light, with realistic minor skin blemishes and slightly uneven white balance, neutral warm background. Each person's head and clothing must fit comfortably within their own quadrant. Photo reference images for testing a portrait retouching application. Natural candid facial expressions, no exaggerated beauty retouching."""
started=time.monotonic()
receipt={'requested_model':env['IMAGE_MODEL'],'purpose':'为网站联测生成合成人像；不包含真实客户照片','request_type':'images/generations','started_at':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())}
try:
    response=requests.post(env['IMAGE_API_BASE_URL'].rstrip('/')+'/images/generations',headers={'Authorization':'Bearer '+env['IMAGE_API_KEY']},json={'model':env['IMAGE_MODEL'],'prompt':prompt,'n':1,'size':'1024x1536','quality':'high'},timeout=(15,240),allow_redirects=False)
    receipt['http_status']=response.status_code
    receipt['request_id']=response.headers.get('x-request-id','')[:200]
    if response.status_code!=200:
        receipt['ok']=False
        try: receipt['provider_error_code']=str(response.json().get('error',{}).get('code',''))[:100]
        except Exception: pass
    else:
        obj=response.json()
        receipt['usage']=obj.get('usage',{})
        item=obj.get('data',[{}])[0]
        raw=item.get('b64_json')
        if not raw:
            receipt['ok']=False;receipt['reason']='供应商返回URL或非base64结果，留待安全下载适配器处理'
            checkpoint=outdir/'generation-checkpoint.json'
            checkpoint.write_text(json.dumps(obj,ensure_ascii=False),encoding='utf-8')
        else:
            data=base64.b64decode(raw,validate=True)
            image=Image.open(BytesIO(data));image.load()
            image.convert('RGB').save(target,format='PNG')
            w,h=image.size
            names=['maternity','children','family','wedding']
            boxes=[(0,0,w//2,h//2),(w//2,0,w,h//2),(0,h//2,w//2,h),(w//2,h//2,w,h)]
            for name,box in zip(names,boxes):
                image.crop(box).convert('RGB').save(outdir/(name+'.jpg'),quality=95)
            receipt.update({'ok':True,'width':w,'height':h,'sha256':hashlib.sha256(target.read_bytes()).hexdigest(),'fixtures':names,'file':str(target)})
except Exception as e:
    receipt.update({'ok':False,'error_type':type(e).__name__,'result_unknown':True})
receipt['elapsed_seconds']=round(time.monotonic()-started,2)
(evidence/'合成样片生成记录.json').write_text(json.dumps(receipt,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps(receipt,ensure_ascii=False))
