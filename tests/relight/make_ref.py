"""生成补光对照测试的合成场景与 Python 参考输出。
场景：已知 2 阶球谐光照（log 域）的近似椭球脸——法线场用与引擎相同的 face_normals 生成，
log 亮度 = 球谐着色 + 小幅反照率纹理 + 几块高光（离群点，检验稳健拟合）。
输出：*.bin（float32 小端）与 meta.json，供 run-relight.cjs 读取。"""
import json, os, sys
import numpy as np
here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, '../../reference'))
import relight as rl

W, H = 200, 260
geom = dict(eyes=[(75.0, 100.0), (125.0, 103.0)], iod=50.1, face=(42.0, 26.0, 116.0, 155.0))
C_TRUE = np.array([-1.2, 0.35, 0.15, -0.2, 0.03, 0.05, -0.04, 0.02, 0.03])

rng = np.random.default_rng(7)
N = rl.face_normals(W, H, geom)
L = rl.sh9(N) @ C_TRUE
# 反照率纹理（log 域，小幅、细尺度）
tex = rl.gauss(rng.standard_normal((H, W)), 1.2)
L = L + 0.03 * tex / tex.std()
# 掩膜：脸椭圆 + 脖子，挖掉双眼，软边
X, Y = np.meshgrid(np.arange(W) + 0.5, np.arange(H) + 0.5)
cx, cy = 100.0, 101.5 + 0.25 * 50
ell = ((X - cx) / 52) ** 2 + ((Y - cy) / 78) ** 2
neck = (np.abs(X - cx) < 32) & (Y > cy) & (Y < 240)
m = ((ell < 1) | neck).astype(np.float64)
for (ex, ey) in geom['eyes']:
    m[((X - ex) / 12) ** 2 + ((Y - ey) / 6) ** 2 < 1] = 0
m = np.clip(rl.gauss(m, 1.0) * 1.2 - 0.1, 0, 1)
# 离群：额头油光与下巴阴影各一块
spec = ((X - 95) ** 2 + (Y - 60) ** 2) < 64
L[spec] += 0.6
shadow = ((X - 120) ** 2 + (Y - 190) ** 2) < 49
L[shadow] -= 0.5

res = rl.relight_log_gain(L, m, geom)
fit_err = float(np.max(np.abs(res['c_src'] - C_TRUE)))
sel = m > 0.5
shade_err = float(np.sqrt(np.mean(((rl.sh9(N) @ (res['c_src'] - C_TRUE))[sel]) ** 2)))
print('Python 参考：系数最大误差 %.4f  着色 RMS 误差 %.4f  残差 %.4f  格数 %d  阴影侧提亮 %.3f EV  ok=%s'
      % (fit_err, shade_err, res['resid'], res['cells'], res['lift_ev'], res['ok']))
for name, arr in (('L', L), ('mask', m), ('gain', res['gain']), ('normals', N)):
    np.asarray(arr, '<f4').tofile(os.path.join(here, name + '.bin'))
json.dump(dict(W=W, H=H, geom=dict(eyes=[dict(x=e[0], y=e[1]) for e in geom['eyes']], iod=geom['iod'],
                                    face=dict(x=geom['face'][0], y=geom['face'][1], w=geom['face'][2], h=geom['face'][3])),
               c_true=C_TRUE.tolist(), c_src=res['c_src'].tolist(), c_dst=res['c_dst'].tolist(),
               resid=res['resid'], cells=res['cells'], lift_ev=res['lift_ev'], ok=bool(res['ok']),
               py_fit_err=fit_err, py_shade_err=shade_err),
          open(os.path.join(here, 'meta.json'), 'w'), indent=1)
