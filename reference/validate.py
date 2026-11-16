"""validate.py — 在带真值分层的合成人像上验证 retouch_core 的核心算法。

用法：python3 validate.py      （约 2 分钟，结果打印到屏幕并写入 results.json）
依赖：numpy、scipy、opencv-contrib-python（需要 cv2.ximgproc）

合成图的亮度 = 光影 × 色块 × 纹理 × 瑕疵，各层已知，所以能精确测量每个算法对每一层保留了多少。
注意：这是数学和流程层面的验证，不代表真实人像上的最终效果；真实样片的校准要另做。

实验一览：
  A   三频段匀肤，对比同等去色块力度下的高斯模糊 / 双边滤波
  A2  瑕疵检测（瑕疵 / 痣 / 拿不准 三分类）与纹理保留式修补
  B   局部仿射色彩迁移：把「模拟的生成式结果」的观感搬回原片像素
  C   球谐光照拟合 + 增益图重打光
"""
import json, time, sys
import numpy as np, cv2
from scipy import ndimage as ndi
import retouch_core as rc

EPS = rc.EPS

def bandnoise(shape, s_small, s_large, rng):
    n = rng.standard_normal(shape).astype(np.float32)
    a = rc.gauss(n, s_small) if s_small > 0 else n
    x = a - rc.gauss(n, s_large)
    return (x / x.std()).astype(np.float32)

def ell(u, v, cu, cv_, ru, rv):
    return ((u - cu) / ru) ** 2 + ((v - cv_) / rv) ** 2

def soft_inside(e, r_px):  # e: 椭圆方程值(<1 在内)；r_px: 短半轴像素，用来把边缘软化到约 2px
    d = (1 - np.sqrt(np.maximum(e, 1e-8))) * r_px
    return np.clip(d / 2.0 + 0.5, 0, 1).astype(np.float32)

