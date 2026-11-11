"""生成可共享的非真人大图验证件，量化原像素、半透明边缘、蒙版对齐及结果尺寸。"""
import argparse
import hashlib
import json
from pathlib import Path
import numpy as np
from PIL import Image,ImageDraw

PROJECT = Path(__file__).resolve().parents[1]
OUT = PROJECT/"docs/验收/20261111-大图原尺寸抠图"
SHAPES = {"24MP":(4000,6000),"60MP":(7680,8192)}


def generate(label):
    width,height = SHAPES[label]
    original = Image.open(PROJECT/"docs/验收/20261110-离线模型对照/合成原片.png").convert("RGB")
    # Keep head proportions in a full-height studio canvas.
    scaled = original.resize((width,width),Image.Resampling.BICUBIC)
    image = Image.new("RGB",(width,height))
    top = (height-width)//2
    image.paste(scaled,(0,top))
    image.paste(scaled.crop((0,0,width,1)).resize((width,top)),(0,0))
    image.paste(scaled.crop((0,width-1,width,width)).resize((width,height-top-width)),(0,top+width))
    pen = ImageDraw.Draw(image)
    # Narrow strands crossing the original head/background interface stress boundary quality.
    for i in range(18):
        x = width*(.43+i*.003)
        pen.arc((int(x-width*.10),int(top+width*.05-i*1.4),int(x+width*.19),int(top+width*.26)),
                173,270,fill=(72,54,43),width=2+i%4)
    image.save(OUT/(label+"-合成影楼测试原图.jpg"),"JPEG",quality=91,subsampling=0)
    image.thumbnail((920,920))
    image.save(OUT/(label+"-输入预览.jpg"),quality=91)


def compare(label, source, result):
    with Image.open(source) as before, Image.open(result) as after:
        if before.size!=after.size or after.mode!="RGBA": raise ValueError("输出尺寸或透明通道错误")
        width,height = before.size
        rng = np.random.default_rng(20261111)
        checked = background = partial = 0
        for x,y in zip(rng.integers(0,width,16000),rng.integers(0,height,16000)):
            rgba = after.getpixel((int(x),int(y)))
            if rgba[3]==255:
                if rgba[:3]!=before.getpixel((int(x),int(y))): raise ValueError("前景改变底图像素")
                checked += 1
            elif rgba[3]==0:
                if rgba[:3]!=(0,0,0): raise ValueError("透明区未清除底色")
                background += 1
            else:
                partial += 1
        if min(checked,background,partial)<1: raise ValueError("蒙版采样缺少前景/背景/半透明区")
        edge = (int(width*.30),int((height-width)/2+width*.06),int(width*.60),int((height-width)/2+width*.21))
        cropped = after.crop(edge)
        checker = Image.new("RGB",cropped.size,"#efe5cb")
        checker.paste(cropped,mask=cropped.getchannel("A"))
        checker.thumbnail((1000,550))
        checker.save(OUT/(label+"-发丝边缘预览.png"))
        before.thumbnail((512,512))
        after.thumbnail((512,512))
        before.save(OUT/(label+"-工作底图缩略.jpg"))
        after.save(OUT/(label+"-结果缩略.png"))
    return {"source":list(SHAPES[label]),"result":[width,height],"opaque_identical_samples":checked,
            "fully_transparent_clean_samples":background,"partial_alpha_samples":partial,
            "png_bytes":result.stat().st_size,"sha256":hashlib.sha256(result.read_bytes()).hexdigest()}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=["generate","check"])
    parser.add_argument("--label",choices=list(SHAPES),required=True)
    parser.add_argument("--source",type=Path)
    parser.add_argument("--result",type=Path)
    args=parser.parse_args()
    OUT.mkdir(parents=True,exist_ok=True)
    if args.action=="generate": generate(args.label)
    else:
        metrics=compare(args.label,args.source,args.result)
        (OUT/(args.label+"-结果核验.json")).write_text(json.dumps(metrics,ensure_ascii=False,indent=2),encoding="utf-8")
        print(json.dumps(metrics))
