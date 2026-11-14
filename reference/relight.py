"""
relight.py — 「完整补光」的参考实现（NumPy），与 packages/engine/src/relight.ts 逐步对应。

没有法线模型，所以用「低频亮度的球谐拟合」的无法线近似：
  1. 由人脸框与双眼位置搭一个近似的脸部几何：椭球（脸的整体曲面）+ 三个高斯起伏
     （两个眼窝凹陷、一个鼻头凸起），由起伏的梯度把椭球法线倾斜，得到近似法线场。
     坐标系：x 向右、y 向上、z 朝向镜头（与 retouch_core.sh9 的基函数一致）。
  2. 在皮肤掩膜内对「低频对数亮度」做 2 阶球谐（9 系数）稳健拟合（迭代重加权，降低高光、
     投影、眉毛残留对拟合的干扰），得到当前光照 c_src。
     与 retouch_core.fit_sh_lighting 的区别：这里拟合的是 log 亮度，所以反照率是加性常数，
     直接并入 c[0]；增益 = exp(L_dst − L_src)，反照率同样抵消。
  3. soften_log：抬补光侧（降低左右光比）、压顶光（降低上下光比）、加一点正面光，
     保留主光方向（系数只缩小、不变号），二阶项只削一半——脸的立体感留着。
  4. 增益（log）软限幅 ±0.6 EV，用掩膜归一化高斯平滑，再乘「平滑后的掩膜」做羽化。

全部计算在缩小图（长边约 256 格）上做；引擎把结果当一张小纹理上采样后乘到亮度上。
为了和 TS 版逐值对照，高斯模糊在这里手写（半径 floor(4σ+0.5)、镜像边界，与着色器一致），
最小二乘用带小岭项的法方程（9×9），不调用 cv2。
"""
from __future__ import annotations

import math
import numpy as np

LN2 = math.log(2.0)

# 默认参数（与 relight.ts 的 RELIGHT_DEFAULTS 保持一致）
DEFAULTS = dict(
    fill=0.35,       # 左右光比降低的比例（补光侧抬起）
    top=0.55,        # 上下光比降低的比例（压顶光：眼窝、鼻下、下巴下方变浅，额头略压）
    second=0.35,     # 二阶项削弱比例（只削一部分，保留立体感）
    front=0.06,      # 正面光（log 单位，乘在 n.z 上）
    key=0.35,        # 增益为负（主光侧）时只保留这个比例：暗侧抬起，亮侧只轻压
    key_top=0.7,     # 上下分量（顶光）的负增益保留比例：额头、鼻梁这些顶光直射面要实打实压一些（油光感）
    limit_ev=0.6,    # 增益软限幅（EV）
    smooth_iod=0.14, # 增益平滑的高斯 σ（瞳距的倍数）
    fit_blur_iod=0.05,  # 拟合前对 log 亮度的掩膜平滑 σ（瞳距倍数），去掉毛孔级纹理
    occl=0.4,        # 局部遮挡阴影（眼窝、鼻下、法令纹、下巴下）补回的比例：比球谐模型暗出来的部分抬 40%
    occ_iod=0.08,    # 局部遮挡阴影的尺度（瞳距倍数）：拟合残差在这个尺度上平滑后取负部分
    occ_margin=0.05, # 残差比模型暗不到这么多（log）的不算阴影（反照率起伏、纹理）
    occ_cap=0.3,     # 局部补光上限（log，软上限）
    max_resid=0.3,   # 拟合残差（稳健标准差，log 单位）超过它就判失败，回退到简化补光
    min_cells=200,   # 掩膜内至少多少格才拟合
)

# 脸部起伏（单位：瞳距；坐标原点是两眼中点，x 沿两眼连线向画面右，y 沿脸向下）
# (中心 x, 中心 y, 高度, σ)；高度为负是凹陷
FEATURES = (
    (-0.5, -0.08, -0.10, 0.22),   # 眼窝（画面左）
    (0.5, -0.08, -0.10, 0.22),    # 眼窝（画面右）
    (0.0, 0.58, 0.10, 0.20),      # 鼻头
)