def make_scene(N=2048, seed=1):
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32)
    u = (xx - N / 2) / (N / 2); v = (yy - N / 2) / (N / 2)
    half = N / 2
    a, b, c = 0.55, 0.72, 0.5
    fe = ell(u, v, 0, 0, a, b)
    face = soft_inside(fe, a * half)
    iod = 0.44 * half

    feats = [  # (cu, cv, ru, rv, kind)
        (-0.22, -0.12, 0.085, 0.038, 'eye'), (0.22, -0.12, 0.085, 0.038, 'eye'),
        (-0.22, -0.24, 0.11, 0.018, 'brow'), (0.22, -0.24, 0.11, 0.018, 'brow'),
        (0.0, 0.36, 0.15, 0.045, 'mouth'),
        (-0.045, 0.14, 0.018, 0.012, 'nostril'), (0.045, 0.14, 0.018, 0.012, 'nostril')]
    feat = np.zeros((N, N), np.float32); feat_rgb = np.zeros((N, N, 3), np.float32)
    col = {'eye': (0.03, 0.025, 0.02), 'brow': (0.04, 0.03, 0.025), 'mouth': (0.45, 0.12, 0.12), 'nostril': (0.03, 0.02, 0.02)}
    for cu, cv_, ru, rv, kind in feats:
        m = soft_inside(ell(u, v, cu, cv_, ru, rv), min(ru, rv) * half)
        feat_rgb = feat_rgb * (1 - m[..., None]) + np.array(col[kind], np.float32) * m[..., None]
        feat = np.maximum(feat, m)

    # 光影：椭球法线 + 左上方主光
    nz = np.sqrt(np.clip(1 - fe, 0, 1))
    nrm = np.stack([u / a**2, v / b**2, nz / c], -1)
    nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-8
    l = np.array([-0.55, -0.45, 0.70], np.float32); l /= np.linalg.norm(l)
    S = 0.35 + 0.85 * np.clip(nrm @ l, 0, None)

    L = dict(
        logS=np.log(S).astype(np.float32),
        Bm=0.06 * bandnoise((N, N), 8, 35, rng),      # 中频亮度色块
        Br=0.035 * bandnoise((N, N), 8, 35, rng),     # 中频泛红色块
        T=0.035 * bandnoise((N, N), 0, 1.6, rng),     # 高频毛孔纹理
    )
    # 瑕疵（痘/红印）与痣
    blemY = np.zeros((N, N), np.float32); blemR = np.zeros((N, N), np.float32); moleY = np.zeros((N, N), np.float32)
    pts = []
    inner = (ell(u, v, 0, 0, a * 0.86, b * 0.86) < 1) & (ndi.binary_dilation(feat > 0.01, iterations=40) == 0)
    cand = np.argwhere(inner)
    tries = 0
    while len(pts) < 28 and tries < 5000:
        tries += 1
        cy, cx = cand[rng.integers(len(cand))]
        if any((cy - p[0]) ** 2 + (cx - p[1]) ** 2 < 70 ** 2 for p in pts):
            continue
        kind = 'mole' if len(pts) < 3 else 'blemish'
        sg = rng.uniform(4, 6) if kind == 'mole' else rng.uniform(3, 8)
        r2 = (yy - cy) ** 2 + (xx - cx) ** 2
        if kind == 'mole':
            moleY += -1.0 * np.exp(-(r2 / (2 * sg ** 2)) ** 2)
        else:
            dep = rng.uniform(0.25, 0.45)
            g = np.exp(-r2 / (2 * sg ** 2))
            blemY += -dep * g; blemR += rng.uniform(0.15, 0.30) * g
        pts.append((int(cy), int(cx), float(sg), kind))
    L.update(blemY=blemY, blemR=blemR, moleY=moleY)

    # 非皮肤区域
    hair_m = soft_inside(ell(u, v, 0, -0.12, 0.78, 0.95), 0.78 * half) * (v < 0.35)
    strand = rc.gauss(rng.standard_normal((N, N)).astype(np.float32), 0.7)
    strand = cv2.GaussianBlur(strand, (0, 0), sigmaX=0.8, sigmaY=14); strand /= strand.std()
    hair = np.array([0.035, 0.022, 0.015], np.float32) * np.exp(0.5 * strand)[..., None]
    bg = np.array([0.25, 0.30, 0.38], np.float32) * (1 + 0.3 * v)[..., None]
    for (x0, y0, x1, y1, k) in [(0.05, 0.08, 0.2, 0.45, 1.5), (0.78, 0.2, 0.95, 0.7, 0.6), (0.02, 0.6, 0.12, 0.95, 1.3)]:
        r = (xx / N > x0) & (xx / N < x1) & (yy / N > y0) & (yy / N < y1)
        bg[r] *= k
    bg *= np.exp(0.03 * bandnoise((N, N), 0, 3, rng))[..., None]
    cloth_m = (v > 0.8).astype(np.float32)
    cloth = np.array([0.80, 0.80, 0.78], np.float32) * np.exp(0.08 * bandnoise((N, N), 3, 20, rng))[..., None]

    sc = dict(N=N, iod=iod, u=u, v=v, face=face, feat=feat, feat_rgb=feat_rgb, normals=nrm.astype(np.float32),
              layers=L, pts=pts, hair_m=hair_m.astype(np.float32), hair=hair, bg=bg.astype(np.float32),
              cloth_m=cloth_m, cloth=cloth, noise=(0.002 * rng.standard_normal((N, N, 3))).astype(np.float32),
              S_true=S.astype(np.float32))
    # 算法实际拿到的皮肤掩膜：脸内缩 + 五官外扩（模拟分割 + 关键点多边形留边）
    core = ndi.binary_erosion(face > 0.5, iterations=6) & ~ndi.binary_dilation(feat > 0.02, iterations=8)
    sc['skin'] = np.clip(rc.gauss(core.astype(np.float32), 2.0), 0, 1)
    return sc

BASE = np.array([0.72, 0.42, 0.31], np.float32)

