// 从网站里的标志组件生成独立 SVG 文件与对比展示页，保证文件和网站里的图形、动画是同一份。
// 用法：node scripts/build-brand-svg.mjs
// 输出：apps/web/public/brand/ 下的 xinghui-darkroom(.mark).svg、xinghui-studio(.mark).svg、favicon.svg；
//       docs/品牌/星绘-image-标志.html（单文件，标志以 data URL 内嵌，双击就能看）。
// 改了 apps/web/src/components/LogoDarkroom.tsx、LogoStudio.tsx 或它们的 css 之后重跑。
import { build } from 'esbuild';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const comp = join(root, 'apps/web/src/components');
const outDir = join(root, 'apps/web/public/brand');
const tmpDir = join(root, 'tmp/brand-svg');
mkdirSync(outDir, { recursive: true });
mkdirSync(tmpDir, { recursive: true });

// 1. 把两个组件和 react-dom/server 打成一个 Node 模块（css 引用在这里忽略，样式下面单独嵌）
const entry = `
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LogoDarkroom } from ${JSON.stringify(join(comp, 'LogoDarkroom.tsx'))};
import { LogoStudio } from ${JSON.stringify(join(comp, 'LogoStudio.tsx'))};
export const render = (v, props) => renderToStaticMarkup(h(v === 'studio' ? LogoStudio : LogoDarkroom, props));
`;
const bundle = join(tmpDir, 'render.mjs');
await build({
  stdin: { contents: entry, resolveDir: root, loader: 'js' },
  bundle: true, platform: 'node', format: 'esm', jsx: 'automatic', outfile: bundle, logLevel: 'warning',
  loader: { '.css': 'empty' }, external: ['react', 'react-dom', 'react/*', 'react-dom/*'],
  define: { 'process.env.NODE_ENV': '"production"' },
});
const { render } = await import(pathToFileURL(bundle).href);
rmSync(tmpDir, { recursive: true, force: true }); // 打包产物只在这一步用

const css = {
  darkroom: readFileSync(join(comp, 'logo-darkroom.css'), 'utf8'),
  studio: readFileSync(join(comp, 'logo-studio.css'), 'utf8'),
};

function svgFile(variant, props, { withStyle = true, title }) {
  let s = render(variant, props);
  const style = withStyle ? `<title>${title}</title><style><![CDATA[\n${css[variant]}]]></style>` : `<title>${title}</title>`;
  s = s.replace(/^<svg([^>]*)>/, (_, a) => `<svg${a}>${style}`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- 星绘-image 标志 · 由 scripts/build-brand-svg.mjs 从网站组件生成，不要手改 -->\n${s}\n`;
}

const files = {
  'xinghui-darkroom.svg': svgFile('darkroom', { size: 240, mode: 'hero', uid: 'xdh' }, { title: '星绘-image · 星核（暗房版）' }),
  'xinghui-darkroom-mark.svg': svgFile('darkroom', { size: 64, mode: 'mark', uid: 'xdm' }, { title: '星绘-image · 星核小号' }),
  'xinghui-studio.svg': svgFile('studio', { size: 240, mode: 'hero', uid: 'xsh' }, { title: '星绘-image · 像素星框（影楼版）' }),
  'xinghui-studio-mark.svg': svgFile('studio', { size: 64, mode: 'mark', uid: 'xsm' }, { title: '星绘-image · 像素星框小号' }),
  // 网站图标：B 版静态，自带彩色底，深浅标签栏都清楚（浏览器本来也不播放图标里的动画）
  'favicon.svg': svgFile('studio', { size: 32, mode: 'icon', uid: 'xfi' }, { withStyle: false, title: '星绘-image' }),
};
for (const [name, text] of Object.entries(files)) writeFileSync(join(outDir, name), text);
console.log('已生成：', Object.keys(files).map((n) => `apps/web/public/brand/${n}`).join('、'));

// 2. 对比展示页
const xingshuPath = join(root, '../OPC园区接待系统/public/brand/xingshu.svg');
let xingshu = '';
try { xingshu = readFileSync(xingshuPath, 'utf8'); } catch { console.warn('没找到星枢原版：', xingshuPath); }
const page = readFileSync(join(root, 'scripts/brand-showcase.template.html'), 'utf8');
const data = (t) => `data:image/svg+xml;base64,${Buffer.from(t.replace(/^<\?xml[^>]*>\s*/, '')).toString('base64')}`;
const html = page
  .replaceAll('{{A}}', data(files['xinghui-darkroom.svg']))
  .replaceAll('{{AM}}', data(files['xinghui-darkroom-mark.svg']))
  .replaceAll('{{B}}', data(files['xinghui-studio.svg']))
  .replaceAll('{{BM}}', data(files['xinghui-studio-mark.svg']))
  .replaceAll('{{FAV}}', data(files['favicon.svg']))
  .replaceAll('{{XS}}', xingshu ? data(xingshu) : '');
mkdirSync(join(root, 'docs/品牌'), { recursive: true });
writeFileSync(join(root, 'docs/品牌/星绘-image-标志.html'), html);
console.log('已生成：docs/品牌/星绘-image-标志.html');