def sh9(n: np.ndarray) -> np.ndarray:
    """二阶球谐基（9 项），与 retouch_core.sh9 相同。"""
    x, y, z = n[..., 0], n[..., 1], n[..., 2]
    return np.stack([
        np.ones_like(x), y, z, x,
        x * y, y * z, 3 * z * z - 1, x * z, x * x - y * y,
    ], -1).astype(np.float64)


def gauss1d_kernel(sigma: float) -> np.ndarray:
    r = int(math.floor(4.0 * sigma + 0.5))
    i = np.arange(-r, r + 1, dtype=np.float64)
    k = np.exp(-0.5 * i * i / (sigma * sigma))
    return k / k.sum()


def gauss(img: np.ndarray, sigma: float) -> np.ndarray:
    """可分离高斯，镜像边界（-v-1），与着色器 BLUR 相同。"""
    if sigma <= 0:
        return img.astype(np.float64).copy()
    k = gauss1d_kernel(sigma)
    r = (len(k) - 1) // 2
    H, W = img.shape
    out = img.astype(np.float64)
    # 横向
    xs = np.arange(-r, W + r)
    xs = np.where(xs < 0, -xs - 1, xs)
    xs = np.where(xs >= W, 2 * W - xs - 1, xs)
    xs = np.clip(xs, 0, W - 1)          # 半径大于图宽时再夹一次（与 TS 一致）
    p = out[:, xs]
    out = sum(k[j] * p[:, j:j + W] for j in range(len(k)))
    ys = np.arange(-r, H + r)
    ys = np.where(ys < 0, -ys - 1, ys)
    ys = np.where(ys >= H, 2 * H - ys - 1, ys)
    ys = np.clip(ys, 0, H - 1)
    p = out[ys, :]
    out = sum(k[j] * p[j:j + H, :] for j in range(len(k)))
    return out


def masked_gauss(img: np.ndarray, mask: np.ndarray, sigma: float):
    num = gauss(img * mask, sigma)
    den = gauss(mask, sigma)
    return num / np.maximum(den, 1e-4), den


def robust_std(x: np.ndarray) -> float:
    med = np.median(x)
    return float(1.4826 * np.median(np.abs(x - med)) + 1e-8)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def face_normals(w: int, h: int, geom: dict) -> np.ndarray:
    """近似法线场 (h, w, 3)。geom 为缩小图坐标：eyes=[(x,y),(x,y)]、iod、face=(x,y,w,h)。

    近似方式：
      - 两眼连线定出脸的横轴（允许歪头），两眼中点下方 0.25 瞳距为椭球中心；
      - 椭球横半轴 0.55×脸框宽、纵半轴 0.55×脸框高、深度半轴 = 横半轴；
        椭圆外的点按半径 0.97 夹回边缘（脖子、耳侧得到朝下/朝外的边缘法线）；
      - 眼窝、鼻头各一个高斯起伏，按 z = z_椭球 + h(x,y) 的梯度倾斜法线。
    """
    (ax_, ay_), (bx_, by_) = sorted(geom['eyes'], key=lambda p: p[0])
    iod = float(geom['iod'])
    fx, fy, fw, fh = geom['face']
    mx, my = 0.5 * (ax_ + bx_), 0.5 * (ay_ + by_)
    th = math.atan2(by_ - ay_, bx_ - ax_)
    ct, st = math.cos(th), math.sin(th)
    a = 0.55 * fw
    b = 0.55 * fh
    cy0 = 0.25 * iod
    X, Y = np.meshgrid(np.arange(w, dtype=np.float64) + 0.5, np.arange(h, dtype=np.float64) + 0.5)
    dx, dy = X - mx, Y - my
    px = ct * dx + st * dy          # 沿两眼连线
    py = -st * dx + ct * dy         # 沿脸向下
    u = px / a
    v = (py - cy0) / b
    r = np.sqrt(u * u + v * v)
    RMAX = 0.97
    s = np.where(r > RMAX, RMAX / np.maximum(r, 1e-9), 1.0)
    u, v = u * s, v * s
    wz = np.sqrt(np.maximum(1.0 - u * u - v * v, 0.0))
    # 椭球法线 ∝ (x/a², y/b², z/c²)，c = a：乘 a 后为 (u, v·a/b, wz)
    nx, ny, nz = u, v * (a / b), wz
    # 斜率形式：法线 ∝ (−∂z/∂px, −∂z/∂py, 1)；椭球部分 −∂z/∂p = n_xy / n_z
    nzs = np.maximum(nz, 0.15)
    gx, gy = nx / nzs, ny / nzs
    for (cx, cy, amp, sg) in FEATURES:
        qx, qy = (px - cx * iod) / (sg * iod), (py - cy * iod) / (sg * iod)
        hh = amp * np.exp(-0.5 * (qx * qx + qy * qy))      # 高度（单位：瞳距）
        # ∂h/∂px = −hh·qx/(sg·iod) × iod（高度以瞳距计、坐标以像素计，比值无量纲）
        gx = gx + hh * qx / sg
        gy = gy + hh * qy / sg
    # (gx, gy, 1) 归一化；py 向下，转回 y 向上；再转回画面坐标（歪头）
    nrm = np.sqrt(gx * gx + gy * gy + 1.0)
    lx, ly_down, lz = gx / nrm, gy / nrm, 1.0 / nrm
    ix = ct * lx - st * ly_down     # 画面坐标里的 x（向右）
    iy_down = st * lx + ct * ly_down
    return np.stack([ix, -iy_down, lz], -1)


