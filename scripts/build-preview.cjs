// 把设计稿打成一个可以直接双击打开的 HTML（脚本、样式、示例照片全部内联，不联网）。
// 用法：npm run preview:single → 输出 dist-preview/星绘设计稿.html 和 dist-preview/fragment.html
//
// 示例照片：默认把 apps/web/public/samples/sample.jpg（内置示例，开发阶段是用户本人同意提供的自拍，以后会换）
//   以 data URL 注入 window.__XH_SAMPLE__，「用示例看看」用它走真引擎；文件不存在时注入 null，退回手绘占位图。
//   XH_SAMPLE=/路径/图片 可以换成别的照片：这时改出 dist-preview/星绘本地预览.html（只在本机用，不进版本库），
//   设计稿和 fragment 不动。XH_SAMPLE=none 时不带示例照片，输出 dist-preview/星绘设计稿-无示例.html（测手绘占位图用）。
//
// 分析 Worker：先把 apps/web/src/analyze.worker.ts 单独打成一段 IIFE 脚本，作为字符串常量 __XH_WORKER_SRC__ 注入主包，
//   运行时用 Blob URL 建 Worker（单文件也能用）。vite 构建不走这里，见 apps/web/src/analyzer.ts 的说明。
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { extname, join, resolve, delimiter } = require('node:path');
const { build } = require('esbuild');

const root = join(__dirname, '..');
const outDir = join(root, 'dist-preview');
const DEFAULT_SAMPLE = join(root, 'apps/web/public/samples/sample.jpg');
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

function sampleDataUrl(file) {
  const ext = extname(file).toLowerCase();
  const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' }[ext];
  if (!mime) throw new Error(`示例照片不是认识的图片格式：${file}`);
  return `data:${mime};base64,${readFileSync(file).toString('base64')}`;
}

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

  // 3. 示例照片
  const override = process.env.XH_SAMPLE;
  let sample = null;
  if (override && override !== 'none') sample = sampleDataUrl(resolve(override));
  else if (!override && existsSync(DEFAULT_SAMPLE)) sample = sampleDataUrl(DEFAULT_SAMPLE);
  const inject = `<script>window.__XH_SAMPLE__=${JSON.stringify(sample)};</script>\n`;
  const html = `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">\n<meta name="viewport" content="width=device-width, initial-scale=1.0">\n<meta name="color-scheme" content="dark">\n<title>星绘-image · 极致美学</title>\n</head>\n<body>\n${inject}${body}\n</body>\n</html>\n`;
  mkdirSync(outDir, { recursive: true });
  const kb = (s) => `${(s.length / 1024).toFixed(0)} KB`;
  if (override === 'none') {
    writeFileSync(join(outDir, '星绘设计稿-无示例.html'), html);
    console.log(`已生成 dist-preview/星绘设计稿-无示例.html（${kb(html)}，不带示例照片）`);
    return;
  }
  if (override) {
    // 换了别的照片：只写本地预览，不动设计稿和 fragment
    writeFileSync(join(outDir, '星绘本地预览.html'), html);
    console.log(`已生成 dist-preview/星绘本地预览.html（${kb(html)}，含 ${override}，只在本机用，不要提交或外发）`);
    return;
  }
  writeFileSync(join(outDir, '星绘设计稿.html'), html);
  writeFileSync(join(outDir, 'fragment.html'), `<title>星绘设计稿</title>\n${inject}${body}\n`);
  console.log(`已生成 dist-preview/星绘设计稿.html（${kb(html)}，${sample ? '内置示例照片' : '没有找到示例照片，用手绘占位图'}）`);
})().catch((e) => { console.error(e); process.exit(1); });
