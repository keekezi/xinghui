import sys, json, numpy as np
sys.path.insert(0, '../../reference')
src = open('../../reference/validate.py').read().split("R = {}")[0]   # 只取场景生成与工具函数
exec(src)
import retouch_core as rc
# 对照用：低频层用全分辨率精确高斯（不走缩小图近似），便于和着色器逐像素比较
def exact_masked_gauss(img, mask, sigma):
    m = mask.astype(np.float32)
    den = np.maximum(rc.gauss(m, sigma), 1e-4)
    if img.ndim == 3:
        return rc.gauss(img * m[..., None], sigma) / den[..., None]
    return rc.gauss(img * m, sigma) / den
rc.masked_gauss = exact_masked_gauss
N = 1024
sc = make_scene(N, seed=1)
O = compose(sc)
skin, iod = sc['skin'], sc['iod']
ref = rc.even_skin(O, skin, iod, k_luma=0.6, k_chroma=0.5, protect_structure=False)
O.astype('<f4').tofile('O.bin'); skin.astype('<f4').tofile('skin.bin'); ref.astype('<f4').tofile('ref.bin')
s_hi, s_lo = rc.skin_scales(iod)
json.dump(dict(N=N, iod=float(iod), s_hi=float(s_hi), s_lo=float(s_lo), k=0.6, kc=0.5), open('meta.json', 'w'))
reg = eval_region(sc)
reg.astype('u1').tofile('reg.bin')
for name in ('logS', 'Bm', 'T'):
    sc['layers'][name].astype('<f4').tofile(name + '.bin')
print('ref ready', N, iod, s_hi, s_lo, layer_retention(sc, ref, reg))