def face_radius(w: int, h: int, geom: dict) -> np.ndarray:
    """每格在近似脸椭圆里的归一化半径（不夹取），与 face_normals 同一套几何。"""
    (ax_, ay_), (bx_, by_) = sorted(geom['eyes'], key=lambda p: p[0])
    iod = float(geom['iod'])
    _, _, fw, fh = geom['face']
    mx, my = 0.5 * (ax_ + bx_), 0.5 * (ay_ + by_)
    th = math.atan2(by_ - ay_, bx_ - ax_)
    ct, st = math.cos(th), math.sin(th)
    X, Y = np.meshgrid(np.arange(w, dtype=np.float64) + 0.5, np.arange(h, dtype=np.float64) + 0.5)
    dx, dy = X - mx, Y - my
    px = ct * dx + st * dy
    py = -st * dx + ct * dy
    return np.sqrt((px / (0.55 * fw)) ** 2 + ((py - 0.25 * iod) / (0.55 * fh)) ** 2)


def solve_sym(A: np.ndarray, b: np.ndarray) -> np.ndarray:
    """高斯消元（部分主元），与 TS 版相同的做法。"""
    n = len(b)
    M = np.concatenate([A.astype(np.float64), b.astype(np.float64)[:, None]], 1)
    for i in range(n):
        p = i + int(np.argmax(np.abs(M[i:, i])))
        if p != i:
            M[[i, p]] = M[[p, i]]
        M[i] = M[i] / M[i, i]
        for j in range(n):
            if j != i:
                M[j] = M[j] - M[j, i] * M[i]
    return M[:, n]


def fit_sh_log(L: np.ndarray, normals: np.ndarray, mask: np.ndarray, iters: int = 4):
    """log 亮度的 9 系数稳健拟合。返回 (c, 残差稳健标准差, 参与拟合的格数)。"""
    sel = mask.reshape(-1) > 0.5
    B = sh9(normals.reshape(-1, 3))[sel]
    y = L.reshape(-1)[sel].astype(np.float64)
    mw = mask.reshape(-1)[sel].astype(np.float64)
    n = len(y)
    if n < 9:
        return np.zeros(9), float('inf'), n
    w = mw.copy()
    c = np.zeros(9)
    for _ in range(iters):
        A = (B * w[:, None]).T @ B
        lam = 1e-4 * w.sum()   # 岭项不加在 c[0] 上（c[0] 是反照率+平均亮度，不应被拉向 0）
        A = A + lam * np.diag([0.0] + [1.0] * 8)
        rhs = (B * w[:, None]).T @ y
        c = solve_sym(A, rhs)
        res = y - B @ c
        s = robust_std(res)
        w = mw / (1.0 + (res / (2.5 * s)) ** 2)
    res = y - B @ c
    return c, robust_std(res), n


