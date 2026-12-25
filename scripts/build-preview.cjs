// 把设计稿打成一个可以直接双击打开的 HTML（脚本和样式全部内联，不联网）。
// 用法：npm run preview:single → 输出 dist-preview/星绘设计稿.html 和 dist-preview/fragment.html
//
// 分析 Worker：先把 apps/web/src/analyze.worker.ts 单独打成一段 IIFE 脚本，作为字符串常量 __XH_WORKER_SRC__ 注入主包，
//   运行时用 Blob URL 建 Worker（单文件也能用）。vite 构建不走这里，见 apps/web/src/analyzer.ts 的说明。
const { mkdirSync, writeFileSync } = require('node:fs');
const { join, delimiter } = require('node:path');
const { build } = require('esbuild');

const root = join(__dirname, '..');
const outDir = join(root, 'dist-preview');
const minify = !process.env.XH_DEBUG;
const common = {
  bundle: true, minify, target: 'es2022', write: false,
  alias: {
    '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts'),
    '@xinghui/engine': join(root, 'packages/engine/src/index.ts'),
  },
  nodePaths: (process.env.NODE_PATH || '').split(delimiter).filter(Boolean),
  logLevel: 'warning',
};

(async () => {
  // 1. Worker：单独打包成 IIFE（Worker 里没有 DOM，只用到引擎的纯 CPU 部分）
  const w = await build({ ...common, entryPoints: [join(root, 'apps/web/src/analyze.worker.ts')], format: 'iife' });
  const workerSrc = w.outputFiles[0].text;

  // 2. 主包：Worker 源码以字符串常量注入；import.meta.url 只在 vite 那一支用到，这里给个占位免得 esbuild 报警告
  const r = await build({
    ...common,
    entryPoints: [join(root, 'apps/web/src/main.tsx')],
    format: 'iife', outdir: outDir, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', __XH_WORKER_SRC__: JSON.stringify(workerSrc), 'import.meta.url': '"about:blank"' },
    loader: { '.css': 'css' },
  });
  const js = r.outputFiles.find((f) => f.path.endsWith('.js')).text.replace(/<\/script/g, '<\\/script');
  const css = r.outputFiles.find((f) => f.path.endsWith('.css')).text;
  const body = `<style>${css}</style>\n<div id="root"></div>\n<script>${js}</script>`;

  const html = `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1.0">\n<meta name="color-scheme" content="dark">\n<title>星绘-image · 极致美学</title>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
  mkdirSync(outDir, { recursive: true });
  const kb = (s) => `${(s.length / 1024).toFixed(0)} KB`;
  writeFileSync(join(outDir, '星绘设计稿.html'), html);
  writeFileSync(join(outDir, 'fragment.html'), `<title>星绘设计稿</title>\n${body}\n`);
  console.log(`已生成 dist-preview/星绘设计稿.html（${kb(html)}）`);
})().catch((e) => { console.error(e); process.exit(1); });
