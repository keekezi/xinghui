// 与本项目无关的最小页面：一个 30px 的无限 CSS 动画 + 全屏 backdrop-filter 遮罩，连续截图计时（node tests/e2e/lib/soft-gpu-repro.cjs [both|noblur|noanim]）。
// 用来证明 tests/e2e/lib/soft-gpu.cjs 里说的现象是「SwiftShader 做 GPU 合成」固有的：第一组加 --use-angle=swiftshader，第二组不加。
const { chromium } = require('playwright');
const MODE = process.argv[2] || 'both';
const html = (mode) => `<!doctype html><html><body style="margin:0;background:#222;color:#ddd;font:16px sans-serif">
<style>@keyframes spin{to{transform:rotate(360deg)}} .dot{width:30px;height:30px;margin:20px;background:conic-gradient(#f2c78c,#333);border-radius:50%;${mode !== 'noanim' ? 'animation:spin 16s linear infinite;' : ''}}
.scrim{position:fixed;inset:0;background:rgba(8,8,8,.55);${mode !== 'noblur' ? 'backdrop-filter:blur(6px);' : ''}display:grid;place-items:center}</style>
<div class="dot"></div><p>${'text '.repeat(400)}</p><div class="scrim"><div style="background:#333;padding:40px">panel</div></div></body></html>`;
(async () => {
  for (const args of [['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'], []]) {
    const b = await chromium.launch({ args });
    const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
    await p.setContent(html(MODE));
    const gpu = await p.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'); const e = g && g.getExtension('WEBGL_debug_renderer_info'); return g ? g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER) : 'no webgl'; });
    console.log(MODE, args.length ? 'swiftshader' : 'default', '|', gpu);
    const T0 = Date.now(); const out = [];
    for (let i = 0; i < 6 && Date.now() - T0 < 100000; i++) { await p.waitForTimeout(i ? 0 : 1500); const t = Date.now(); const ok = await p.screenshot({ timeout: 60000 }).then(() => true, () => false); out.push((ok ? '' : 'TIMEOUT ') + (Date.now() - t)); }
    console.log('  screenshots ms:', out.join(', '));
    await b.close();
  }
})();