def compose(sc, k_m=0.0, k_r=0.0, blem=1.0, mole=1.0, gain=None, grade=None, tex=1.0, noise=True, logS=None):
    L = sc['layers']
    logS = L['logS'] if logS is None else logS
    logY = logS + (1 - k_m) * L['Bm'] + tex * L['T'] + blem * L['blemY'] + mole * L['moleY']
    cr = np.log(BASE[0] / BASE[1]) + (1 - k_r) * L['Br'] + blem * L['blemR']
    cb = np.log(BASE[2] / BASE[1]) - 0.5 * (1 - k_r) * L['Br'] - 0.5 * blem * L['blemR']
    Y = np.exp(logY) * (rc.REC709 @ BASE)
    g = Y / (rc.REC709[0] * np.exp(cr) + rc.REC709[1] + rc.REC709[2] * np.exp(cb))
    skin_rgb = np.stack([g * np.exp(cr), g, g * np.exp(cb)], -1)
    img = sc['bg'].copy()
    for m, layer in ((sc['hair_m'], sc['hair']), (sc['cloth_m'], sc['cloth']), (sc['face'], skin_rgb), (sc['feat'], sc['feat_rgb'])):
        img = img * (1 - m[..., None]) + layer * m[..., None]
    if gain is not None: img = img * gain[..., None]
    if grade is not None: img = grade(img)
    if noise: img = img + sc['noise']
    return np.clip(img, 0, 1).astype(np.float32)

def eval_region(sc, margin=24):
    """皮肤内部、远离五官和瑕疵的像素，用来做分层回归。"""
    N = sc['N']
    ok = ndi.binary_erosion(sc['skin'] > 0.99, iterations=margin)
    yy, xx = np.mgrid[0:N, 0:N]
    for cy, cx, sg, kind in sc['pts']:
        ok &= ((yy - cy) ** 2 + (xx - cx) ** 2) > (5 * sg + 10) ** 2
    return ok

def layer_retention(sc, out, region, logS=None):
    """把输出的 log 亮度对已知的 光影 / 色块 / 纹理 三层做最小二乘回归，系数即各层的保留率。"""
    L = sc['layers']
    logS = L['logS'] if logS is None else logS
    y = np.log(rc.luminance(out) + EPS)[region]
    X = np.stack([logS[region], L['Bm'][region], L['T'][region], np.ones(region.sum(), np.float32)], -1)
    idx = np.random.default_rng(0).choice(len(y), size=min(len(y), 400000), replace=False)
    coef, *_ = np.linalg.lstsq(X[idx], y[idx], rcond=None)
    # 泛红色块保留率（log R/G 对 Br 的回归）
    cr = np.log((out[..., 0] + EPS) / (out[..., 1] + EPS))[region]
    Xr = np.stack([L['Br'][region], np.ones(region.sum(), np.float32)], -1)
    cr_coef, *_ = np.linalg.lstsq(Xr[idx], cr[idx], rcond=None)
    return dict(shading=float(coef[0]), blotch=float(coef[1]), texture=float(coef[2]), red_blotch=float(cr_coef[0]))

def psnr(a, b, m=None):
    d = (rc.srgb_encode(a) - rc.srgb_encode(b)) ** 2
    mse = d[m].mean() if m is not None else d.mean()
    return float(10 * np.log10(1.0 / max(mse, 1e-12)))

R = {}
t0 = time.time()
sc = make_scene(2048, seed=1)
O = compose(sc)
skin, iod = sc['skin'], sc['iod']
reg = eval_region(sc)
R['scene'] = dict(size=sc['N'], iod_px=float(iod), sigma_hi=float(rc.skin_scales(iod)[0]), sigma_lo=float(rc.skin_scales(iod)[1]),
                  n_blemish=sum(p[3] == 'blemish' for p in sc['pts']), n_mole=sum(p[3] == 'mole' for p in sc['pts']),
                  input_retention=layer_retention(sc, O, reg))
print('scene built', round(time.time() - t0, 1), 's'); sys.stdout.flush()

# ---------------------------------------------------------------- 实验 A：匀肤
t = time.time(); ours = rc.even_skin(O, skin, iod, k_luma=0.6, k_chroma=0.5, protect_structure=False); t_even = time.time() - t
ret_ours = layer_retention(sc, ours, reg)
ours_ps = rc.even_skin(O, skin, iod, k_luma=0.6, k_chroma=0.5, protect_structure=True)
ret_ours_ps = layer_retention(sc, ours_ps, reg)

def gauss_smooth(O, sigma, alpha=1.0):
    sm = rc.masked_gauss(O, skin, sigma)
    w = (skin * alpha)[..., None]
    return O * (1 - w) + sm * w

def bilateral_smooth(O, sc_, ss_):
    s = rc.srgb_encode(O)
    f = cv2.bilateralFilter(s, d=0, sigmaColor=sc_, sigmaSpace=ss_)
    return O * (1 - skin[..., None]) + rc.srgb_decode(f) * skin[..., None]