def soften_log(c: np.ndarray, fill: float, top: float, second: float, front: float) -> np.ndarray:
    """目标光（log 域）。只缩小系数、不变号：主光方向保留；二阶项只削 second，立体感保留。
    c[1] 是上下（y）分量：>0 为顶光，压掉 top；c[3] 是左右（x）分量，压掉 fill。
    c[2]（z）与 c[6]（3z²−1）是前后对称的「中间亮、边缘暗」的体积感，在可见半球上又互相共线，
    单独缩放其中一个会凭空造出前后明暗，所以都不动（正面光只加一点 front）。
    「暗侧抬起、亮侧不压」不靠改 c[0]（会把整张脸一起提亮），而在增益上做非对称处理（见 key）。"""
    c2 = c.astype(np.float64).copy()
    c2[1] *= (1.0 - top)
    c2[3] *= (1.0 - fill)
    for k in (4, 5, 7, 8):
        c2[k] *= (1.0 - second)
    c2[2] += front
    return c2


def relight_log_gain(L: np.ndarray, mask: np.ndarray, geom: dict, params: dict | None = None):
    """完整补光的增益图（log，已羽化）。L、mask 为缩小图（h, w）。
    返回 dict(ok, gain, c_src, c_dst, resid, cells, lift_ev, normals)。"""
    p = dict(DEFAULTS)
    if params:
        p.update(params)
    h, w = L.shape
    iod = float(geom['iod'])
    mask = mask.astype(np.float64)
    normals = face_normals(w, h, geom)
    Lb, _ = masked_gauss(L.astype(np.float64), mask, p['fit_blur_iod'] * iod)
    c_src, resid, cells = fit_sh_log(Lb, normals, mask)
    ok = cells >= p['min_cells'] and resid <= p['max_resid'] and bool(np.all(np.isfinite(c_src)))
    c_dst = soften_log(c_src, p['fill'], p['top'], p['second'], p['front'])
    B = sh9(normals)
    dc = c_dst - c_src
    d_top = B[..., 1] * dc[1]                # 上下（顶光）分量单独处理
    d_rest = B @ dc - d_top
    d = np.where(d_top < 0, p['key_top'] * d_top, d_top) + np.where(d_rest < 0, p['key'] * d_rest, d_rest)
    lim = p['limit_ev'] * LN2
    d = lim * np.tanh(d / lim)
    g, den = masked_gauss(d, mask, p['smooth_iod'] * iod)
    # 局部遮挡阴影：2 阶球谐（加椭球近似）只描述整体光照，眼窝、鼻下、下巴下这类遮挡阴影它解释不了，
    # 表现为「比模型更暗」的负残差。在 occ_iod 尺度上取负残差的一部分补回（软上限），单独平滑后叠加。
    Lo, _ = masked_gauss(L.astype(np.float64), mask, p['occ_iod'] * iod)
    occ = np.maximum(-(Lo - B @ c_src) - p['occ_margin'], 0.0)
    cap = p['occ_cap']
    occ = cap * np.tanh(p['occl'] * occ / cap)
    go, _ = masked_gauss(occ, mask, p['occ_iod'] * iod)
    # 羽化：外边界收紧、五官小洞放宽。
    #  - 紧权重 smoothstep(0.4, 0.75, den)：直边界上 den≈0.5 → 权重≈0.18，边界外半个 σ 归零，不在背景上留光晕；
    #  - 眼、眉、鼻孔、人中这些被掩膜挖掉（或掩膜偏低）的地方在脸的内部：用近似几何的内椭圆（r < 0.85）
    #    放宽到 smoothstep(0.08, 0.5, den)，让它们跟着周围皮肤一起亮，不留「暗洞」。
    inner = 1.0 - smoothstep(0.7, 0.85, face_radius(w, h, geom))
    loose = smoothstep(0.08, 0.5, den)
    feather = loose * np.maximum(inner, smoothstep(0.4, 0.75, den))
    gain = lim * np.tanh((g + go) / lim) * feather
    inside = mask > 0.5
    pos = gain[inside]
    pos = pos[pos > 0.01]
    lift_ev = float(pos.mean() / LN2) if len(pos) else 0.0
    return dict(ok=ok, gain=gain, c_src=c_src, c_dst=c_dst, resid=resid, cells=cells,
                lift_ev=lift_ev, normals=normals)
