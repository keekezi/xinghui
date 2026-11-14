"""
retouch_core.py — 修图引擎核心算法的参考原型（NumPy / OpenCV）

所有函数都遵守同一条原则：输出像素 = 原片像素 × 平滑增益（或局部仿射），
纹理（毛孔、发丝）永远来自原片，不被模糊、不被重新生成。

约定：
  - 图像为 float32、线性光 RGB、取值 [0, 1]，形状 (H, W, 3)
  - mask 为 float32、取值 [0, 1]，形状 (H, W)
  - iod = 瞳距（像素）。所有空间尺度按瞳距归一化，特写和全身照自动适配
"""
from __future__ import annotations

import cv2
import numpy as np
from scipy import ndimage as ndi

EPS = 1e-6
REC709 = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


# --------------------------------------------------------------------------
# 基础工具
# --------------------------------------------------------------------------
def luminance(rgb: np.ndarray) -> np.ndarray:
    return rgb @ REC709


def srgb_encode(lin: np.ndarray) -> np.ndarray:
    lin = np.clip(lin, 0.0, None)
    return np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(lin, 1 / 2.4) - 0.055).astype(np.float32)


def srgb_decode(s: np.ndarray) -> np.ndarray:
    s = np.clip(s, 0.0, None)
    return np.where(s <= 0.04045, s / 12.92, np.power((s + 0.055) / 1.055, 2.4)).astype(np.float32)


