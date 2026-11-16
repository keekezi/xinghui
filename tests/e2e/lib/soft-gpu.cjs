// 浏览器测试共用：用 --use-angle=swiftshader 起 Chromium，并避开这个配置下合成器的一个固有问题。
//
// 问题（与本项目的代码无关，node tests/e2e/lib/soft-gpu-repro.cjs 用一个独立的最小页面就能复现）：
//   强制 SwiftShader 做 GPU 合成时，backdrop-filter 很贵：盖着模糊层的画面只要在动（无限循环的 CSS 动画、
//   进度条），每一帧都要重算模糊，软件渲染跟不上，GPU 进程里的帧越积越多。截图要等积压的帧做完才能读回，
//   最小页面上连续几次截图依次要 2.1、5.1、12.2、29.3、60 秒以上；去掉模糊或停掉动画都是几十毫秒。
//   真显卡、以及不加 --use-angle=swiftshader 的无头 Chromium（软件合成，不走 GPU 合成）没有这个问题。
//   本项目里的触发条件：顶栏的标志是无限循环动画，导出面板等弹层的遮罩（.scrim）带 backdrop-filter: blur(6px)，
//   提示条、抽屉也带模糊。导出面板开着时截图 5、24、106 秒，再久页面崩溃；2026-11-14 的审查基线（没有任何修复）同样如此。
//
// 做法：只在测试里注入一条样式，把 backdrop-filter 关掉（遮罩的半透明底色还在，只是不模糊）。
//   不改截图超时，不动任何动画，不改被测逻辑。截图证据里弹层背后因此是清晰的，不是模糊的。
const SWIFTSHADER_ARGS = ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'];

const NO_BACKDROP_FILTER_CSS = '*, *::before, *::after { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }';

/** 页面初始化脚本：文档一建好就把上面的样式挂进去（单文件预览、构建产物、CSP 下都适用：本项目的 CSP 允许内联样式） */
const INIT = `(() => {
  const add = () => {
    if (!document.documentElement || document.getElementById('xh-test-soft-gpu')) return;
    const s = document.createElement('style');
    s.id = 'xh-test-soft-gpu';
    s.textContent = ${JSON.stringify(NO_BACKDROP_FILTER_CSS)};
    (document.head || document.documentElement).appendChild(s);
  };
  add();
  document.addEventListener('DOMContentLoaded', add);
})();`;

/**
 * 起浏览器；之后用它建的每个上下文、每个页面都自动带上初始化脚本。
 * @param chromium playwright 的 chromium
 * @param options 传给 launch 的选项（args 里已有 SwiftShader 参数时原样使用，没有就补上）
 */
async function launchSoftGpu(chromium, options = {}) {
  const args = options.args && options.args.some((a) => /swiftshader/.test(a)) ? options.args : [...SWIFTSHADER_ARGS, ...(options.args || [])];
  const browser = await chromium.launch({ ...options, args });
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...a) => {
    const ctx = await newContext(...a);
    await ctx.addInitScript(INIT);
    return ctx;
  };
  // browser.newPage 会自己建一个上下文，不经过上面的 newContext：改成先建上下文再建页面
  browser.newPage = async (...a) => {
    const ctx = await browser.newContext(...a);
    return ctx.newPage();
  };
  return browser;
}

module.exports = { launchSoftGpu, SWIFTSHADER_ARGS, NO_BACKDROP_FILTER_CSS, INIT };
