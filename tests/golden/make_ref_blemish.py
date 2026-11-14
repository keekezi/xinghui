"""祛瑕对照测试的参考数据：在 reference/validate.py 的合成场景上跑 Python 参考实现的 detect_blemishes + heal。
用法：cd tests/golden && python3 make_ref_blemish.py   （约半分钟），再 node tests/golden/run-blemish.cjs

随机性：参考实现的 heal 用 numpy 的 default_rng 挑纹理来源，TypeScript 端无法复现 PCG64。
这里在生成场景之后，把 numpy 的 default_rng 换成与 blemish.ts 完全相同的 mulberry32，
于是两边挑到的纹理来源相同，修补结果可以逐像素对照（PSNR ≥ 45 dB 的断言因此成立）。
场景本身仍由原版 default_rng(seed=1) 生成，与 make_ref.py 相同。

输出（均为小端，*.bin 不进版本库）：
  blemish_O.bin      N*N*3 float32  线性 RGB 输入
  blemish_skin.bin   N*N   float32  皮肤掩膜
  blemish_ref.bin    N*N*3 float32  参考修补结果
  blemish_clean.bin  N*N*3 float32  真值：同一场景去掉瑕疵（痣保留），用于 photo 模式的残差断言
  blemish_reg.bin    N*N   uint8    远离五官与斑点的皮肤内部（取「自然皮肤」统计量用）
  blemish_meta.bin   float64：[N, iod, 斑点数, 真值点数, 每个斑点 (cx, cy, area, kind, darkness, redness), 每个真值点 (cx, cy, sigma, kind)]
                     kind：0=blemish 1=mole 2=uncertain
"""
import sys, numpy as np
sys.path.insert(0, '../../reference')
src = open('../../reference/validate.py').read().split("R = {}")[0]   # 只取场景生成与工具函数
exec(src)
import retouch_core as rc

N = 1024
sc = make_scene(N, seed=1)
O = compose(sc)
skin, iod = sc['skin'], float(sc['iod'])


class Mulberry32:
    """与 packages/engine/src/blemish.ts 的 mulberry32 逐位相同。"""
    def __init__(self, seed=0):
        self.a = int(seed or 0) & 0xffffffff

    def random(self):
        M = 0xffffffff
        self.a = (self.a + 0x6D2B79F5) & M
        a = self.a
        t = ((a ^ (a >> 15)) * (1 | a)) & M
        t = ((t + (((t ^ (t >> 7)) * (61 | t)) & M)) & M) ^ t
        return ((t ^ (t >> 14)) & M) / 4294967296

    def uniform(self, low=0.0, high=1.0):
        return low + (high - low) * self.random()


np.random.default_rng = lambda seed=None: Mulberry32(seed)   # 场景已生成，之后只有 heal 用到随机数

bm, lab, props = rc.detect_blemishes(O, skin, iod)
mask_heal = np.isin(lab, [p['label'] for p in props if p['kind'] == 'blemish'])
healed = rc.heal(O, skin, mask_heal, iod)

KIND = {'blemish': 0, 'mole': 1, 'uncertain': 2}
meta = [N, iod, len(props), len(sc['pts'])]
for p in props:
    meta += [p['cx'], p['cy'], p['area'], KIND[p['kind']], p['darkness'], p['redness']]
for cy, cx, sg, k in sc['pts']:
    meta += [cx, cy, sg, KIND[k]]
O.astype('<f4').tofile('blemish_O.bin')
skin.astype('<f4').tofile('blemish_skin.bin')
healed.astype('<f4').tofile('blemish_ref.bin')
compose(sc, blem=0.0).astype('<f4').tofile('blemish_clean.bin')
eval_region(sc).astype('u1').tofile('blemish_reg.bin')
np.array(meta, '<f8').tofile('blemish_meta.bin')
print('blemish ref ready', N, iod, {k: sum(p['kind'] == k for p in props) for k in KIND})