def gauss(img: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0:
        return img.copy()
    return cv2.GaussianBlur(img, (0, 0), sigmaX=float(sigma), sigmaY=float(sigma), borderType=cv2.BORDER_REFLECT)


def masked_gauss(img: np.ndarray, mask: np.ndarray, sigma: float) -> np.ndarray:
    """归一化卷积：只用 mask 内的像素做高斯平均，避免眉眼、头发的暗色渗进皮肤低频层。
    sigma 较大时在缩小图上计算再放大：低频层不需要全分辨率，这是整套引擎提速的关键。"""
    m = mask.astype(np.float32)
    num_src = img * (m[..., None] if img.ndim == 3 else m)
    f = int(sigma // 4)
    if f >= 2:
        H, W = m.shape
        small = (max(1, W // f), max(1, H // f))
        num = gauss(cv2.resize(num_src, small, interpolation=cv2.INTER_AREA), sigma / f)
        den = gauss(cv2.resize(m, small, interpolation=cv2.INTER_AREA), sigma / f)
        num = cv2.resize(num, (W, H), interpolation=cv2.INTER_CUBIC)
        den = cv2.resize(den, (W, H), interpolation=cv2.INTER_CUBIC)
    else:
        num, den = gauss(num_src, sigma), gauss(m, sigma)
    den = np.maximum(den, 1e-4)
    return num / (den[..., None] if img.ndim == 3 else den)


def robust_std(x: np.ndarray) -> float:
    med = np.median(x)
    return float(1.4826 * np.median(np.abs(x - med)) + 1e-8)


def box(img: np.ndarray, r: int) -> np.ndarray:
    k = (2 * r + 1, 2 * r + 1)
    if img.ndim == 2 or img.shape[2] <= 4:
        return cv2.blur(img, k, borderType=cv2.BORDER_REFLECT)
    return np.stack([cv2.blur(img[..., c], k, borderType=cv2.BORDER_REFLECT) for c in range(img.shape[2])], -1)


# --------------------------------------------------------------------------
# 1. 三频段匀肤（「匀肤不磨皮」）
# --------------------------------------------------------------------------
def skin_scales(iod: float) -> tuple[float, float]:
    """返回 (纹理/色块分界 σ_hi, 色块/光影分界 σ_lo)，单位像素。
    成人瞳距约 63 mm：σ_hi≈0.5 mm（毛孔以下算纹理），σ_lo≈9 mm（以上算光影和骨相）。"""
    return 0.008 * iod, 0.14 * iod


def band_split(x: np.ndarray, mask: np.ndarray, s_hi: float, s_lo: float):
    base = masked_gauss(x, mask, s_hi)  # 低频 + 中频
    low = masked_gauss(x, mask, s_lo)   # 低频：光影、骨相
    return low, base - low, x - base    # low, mid（色块/暗沉）, high（毛孔纹理）


def even_skin(
    rgb: np.ndarray,
    skin: np.ndarray,
    iod: float,
    k_luma: float = 0.6,
    k_chroma: float = 0.5,
    protect_structure: bool = True,
    region_weight: np.ndarray | None = None,
) -> np.ndarray:
    """只压中频（色块、暗沉、泛红），高频纹理和低频光影原样保留。
    k_luma / k_chroma：中频衰减比例，0=不动，1=完全压平（不建议超过 0.75）。
    protect_structure：幅度大的中频（法令纹、酒窝等结构）少压，幅度小的色块多压。
    region_weight：可选的分区权重（眼下、法令纹处调低），形状 (H, W)。"""
    s_hi, s_lo = skin_scales(iod)
    w = skin if region_weight is None else skin * region_weight
    inner = skin > 0.5

    Y = luminance(rgb)
    logY = np.log(Y + EPS)
    low, mid, high = band_split(logY, skin, s_hi, s_lo)
    if protect_structure:
        tau = 3.0 * robust_std(mid[inner])
        keep = 1.0 - k_luma * np.exp(-((mid / tau) ** 2))
    else:
        keep = np.full_like(mid, 1.0 - k_luma)
    mid2 = mid * (1.0 - w * (1.0 - keep))
    gain = np.exp(mid2 - mid)  # 只有中频被改；low 与 high 抵消

    # 色度同理：在 log 色度上压中频（泛红、发黄的色块），不动高频
    cr = np.log((rgb[..., 0] + EPS) / (rgb[..., 1] + EPS))
    cb = np.log((rgb[..., 2] + EPS) / (rgb[..., 1] + EPS))
    out_c = []
    for c in (cr, cb):
        _, c_mid, _ = band_split(c, skin, s_hi, s_lo)
        out_c.append(c - w * k_chroma * c_mid)
    cr2, cb2 = out_c

    Y2 = Y * gain
    g = Y2 / (REC709[0] * np.exp(cr2) + REC709[1] + REC709[2] * np.exp(cb2))
    out = np.stack([g * np.exp(cr2), g, g * np.exp(cb2)], -1)
    return np.clip(out, 0, None).astype(np.float32)


# --------------------------------------------------------------------------
# 2. 瑕疵检测与纹理保留式修补
# --------------------------------------------------------------------------
def classify_spot(darkness: float, redness: float) -> str:
    """三分类。痣：很深且不红（身份特征，默认保留）。瑕疵：发红（痘、红印，默认修掉）。
    其余归为「拿不准」，默认不动——宁可漏修，不可误修。"""
    if darkness > 0.30 and redness < 0.35 * darkness:
        return "mole"
    if redness >= 0.04:
        return "blemish"
    return "uncertain"


def detect_blemishes(rgb: np.ndarray, skin: np.ndarray, iod: float, z_thr: float = 4.0):
    """多尺度 DoG + 稳健 z 分数。返回 (二值掩膜, 连通域标签, 每个连通域的属性列表)。
    属性含 darkness / redness，用于区分「痘/红印」（偏红）与「痣」（深、不红）。"""
    inner = skin > 0.5
    logY = np.log(luminance(rgb) + EPS)
    red = np.log((rgb[..., 0] + EPS) / (rgb[..., 1] + EPS))
    score = np.zeros_like(logY)
    dark = np.zeros_like(logY)
    redn = np.zeros_like(logY)
    for s in (0.010, 0.016, 0.026):
        sg = s * iod
        dY = masked_gauss(logY, skin, sg) - masked_gauss(logY, skin, 2.5 * sg)
        dR = masked_gauss(red, skin, sg) - masked_gauss(red, skin, 2.5 * sg)
        zY = -dY / robust_std(dY[inner])
        zR = dR / robust_std(dR[inner])
        sc = np.maximum(zY, 0) + 0.5 * np.maximum(zR, 0)
        upd = sc > score
        score = np.where(upd, sc, score)
        dark = np.where(upd, -dY, dark)
        redn = np.where(upd, dR, redn)
    safe = ndi.binary_erosion(inner, iterations=max(2, int(0.02 * iod)))  # 掩膜边缘不可靠，不在那里找瑕疵
    cand = (score > z_thr) & safe
    cand = ndi.binary_opening(cand, iterations=1)
    lab, n = ndi.label(cand)
    props = []
    if n:
        idx = np.arange(1, n + 1)
        area = ndi.sum(np.ones_like(score), lab, idx)
        cy_cx = ndi.center_of_mass(np.ones_like(score), lab, idx)
        d_mean = ndi.maximum(dark, lab, idx)
        r_mean = ndi.maximum(redn, lab, idx)
        max_area = np.pi * (0.05 * iod) ** 2  # 超过约 3 mm 半径的不当作瑕疵
        too_big = idx[area > max_area]
        if len(too_big):
            lab[np.isin(lab, too_big)] = 0
        for i, a, c, d, r in zip(idx, area, cy_cx, d_mean, r_mean):
            if a > max_area:
                continue
            props.append({"label": int(i), "area": float(a), "cy": float(c[0]), "cx": float(c[1]),
                          "darkness": float(d), "redness": float(r),
                          "kind": classify_spot(float(d), float(r))})
    return lab > 0, lab, props


def heal(rgb: np.ndarray, skin: np.ndarray, blem: np.ndarray, iod: float, seed: int = 0) -> np.ndarray:
    """修补：底层用周围干净皮肤做归一化卷积插值，纹理层从邻近干净皮肤平移拷贝，再羽化合成。
    不模糊、不涂抹，补上去的仍是这张脸自己的毛孔。"""
    s_hi, _ = skin_scales(iod)
    lab0, n0 = ndi.label(blem)
    if n0 == 0:
        return rgb.copy()
    r0 = np.sqrt(ndi.sum(np.ones(blem.shape, np.float32), lab0, np.arange(1, n0 + 1)) / np.pi)
    dist, (iy, ix) = ndi.distance_transform_edt(~blem, return_indices=True)
    near_r = np.concatenate([[0.0], r0])[lab0[iy, ix]]            # 每个像素最近的那个瑕疵的半径
    B = dist <= (max(2.0, 0.012 * iod) + 0.9 * near_r)            # 外扩量随瑕疵大小变化
    clean = skin * (1.0 - B.astype(np.float32))
    lab, n = ndi.label(B)

    log = np.log(rgb + EPS)
    radius = np.sqrt(ndi.sum(np.ones(B.shape, np.float32), lab, np.arange(1, n + 1)) / np.pi)
    s_fill = float(np.clip(1.2 * radius.max(), 2.0, 0.08 * iod))
    base_fill = masked_gauss(log, clean, s_fill)        # 底层：来自周围干净皮肤
    high_clean = log - masked_gauss(log, clean, s_hi)   # 纹理层（在干净处有效）

    rng = np.random.default_rng(seed)
    H, W = B.shape
    tex = np.zeros_like(log)
    slices = ndi.find_objects(lab)
    for i, sl in enumerate(slices, start=1):
        if sl is None:
            continue
        r = max(3.0, radius[i - 1])
        y0, y1, x0, x1 = sl[0].start, sl[0].stop, sl[1].start, sl[1].stop
        comp = lab[sl] == i
        placed = False
        for _ in range(24):  # 在 2.5~5 倍半径的环上找一块完全干净的源
            ang = rng.uniform(0, 2 * np.pi)
            d = rng.uniform(2.5, 5.0) * r
            dy, dx = int(round(d * np.sin(ang))), int(round(d * np.cos(ang)))
            sy0, sy1, sx0, sx1 = y0 + dy, y1 + dy, x0 + dx, x1 + dx
            if sy0 < 0 or sx0 < 0 or sy1 > H or sx1 > W:
                continue
            if clean[sy0:sy1, sx0:sx1][comp].min() > 0.99:
                tex[sl][comp] = high_clean[sy0:sy1, sx0:sx1][comp]
                placed = True
                break
        if not placed:  # 找不到干净源就退化为无纹理填充（很少发生）
            tex[sl][comp] = 0.0

    alpha = gauss(B.astype(np.float32), max(1.0, 0.004 * iod))[..., None]
    alpha = np.clip(alpha * 1.6, 0, 1) * skin[..., None]
    healed = np.exp(base_fill + tex) - EPS
    return np.clip(rgb * (1 - alpha) + healed * alpha, 0, None).astype(np.float32)


# --------------------------------------------------------------------------
# 3. 局部仿射色彩迁移：把生成式模型的「观感」搬到原片像素上
# --------------------------------------------------------------------------
def local_affine_fit(G: np.ndarray, S: np.ndarray, r: int, eps: float):
    """在每个 (2r+1)^2 窗口里拟合 S ≈ A·G + b（彩色引导滤波的系数）。
    返回窗口平均后的 A (H,W,3,3)、b (H,W,3)。"""
    H, W, _ = G.shape
    mG, mS = box(G, r), box(S, r)
    cov = np.empty((H, W, 3, 3), np.float32)
    for i in range(3):
        for j in range(i, 3):
            c = box(G[..., i] * G[..., j], r) - mG[..., i] * mG[..., j]
            cov[..., i, j] = c
            cov[..., j, i] = c
    cov += eps * np.eye(3, dtype=np.float32)
    inv = np.linalg.inv(cov)
    A = np.empty((H, W, 3, 3), np.float32)
    b = np.empty((H, W, 3), np.float32)
    for c in range(3):
        cGS = np.stack([box(G[..., i] * S[..., c], r) - mG[..., i] * mS[..., c] for i in range(3)], -1)
        a = np.einsum("hwij,hwj->hwi", inv, cGS)
        A[..., c, :] = a
        b[..., c] = mS[..., c] - np.sum(a * mG, -1)
    A = box(A.reshape(H, W, 9), r).reshape(H, W, 3, 3)
    b = box(b, r)
    return A, b


def base_layer(rgb_srgb: np.ndarray, r: int, eps: float = 1.5e-3) -> np.ndarray:
    """保边平滑：去掉纹理、保留边缘（自引导滤波）。"""
    return cv2.ximgproc.guidedFilter(rgb_srgb, rgb_srgb, int(r), float(eps))


def transfer_look(
    orig_lin: np.ndarray,
    edit_low_lin: np.ndarray,
    r_fit: int | None = None,
    eps_fit: float = 5e-4,
    fallback: bool = True,
    gain_limits: tuple[float, float] = (0.4, 2.5),
):
    """orig_lin：原片（全分辨率，线性 RGB）。edit_low_lin：生成式模型的低分辨率结果（线性 RGB）。
    做法：① 原片去纹理得到底层 B；② 在低分辨率上拟合 B→edit 的局部仿射；
         ③ 系数放大到全分辨率作用于 B；④ 把原片纹理（O/B 的亮度比）乘回去。
    效果：光影、色彩、匀肤程度听生成模型的；边缘位置和毛孔纹理只认原片。"""
    H, W, _ = orig_lin.shape
    h, w, _ = edit_low_lin.shape
    scale = W / w
    if r_fit is None:
        r_fit = max(4, int(round(0.04 * min(h, w))))  # 观感是平滑的：窗口取短边的 4% 左右最稳
    O = srgb_encode(orig_lin)
    E = srgb_encode(edit_low_lin)

    B_full = base_layer(O, r=max(2, int(round(2 * scale))))
    B_low = cv2.resize(B_full, (w, h), interpolation=cv2.INTER_AREA)

    D = E - B_low                                   # 生成结果相对原片底层的「变化量」
    A, b = local_affine_fit(B_low, D, r_fit, eps_fit)   # 岭回归朝 0 收缩 => 证据不足时等于不改
    conf = None
    if fallback:
        # 拟合残差大的地方 = 生成模型改了内容（改脸型、画大眼睛）。
        # 这些地方不采信小窗口系数，退回到大窗口（只保留整体色调）的系数。
        pred = np.einsum("hwcj,hwj->hwc", A, B_low) + b
        res = box(np.abs(D - pred).mean(-1), max(2, r_fit // 3))
        tau = 3.0 * np.median(res) + 1e-4
        conf = np.exp(-((res / tau) ** 2)).astype(np.float32)
        A2, b2 = local_affine_fit(B_low, D, r_fit * 4, eps_fit * 4)
        A = A * conf[..., None, None] + A2 * (1 - conf[..., None, None])
        b = b * conf[..., None] + b2 * (1 - conf[..., None])

    A_up = cv2.resize(A.reshape(h, w, 9)[..., :4], (W, H), interpolation=cv2.INTER_LINEAR)
    A_up2 = cv2.resize(A.reshape(h, w, 9)[..., 4:8], (W, H), interpolation=cv2.INTER_LINEAR)
    A_up3 = cv2.resize(A.reshape(h, w, 9)[..., 8], (W, H), interpolation=cv2.INTER_LINEAR)
    A_full = np.concatenate([A_up, A_up2, A_up3[..., None]], -1).reshape(H, W, 3, 3)
    b_full = cv2.resize(b, (W, H), interpolation=cv2.INTER_LINEAR)

    out_base = B_full + np.einsum("hwcj,hwj->hwc", A_full, B_full) + b_full
    out_base_lin = srgb_decode(np.clip(out_base, 0, 1))

    detail = (orig_lin + 4e-3) / (srgb_decode(B_full) + 4e-3)   # 原片纹理：逐通道的 原片/底层 比值
    out = out_base_lin * detail

    # 安全限幅：任何像素相对原片的亮度变化不超过给定倍数
    g = (luminance(out) + 1e-4) / (luminance(orig_lin) + 1e-4)
    g_c = np.clip(g, *gain_limits)
    out = out * (g_c / g)[..., None]
    return np.clip(out, 0, 1).astype(np.float32), conf


# --------------------------------------------------------------------------
# 4. 塑光：球谐光照拟合 + 增益图重打光（比值图像法）
# --------------------------------------------------------------------------
def sh9(n: np.ndarray) -> np.ndarray:
    """二阶球谐基（9 项），n 为单位法线 (..., 3)。"""
    x, y, z = n[..., 0], n[..., 1], n[..., 2]
    return np.stack([
        np.ones_like(x), y, z, x,
        x * y, y * z, 3 * z * z - 1, x * z, x * x - y * y,
    ], -1).astype(np.float32)


def fit_sh_lighting(Y_low: np.ndarray, normals: np.ndarray, mask: np.ndarray, iters: int = 3) -> np.ndarray:
    """由皮肤低频亮度和法线拟合 9 个球谐系数（反照率的整体比例并入系数）。
    迭代重加权，降低高光和投影对拟合的干扰。"""
    m = mask > 0.5
    Bm = sh9(normals[m])
    y = Y_low[m]
    w = np.ones_like(y)
    c = np.zeros(9, np.float32)
    for _ in range(iters):
        sw = np.sqrt(w)[:, None]
        c, *_ = np.linalg.lstsq(Bm * sw, y * sw[:, 0], rcond=None)
        res = y - Bm @ c
        s = robust_std(res)
        w = 1.0 / (1.0 + (res / (2.5 * s)) ** 2)
    return c.astype(np.float32)


def soften_lighting(c: np.ndarray, fill: float = 0.5, front: float = 0.15) -> np.ndarray:
    """目标光：保留主光方向，只降低光比（fill），并加一点正面柔光（front）。
    不翻转明暗面——翻转会和环境光对不上，一眼假。"""
    c2 = c.copy()
    c2[[1, 3]] *= (1.0 - fill)          # 侧向/纵向一阶分量：降低光比
    c2[[4, 5, 7, 8]] *= (1.0 - 0.5 * fill)
    c2[2] += front * c[0]               # 朝向镜头的一阶分量：正面柔光
    c2[0] += 0.5 * fill * (abs(c[1]) + abs(c[3])) * 0.5  # 补回被削掉的平均亮度
    return c2


def relight_gain(normals: np.ndarray, c_src: np.ndarray, c_dst: np.ndarray, mask: np.ndarray,
                 smooth_sigma: float, limits=(0.6, 1.8)) -> np.ndarray:
    """增益图 G = S_dst(N) / S_src(N)，限幅并平滑后乘到原片上；反照率在比值中抵消。"""
    Bn = sh9(normals)
    s_src = np.maximum(Bn @ c_src, 0.05)
    s_dst = np.maximum(Bn @ c_dst, 0.05)
    G = np.clip(s_dst / s_src, *limits)
    logG = masked_gauss(np.log(G), mask, smooth_sigma)
    feather = gauss(mask.astype(np.float32), smooth_sigma)
    return np.exp(logG * feather).astype(np.float32)
