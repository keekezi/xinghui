"""保守的局部候选回贴检查，度量画幅、空间布局、边界及整体色偏。"""
import math
from statistics import fmean
from PIL import Image, ImageDraw, ImageFilter, ImageOps, ImageStat

REASONS = {
    "aspect": "模型返回画幅与选区不符",
    "structure": "选区轮廓、明暗结构或局部布局偏移",
    "edge": "选区边缘差异过大，可能出现接缝",
    "colour": "选区发生大幅偏色或曝光变化",
    "unchanged": "选区内没有可辨认的编辑变化",
}


def correlation(a, b):
    ma, mb = fmean(a), fmean(b)
    da = [x-ma for x in a]
    db = [x-mb for x in b]
    aa, bb = sum(x*x for x in da), sum(x*x for x in db)
    if aa < len(a)*36:
        return None
    if bb < len(a)*4:
        return 0.0
    return sum(x*y for x,y in zip(da,db)) / math.sqrt(aa*bb)


def composite(original, box, generated):
    """On rejection leave the working base pixel-identical. Modify only the ROI on acceptance."""
    left,top,right,bottom=box
    width,height=right-left,bottom-top
    ratio=(generated.width/generated.height)/(width/height)
    report={"check":"cloud_region_v1","fallback":False,"metrics":{"aspect_ratio_factor":round(ratio,4)}}
    reason=None
    if not .98 <= ratio <= 1.02:
        reason="aspect"
    else:
        # A tiny symmetric crop absorbs resolution rounding. The accepted patch retains its aspect ratio.
        col=generated.width/width
        row=generated.height/height
        scale=min(col,row)
        dx=(generated.width-width*scale)/2
        dy=(generated.height-height*scale)/2
        crop=(dx,dy,generated.width-dx,generated.height-dy)
        n=48
        src=original.resize((n,n), Image.Resampling.BOX, box=box)
        dest=generated.resize((n,n), Image.Resampling.BOX, box=crop)
        sx,tx=src.convert("L").tobytes(),dest.convert("L").tobytes()
        corr=correlation(sx,tx)
        weak_tiles=0
        for y in range(0,n,12):
            for x in range(0,n,12):
                indices=[j*n+i for j in range(y,y+12) for i in range(x,x+12)]
                local=correlation([sx[i] for i in indices],[tx[i] for i in indices])
                weak_tiles+=int(local is not None and local < .66)
        shifts=[b-a for a,b in zip(ImageStat.Stat(src).mean,ImageStat.Stat(dest).mean)]
        a,b=src.tobytes(),dest.tobytes()
        errors=[max(abs(a[i+k]-b[i+k]) for k in range(3)) for i in range(0,len(a),3)]
        edge=sorted(errors[y*n+x] for y in range(n) for x in range(n) if min(x,y,n-1-x,n-1-y)<3)
        p90=edge[math.floor(.9*(len(edge)-1))]
        report["metrics"].update(correlation=None if corr is None else round(corr,4),
            shifted_tiles=weak_tiles,border_p90=p90,border_mean=round(fmean(edge),2),
            mean_rgb_shift=[round(v,2) for v in shifts])
        if (corr is not None and corr<.86) or weak_tiles>=3:
            reason="structure"
        elif max(abs(v) for v in shifts)>35 or max(shifts)-min(shifts)>24:
            reason="colour"
        elif p90>46 or fmean(edge)>22:
            reason="edge"
        elif max(errors)<2:
            reason="unchanged"
        if reason is None:
            patch=ImageOps.fit(generated,(width,height),method=Image.Resampling.LANCZOS)
            feather=max(1,min(16,min(width,height)//32))
            mask=Image.new("L",(width,height),0)
            ImageDraw.Draw(mask).rectangle((feather,feather,width-feather-1,height-feather-1),fill=255)
            original.paste(patch,(left,top),mask.filter(ImageFilter.GaussianBlur(feather/2)))
    if reason:
        report.update(fallback=True, reason=reason, message=REASONS[reason])
    return report
