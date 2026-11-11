"""以小蒙版和原尺寸 RGB 扫描条出图。解码与模型分两个子进程，不叠加内存。"""
import json
import errno
import os
import shutil
import struct
import zlib
from pathlib import Path
from PIL import Image, ImageFilter

MAX_PIXELS = 60*1024*1024
MATTE_TOOLS = {"modnet_cutout","modnet_background"}


def discard_cache(file,start,size):
    if hasattr(os,"posix_fadvise"):
        try:
            os.posix_fadvise(file.fileno(),start,size,os.POSIX_FADV_DONTNEED)
        except OSError as exc:
            if exc.errno not in (errno.EINVAL,errno.ENOSYS,errno.ENOTSUP):
                raise


def evict(file, start, end):
    # Do not keep an entire scratch image charged to the Linux service cgroup as dirty page cache.
    if hasattr(os,"posix_fadvise") and end > start:
        file.flush()
        os.fdatasync(file.fileno())
        discard_cache(file,start,end-start)


def decode_source(source, work):
    with Image.open(source) as image:
        width,height = image.size
        if image.format not in {"JPEG","PNG"} or width*height>MAX_PIXELS:
            raise ValueError("底图格式或像素超过工作图限制")
        # Account for raw scratch plus the two temporary PNG copies used during publication.
        if shutil.disk_usage(work).free < width*height*13 + 128*1024**2:
            raise ValueError("可用磁盘不足以生成原尺寸结果，请释放空间后重试")
        stride = max(1,min(128,240_000//width))
        alpha = image.mode=="RGBA"
        with (work/"source.rgb").open("wb") as raw:
            checkpoint = 0
            for y in range(0,height,stride):
                with image.crop((0,y,width,min(height,y+stride))) as band:
                    if alpha:
                        rgb = Image.new("RGB",band.size,"white")
                        rgb.paste(band,mask=band.getchannel("A"))
                    else:
                        rgb = band if band.mode=="RGB" else band.convert("RGB")
                    raw.write(rgb.tobytes())
                    if rgb is not band:
                        rgb.close()
                if raw.tell()-checkpoint>=4*1024**2:
                    evict(raw,checkpoint,raw.tell())
                    checkpoint = raw.tell()
            evict(raw,checkpoint,raw.tell())
        image.thumbnail((1024,1024),Image.Resampling.LANCZOS)
        if alpha:
            guide = Image.new("RGB",image.size,"white")
            guide.paste(image,mask=image.getchannel("A"))
        else:
            guide = image.convert("RGB")
        guide.save(work/"guide.png")
    (work/"geometry.json").write_text(json.dumps([width,height]),encoding="ascii")


def color_guides(guide,alpha):
    import numpy as np
    image = np.asarray(guide,dtype=np.float32)
    a = np.asarray(alpha,dtype=np.float32)/255
    candidates = []
    for weights in (a**4,(1-a)**4):
        w = np.asarray(Image.fromarray(np.rint(weights*255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(5)),
                       dtype=np.float32)/255
        weighted = Image.fromarray(np.rint(image*weights[...,None]).astype(np.uint8)).filter(ImageFilter.GaussianBlur(5))
        rgb = np.asarray(weighted,dtype=np.float32)/np.maximum(w[...,None],.015)
        rgb[w<.015] = image[w<.015]
        candidates.append(Image.fromarray(np.rint(rgb.clip(0,255)).astype(np.uint8)))
    return candidates


def projected_band(low, width, top, bottom, height):
    import numpy as np
    return np.array(low.resize((width,bottom-top),Image.Resampling.BILINEAR,
                    box=(0,low.height*top/height,low.width,min(low.height,low.height*bottom/height))))


def refine(rgb, prior, fg, bg):
    import numpy as np
    boundary = (prior>1)&(prior<254)
    if not np.any(boundary):
        return prior
    # Project high-resolution colors onto locally estimated foreground/background colors.
    # Keep the network prior where foreground/background colors are too similar.
    f = fg[boundary].astype(np.float32)
    b = bg[boundary].astype(np.float32)
    delta = f-b
    contrast = np.sum(delta*delta,axis=1)
    fitted = np.sum((rgb[boundary].astype(np.float32)-b)*delta,axis=1)/np.maximum(contrast,1)
    a = prior[boundary].astype(np.float32)/255
    confidence = (.82*np.clip((contrast-225)/2000,0,1)*np.minimum(1,6*np.minimum(a,1-a)))
    prior[boundary] = np.rint(255*(a+confidence*(np.clip(fitted,0,1)-a))).astype(np.uint8)
    return prior


def png_chunk(out,tag,data):
    out.write(struct.pack(">I",len(data)))
    out.write(tag)
    out.write(data)
    out.write(struct.pack(">I",zlib.crc32(data,zlib.crc32(tag))&0xffffffff))


def composite(work,alpha,guide,tool,color):
    import numpy as np
    width,height = json.loads((work/"geometry.json").read_text())
    if (work/"source.rgb").stat().st_size != width*height*3:
        raise ValueError("工作图不完整")
    fg,bg = color_guides(guide,alpha)
    transparent = tool=="modnet_cutout"
    fill = np.array([233,233,233] if transparent else list(bytes.fromhex(color[1:])),dtype=np.uint16)
    stride = max(1,min(128,180_000//width))
    scale = min(1,1400/max(width,height))
    pw,ph = max(1,round(width*scale)),max(1,round(height*scale))
    preview = np.empty((ph,pw,3),dtype=np.uint8)
    xs = np.minimum(width-1,((np.arange(pw)+.5)*width/pw).astype(np.int32))
    ys = np.minimum(height-1,((np.arange(ph)+.5)*height/ph).astype(np.int32))
    # Keep edges and top/bottom stripe boundaries spatially aligned in source coordinates.
    transition_pixels = 0
    with (work/"source.rgb").open("rb") as raw,(work/"result.png").open("wb") as out:
        out.write(b"\x89PNG\r\n\x1a\n")
        png_chunk(out,b"IHDR",struct.pack(">IIBBBBB",width,height,8,6 if transparent else 2,0,0,0))
        compress = zlib.compressobj(2)
        flush_at = 0
        for top in range(0,height,stride):
            bottom = min(height,top+stride)
            rgb = np.frombuffer(raw.read((bottom-top)*width*3),dtype=np.uint8).reshape(-1,width,3)
            prior = projected_band(alpha,width,top,bottom,height)
            if np.any((prior>1)&(prior<254)):
                prior = refine(rgb,prior,projected_band(fg,width,top,bottom,height),projected_band(bg,width,top,bottom,height))
            # The model often returns 0.999 on opaque skin; round those plateaus to solid
            # foreground and eliminate tiny background haze, retaining soft transition pixels.
            prior[prior>=253]=255
            prior[prior<=2]=0
            transition_pixels += int(np.count_nonzero((prior>0)&(prior<255)))
            a = prior.astype(np.uint16)[...,None]
            if transparent:
                band = np.empty((bottom-top,width,4),dtype=np.uint8)
                band[...,:3] = rgb
                band[...,:3][prior==0] = 0
                band[...,3] = prior
            else:
                band = ((rgb*a + fill*(255-a)+127)//255).astype(np.uint8)
            i,j = np.searchsorted(ys,[top,bottom])
            if i<j:
                indexes = (ys[i:j,None]-top,xs[None,:])
                if transparent:
                    opaque = a[indexes]
                    preview[i:j] = (rgb[indexes]*opaque+fill*(255-opaque)+127)//255
                else:
                    preview[i:j] = band[indexes]
            # PNG filter Sub. Each row is independent, the compressor spans all bands.
            encoded = np.empty((bottom-top,1+width*band.shape[2]),dtype=np.uint8)
            encoded[:,0] = 1
            filtered = encoded[:,1:].reshape(band.shape)
            filtered[:,0] = band[:,0]
            np.subtract(band[:,1:],band[:,:-1],out=filtered[:,1:])
            chunk = compress.compress(encoded.tobytes())
            if chunk: png_chunk(out,b"IDAT",chunk)
            if out.tell()-flush_at>=4*1024**2:
                evict(out,flush_at,out.tell())
                flush_at=out.tell()
            discard_cache(raw,top*width*3,(bottom-top)*width*3)
        tail = compress.flush()
        if tail: png_chunk(out,b"IDAT",tail)
        png_chunk(out,b"IEND",b"")
        evict(out,flush_at,out.tell())
    Image.fromarray(preview).save(work/"preview.jpg",quality=93)
    return {"source_size":[width,height],"inference_input":[512,512],"edge_refinement":"local_color_projection_v1",
            "band_rows":stride, "partial_alpha_pixels":transition_pixels}