target = ret_ours['blotch']
best_g = min(((abs(layer_retention(sc, gauss_smooth(O, s), reg)['blotch'] - target), s) for s in (4, 6, 8, 10, 12, 14, 17, 20, 24)), key=lambda x: x[0])
ret_g = layer_retention(sc, gauss_smooth(O, best_g[1]), reg)
best_b = None
for ss_ in (9, 14):
    for sc_ in (0.03, 0.045, 0.06, 0.08, 0.11, 0.15):
        r_ = layer_retention(sc, bilateral_smooth(O, sc_, ss_), reg)
        d = abs(r_['blotch'] - target)
        if best_b is None or d < best_b[0]: best_b = (d, sc_, ss_, r_)
R['A_even_skin'] = dict(ours_linear=ret_ours, ours_structure_protect=ret_ours_ps, seconds_4MP_cpu=round(t_even, 2),
                        gaussian_blur=dict(sigma=best_g[1], **ret_g),
                        bilateral=dict(sigmaColor=best_b[1], sigmaSpace=best_b[2], **best_b[3]))
print('A done'); sys.stdout.flush()

# 边缘光晕：归一化卷积（带掩膜）对比 普通高斯（不带掩膜）
ideal_even = compose(sc, k_m=0.6, k_r=0.5)
ones = np.ones_like(skin)
def even_nomask(O):
    out = rc.even_skin(O, ones, iod, 0.6, 0.5, protect_structure=False)
    return O * (1 - skin[..., None]) + out * skin[..., None]
ring = ndi.binary_dilation(sc['feat'] > 0.02, iterations=int(0.5 * rc.skin_scales(iod)[1])) & (skin > 0.99)
def ring_err(img):
    return float(np.sqrt(((np.log(rc.luminance(img) + EPS) - np.log(rc.luminance(ideal_even) + EPS))[ring] ** 2).mean()))
R['A_halo_near_features_rms_log'] = dict(masked=ring_err(ours), unmasked=ring_err(even_nomask(O)), untouched=ring_err(O))

# ---------------------------------------------------------------- 实验 A2：瑕疵检测与修补
t = time.time(); bm, lab, props = rc.detect_blemishes(O, skin, iod); t_det = time.time() - t
truth = [(cy, cx, sg, k) for cy, cx, sg, k in sc['pts']]
hit = {i: None for i in range(len(truth))}
fp = 0
for p in props:
    d = [np.hypot(p['cy'] - cy, p['cx'] - cx) for cy, cx, sg, k in truth]
    j = int(np.argmin(d))
    if d[j] < 3 * truth[j][2] + 6:
        hit[j] = p
    else:
        fp += 1
rec_b = sum(hit[i] is not None for i, tt in enumerate(truth) if tt[3] == 'blemish')
rec_m = sum(hit[i] is not None for i, tt in enumerate(truth) if tt[3] == 'mole')
kind_ok = sum(hit[i] is not None and hit[i]['kind'] == tt[3] for i, tt in enumerate(truth))
n_hit = sum(h is not None for h in hit.values())
# 只修「瑕疵」，保留「痣」
keep_labels = [p['label'] for p in props if p['kind'] == 'blemish']
mask_heal = np.isin(lab, keep_labels)
t = time.time(); healed = rc.heal(O, skin, mask_heal, iod); t_heal = time.time() - t
clean_truth = compose(sc, blem=0.0)  # 真值：没有瑕疵、其余不变
logd = lambda a, b: np.log(rc.luminance(a) + EPS) - np.log(rc.luminance(b) + EPS)
res_before, res_after, tex_ratio = [], [], []
hp = lambda img: np.log(rc.luminance(img) + EPS) - rc.gauss(np.log(rc.luminance(img) + EPS), rc.skin_scales(iod)[0])
hp_h, hp_o = hp(healed), hp(clean_truth)
yy, xx = np.mgrid[0:sc['N'], 0:sc['N']]
for i, (cy, cx, sg, k) in enumerate(truth):
    if k != 'blemish' or hit[i] is None: continue
    core = ((yy - cy) ** 2 + (xx - cx) ** 2) < (1.0 * sg) ** 2
    res_before.append(abs(logd(O, clean_truth)[core].mean())); res_after.append(abs(logd(healed, clean_truth)[core].mean()))
    patch = ((yy - cy) ** 2 + (xx - cx) ** 2) < (2.0 * sg) ** 2
    tex_ratio.append(hp_h[patch].std() / hp_o[patch].std())
