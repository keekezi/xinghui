// 备用构建（esbuild）：把网站打成可部署的静态目录 apps/web/dist-esbuild/，结构与 vite 的 apps/web/dist 一致：
//   index.html              入口（不内联脚本，配合服务端的内容安全策略）
//   assets/app-<哈希>.js     主程序（分析 Worker 的源码以字符串注入，运行时用 Blob URL 建 Worker，与 scripts/build-preview.cjs 一样）
//   assets/app-<哈希>.css    样式
//   samples/sample.jpg      内置示例照片（从 apps/web/public/ 原样复制，和 vite 处理 public/ 的方式一样）
//
// 用途：本仓库的云端验收环境没有 vite，用它实测服务端的静态托管（tests/api/run-static.cjs、tests/e2e/run-advisor.cjs）。
// 正式部署仍以 npm run build（vite，输出 apps/web/dist）为准。
// 用法：node scripts/build-static.cjs [输出目录]（需要能 require 到 esbuild；云端设 NODE_PATH=/opt/npm-tools/node_modules）
const { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join, resolve, delimiter } = require('node:path');
const { build } = require('esbuild');

const root = join(__dirname, '..');
const outDir = resolve(process.argv[2] || join(root, 'apps/web/dist-esbuild'));
const common = {
  bundle: true, minify: !process.env.XH_DEBUG, target: 'es2022', write: false,
  alias: {
    '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts'),
    '@xinghui/engine': join(root, 'packages/engine/src/index.ts'),
  },
  nodePaths: (process.env.NODE_PATH || '').split(delimiter).filter(Boolean),
  logLevel: 'warning',
};
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);

(async () => {
  const t0 = Date.now();
  // 1. Worker：单独打成 IIFE
  const w = await build({ ...common, entryPoints: [join(root, 'apps/web/src/analyze.worker.ts')], format: 'iife' });
  const workerSrc = w.outputFiles[0].text;

  // 2. 主程序与样式
  const r = await build({
    ...common,
    entryPoints: [join(root, 'apps/web/src/main.tsx')],
    format: 'iife', outdir: outDir, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', __XH_WORKER_SRC__: JSON.stringify(workerSrc), 'import.meta.url': '"about:blank"' },
    loader: { '.css': 'css' },
  });
  const js = r.outputFiles.find((f) => f.path.endsWith('.js')).text;
  const css = r.outputFiles.find((f) => f.path.endsWith('.css')).text;
  const jsName = `app-${hash(js)}.js`;
  const cssName = `app-${hash(css)}.css`;

  // 3. 写出（先清空旧产物：旧哈希的文件不留）
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, 'assets'), { recursive: true });
  writeFileSync(join(outDir, 'assets', jsName), js);
  writeFileSync(join(outDir, 'assets', cssName), css);
  const pub = join(root, 'apps/web/public');
  if (existsSync(pub)) cpSync(pub, outDir, { recursive: true });
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<meta name="color-scheme" content="dark">',
    '<title>星绘-image · 极致美学</title>',
    `<link rel="stylesheet" href="/assets/${cssName}">`,
    `<script defer src="/assets/${jsName}"></script>`,
    '</head>',
    '<body>',
    '<div id="root"></div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  writeFileSync(join(outDir, 'index.html'), html);
  const kb = (s) => `${(Buffer.byteLength(s) / 1024).toFixed(0)} KB`;
  console.log(`已生成 ${outDir}（index.html、assets/${jsName} ${kb(js)}、assets/${cssName} ${kb(css)}${existsSync(join(outDir, 'samples/sample.jpg')) ? '、samples/sample.jpg' : ''}），${Date.now() - t0} ms`);
})().catch((e) => { console.error(e); process.exit(1); });