lg = lambda a: np.log(rc.luminance(a) + EPS)
cb_, ca_ = [], []
for i, (cy, cx, sg, k) in enumerate(truth):
    if k != 'blemish': continue
    r2 = (yy - cy) ** 2 + (xx - cx) ** 2
    core = r2 < sg ** 2; ringm = (r2 > (3.0 * sg) ** 2) & (r2 < (4.5 * sg) ** 2)
    cb_.append(abs(lg(O)[core].mean() - lg(O)[ringm].mean())); ca_.append(abs(lg(healed)[core].mean() - lg(healed)[ringm].mean()))
rng_n = np.random.default_rng(3); nat = []; cand_n = np.argwhere(reg)
for _ in range(300):
    cy, cx = cand_n[rng_n.integers(len(cand_n))]
    r2 = (yy - cy) ** 2 + (xx - cx) ** 2
    nat.append(abs(lg(O)[r2 < 5.5 ** 2].mean() - lg(O)[(r2 > 16.5 ** 2) & (r2 < 24.75 ** 2)].mean()))
R['A2_contrast_vs_surrounding'] = dict(before=float(np.mean(cb_)), after=float(np.mean(ca_)), after_p90=float(np.percentile(ca_, 90)),
                                       removed_pct=float(100 * (1 - np.mean(ca_) / np.mean(cb_))), natural_clean_skin=float(np.mean(nat)))
mole_kept = []
for i, (cy, cx, sg, k) in enumerate(truth):
    if k != 'mole': continue
    core = ((yy - cy) ** 2 + (xx - cx) ** 2) < sg ** 2
    mole_kept.append(float(np.abs(logd(healed, O)[core]).mean()))
truth_idx_of = {}
for p in props:
    d = [np.hypot(p['cy'] - cy, p['cx'] - cx) for cy, cx, sg, k in truth]
    j = int(np.argmin(d)); truth_idx_of[p['label']] = j if d[j] < 3 * truth[j][2] + 6 else None
wrong_heal = sum(1 for p in props if p['kind'] == 'blemish' and truth_idx_of[p['label']] is None)
left_alone = sum(1 for p in props if p['kind'] == 'uncertain')
R['A2_counts'] = dict(healed_not_a_blemish=wrong_heal, uncertain_left_alone=left_alone,
                      kinds={k: sum(p['kind'] == k for p in props) for k in ('blemish', 'mole', 'uncertain')})
R['A2_blemish'] = dict(truth_blemish=sum(tt[3] == 'blemish' for tt in truth), truth_mole=sum(tt[3] == 'mole' for tt in truth),
                       detected=len(props), recall_blemish=rec_b, recall_mole=rec_m, false_positive=fp,
                       kind_correct=kind_ok, kind_total=n_hit,
                       depth_before_log=float(np.mean(res_before)), depth_after_log=float(np.mean(res_after)),
                       removed_pct=float(100 * (1 - np.mean(res_after) / np.mean(res_before))),
                       texture_energy_ratio_in_patch=float(np.mean(tex_ratio)),
                       mole_change_log=float(np.mean(mole_kept)) if mole_kept else None,
                       seconds_detect=round(t_det, 2), seconds_heal=round(t_heal, 2))
print('A2 done'); sys.stdout.flush()

# ---------------------------------------------------------------- 实验 B：局部仿射色彩迁移
N = sc['N']; u, v = sc['u'], sc['v']
relight = np.exp(0.45 * np.exp(-((u / 0.5) ** 2 + ((v + 0.05) / 0.6) ** 2)) - 0.18).astype(np.float32)  # 脸中部提亮、四周压暗
M = np.array([[1.06, 0.02, -0.03], [0.0, 1.0, 0.0], [-0.02, 0.0, 0.94]], np.float32)  # 偏暖
def grade(img):
    x = np.clip(img @ M.T, 0, None)
    x = 1.08 * np.power(x, 0.88)
    return x / (1 + 0.25 * np.clip(x - 0.6, 0, None))  # 高光缓降
ideal = compose(sc, k_m=0.6, k_r=0.5, blem=0.0, gain=relight, grade=grade)       # 理想成片：观感改了，纹理和几何是原片的
s = 4; n = N // s
ideal_low = cv2.resize(ideal, (n, n), interpolation=cv2.INTER_AREA)
O_low = cv2.resize(O, (n, n), interpolation=cv2.INTER_AREA)

def fake_generative(ideal_low, seed=7, jitter=1.2, change_content=True):
    """模拟生成式模型的输出：观感对，但纹理是重新生成的、几何有抖动、局部内容被改。"""
    rng = np.random.default_rng(seed)
    h = ideal_low.shape[0]
    E = rc.gauss(ideal_low, 1.1)                                                       # 原纹理丢失
    E = E * np.exp(0.035 * bandnoise((h, h), 0, 1.2, rng))[..., None]                  # 新生成的假纹理
    fx = rc.gauss(rng.standard_normal((h, h)).astype(np.float32), 24); fy = rc.gauss(rng.standard_normal((h, h)).astype(np.float32), 24)
    fx *= jitter / fx.std(); fy *= jitter / fy.std()                                   # 平滑的几何抖动（RMS≈jitter 像素）
    gy, gx = np.mgrid[0:h, 0:h].astype(np.float32)
    E = cv2.remap(E, gx + fx, gy + fy, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    if change_content:                                                                 # 把左眼画大一圈（典型的「不像本人」）
        uu = (gx - h / 2) / (h / 2); vv = (gy - h / 2) / (h / 2)
        big = soft_inside(ell(uu, vv, -0.22, -0.12, 0.085 * 1.35, 0.038 * 1.6), 0.038 * h / 2)
        E = E * (1 - big[..., None]) + np.array([0.03, 0.025, 0.02], np.float32) * big[..., None]
    return np.clip(E, 0, 1).astype(np.float32), float(np.sqrt((fx ** 2 + fy ** 2).mean()))
E_low, jit = fake_generative(ideal_low)

t = time.time(); ours_B, conf = rc.transfer_look(O, E_low, fallback=True); t_tr = time.time() - t
ours_B_nf, _ = rc.transfer_look(O, E_low, fallback=False)
up = cv2.resize(E_low, (N, N), interpolation=cv2.INTER_CUBIC)                           # 做法 0：生成后直接放大
delta = cv2.resize(rc.gauss(E_low - O_low, 6), (N, N), interpolation=cv2.INTER_LINEAR)
naive = np.clip(O + delta, 0, 1)                                                        # 做法 1：低频差值直接相加

edge_band = ndi.binary_dilation(ndi.morphological_gradient((sc['feat'] > 0.5).astype(np.uint8), size=3) > 0, iterations=10) | \
            ndi.binary_dilation(ndi.morphological_gradient((sc['face'] > 0.5).astype(np.uint8), size=3) > 0, iterations=10)
eye_zone = ell(u, v, -0.22, -0.12, 0.085 * 1.6, 0.038 * 2.2) < 1
def lowfreq_err(img):  # 观感误差：大尺度（σ=24px）上的 sRGB 差
    d = rc.gauss(rc.srgb_encode(img), 24) - rc.gauss(rc.srgb_encode(ideal), 24)
    return float(np.sqrt((d ** 2).mean()) * 255)
def report(img):
    r_ = layer_retention(sc, img, reg)
    return dict(psnr_all=round(psnr(img, ideal), 2), psnr_skin=round(psnr(img, ideal, reg), 2),
                psnr_edges=round(psnr(img, ideal, edge_band), 2), psnr_changed_eye=round(psnr(img, ideal, eye_zone), 2),
                look_error_srgb255=round(lowfreq_err(img), 2), texture=round(r_['texture'], 3), blotch=round(r_['blotch'], 3))
R['B_transfer'] = dict(jitter_rms_px_lowres=round(jit, 2), jitter_rms_px_fullres=round(jit * s, 2), downscale=s,
                       original_untouched=report(O), upscaled_generative=report(up), naive_lowfreq_delta=report(naive),
                       ours_no_fallback=report(ours_B_nf), ours=report(ours_B), ideal_target=dict(texture=round(layer_retention(sc, ideal, reg)['texture'], 3),
                       blotch=round(layer_retention(sc, ideal, reg)['blotch'], 3)), seconds_4MP_cpu=round(t_tr, 2))
# 迁移之后再接我们自己的修补 + 匀肤
bm3, lab3, props3 = rc.detect_blemishes(ours_B, skin, iod)
combo = rc.heal(ours_B, skin, np.isin(lab3, [p['label'] for p in props3 if p['kind'] == 'blemish']), iod)
combo = rc.even_skin(combo, skin, iod, 0.6, 0.5, protect_structure=False)
R['B_transfer_then_heal_even'] = report(combo)
# 恒等性：生成结果 = 原片缩小时，输出应与原片几乎逐像素一致
ident, _ = rc.transfer_look(O, O_low, fallback=True)
R['B_identity_psnr'] = round(psnr(ident, O), 2)
# 抖动鲁棒性
rob = {}
for j in (0.0, 0.6, 1.2, 2.0, 3.0):
    Ej, jj = fake_generative(ideal_low, jitter=max(j, 1e-6), change_content=False)
    oj, _ = rc.transfer_look(O, Ej)
    rob[f'{j * s:.1f}px'] = dict(psnr_all=round(psnr(oj, ideal), 2), psnr_edges=round(psnr(oj, ideal, edge_band), 2),
                                 upscaled_psnr_edges=round(psnr(cv2.resize(Ej, (N, N), interpolation=cv2.INTER_CUBIC), ideal, edge_band), 2))
R['B_jitter_robustness_fullres_px'] = rob
print('B done'); sys.stdout.flush()

# ---------------------------------------------------------------- 实验 C：球谐拟合 + 增益图重打光
Ylow = rc.masked_gauss(rc.luminance(O), skin, rc.skin_scales(iod)[1] * 0.25)
c_src = rc.fit_sh_lighting(Ylow, sc['normals'], skin)
S_fit = rc.sh9(sc['normals']) @ c_src
S_true = sc['S_true'] * float(rc.REC709 @ BASE)
rel = (S_fit / S_true)[reg]
c_dst = rc.soften_lighting(c_src, fill=0.5, front=0.15)
t = time.time(); G = rc.relight_gain(sc['normals'], c_src, c_dst, skin, smooth_sigma=rc.skin_scales(iod)[1] * 0.3); t_rl = time.time() - t
relit = np.clip(O * G[..., None], 0, 1)
left = reg & (u < -0.2) & (np.abs(v) < 0.3); right = reg & (u > 0.2) & (np.abs(v) < 0.3)
ratio = lambda img: float(rc.luminance(img)[left].mean() / rc.luminance(img)[right].mean())
ret_relit = layer_retention(sc, relit, reg, logS=np.log(np.maximum(S_true * G / float(rc.REC709 @ BASE), 1e-4)))
R['C_relight'] = dict(sh_fit_rel_error_rms_pct=float(100 * np.sqrt(((rel - 1) ** 2).mean())), sh_fit_rel_error_p95_pct=float(100 * np.percentile(np.abs(rel - 1), 95)),
                      lighting_ratio_before=round(ratio(O), 2), lighting_ratio_after=round(ratio(relit), 2),
                      gain_min=float(G[reg].min()), gain_max=float(G[reg].max()), texture_after=round(ret_relit['texture'], 3),
                      blotch_after=round(ret_relit['blotch'], 3), seconds=round(t_rl, 2))

# ---------------------------------------------------------------- 全流程：修补 → 匀肤 → 塑光
t = time.time()
bm, lab, props = rc.detect_blemishes(O, skin, iod)
x = rc.heal(O, skin, np.isin(lab, [p['label'] for p in props if p['kind'] == 'blemish']), iod)
x = rc.even_skin(x, skin, iod, 0.6, 0.5)
x = np.clip(x * G[..., None], 0, 1)
t_all = time.time() - t
rr = layer_retention(sc, x, reg, logS=np.log(np.maximum(S_true * G / float(rc.REC709 @ BASE), 1e-4)))
R['full_pipeline'] = dict(texture=round(rr['texture'], 3), blotch=round(rr['blotch'], 3), red_blotch=round(rr['red_blotch'], 3),
                          seconds_4MP_cpu_2core=round(t_all, 2))
json.dump(R, open('results.json', 'w'), indent=1, ensure_ascii=False)
print(json.dumps(R, indent=1, ensure_ascii=False))
