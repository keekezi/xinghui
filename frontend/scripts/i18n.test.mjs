import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
async function loadTs(relative, imports = {}) {
  const code = await readFile(path.join(root, relative), 'utf8');
  const compiled = await transform(code, {loader: relative.endsWith('tsx') ? 'tsx' : 'ts', format: 'cjs'});
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled.code)(id => imports[id] || require(id), module, module.exports);
  return module.exports;
}
const memory = new Map();
globalThis.localStorage = {getItem:k => memory.get(k), setItem:(k,v) => memory.set(k,v)};
globalThis.document = {documentElement:{}};
globalThis.window = {addEventListener() {}};
Object.defineProperty(globalThis, 'navigator', {configurable:true, value:{language:'zh-CN'}});
const extra = await loadTs('src/i18nExtra.ts');
const dictionary = await loadTs('src/i18nDictionary.ts', {'./i18nExtra':extra});
const runtime = await loadTs('src/i18n.ts', {'./i18nDictionary':dictionary});
const plugin = (await loadTs('i18nPlugin.ts', {'./src/i18nDictionary': dictionary})).i18nPlugin();
const translate = (code, name='TestScreen') => plugin.transform(code, '/fixture/src/' + name + '.tsx')?.code || code;

test('语言偏好保存、往返切换、未收录内容原样显示', () => {
  runtime.initializeLanguage();
  assert.equal(document.documentElement.lang,'zh-CN');
  runtime.setLanguage('ja');
  assert.equal(document.documentElement.lang,'ja');
  assert.equal(memory.get('xinghui-ui-language'),'ja');
  assert.equal(runtime.uiText(' 上传队列 '), ' アップロード一覧 ');
  assert.equal(runtime.uiText('顾客自有照片.jpg'), '顾客自有照片.jpg');
  runtime.setLanguage('zh-CN');
  assert.equal(runtime.uiText('制作样片'),'制作样片');
});

test('实际渲染日语；用户数据即使与固定按钮同名也保持原文', async () => {
  runtime.setLanguage('ja');
  const code = translate('export function TestScreen({name}){return <main><h1>客片工作台</h1><button title="选作样片">制作样片</button><p>{name}</p><input value={name} readOnly/></main>}');
  const js = await transform(code, {format:'cjs',loader:'tsx',jsx:'automatic'});
  const module = {exports:{}};
  new Function('require','module','exports', js.code)(id=>id==='./i18n' ? runtime : require(id),module,module.exports);
  const {createElement} = require('react');
  const {renderToStaticMarkup} = require('react-dom/server');
  const render = () => renderToStaticMarkup(createElement(module.exports.TestScreen,{name:'制作样片'}));
  let html = render();
  assert.match(html,/撮影作業台/); assert.match(html,/title="見本に指定">見本を作成/);
  assert.match(html,/<p>制作样片<\/p>/); assert.match(html,/value="制作样片"/);
  runtime.setLanguage('zh-CN');
  html = render(); assert.match(html,/title="选作样片">制作样片/);
});

test('提交参数、标签对应的机器值、用户文件名均不翻译', () => {
  const code = translate('export function Form(){return <button aria-label="制作样片" value="制作样片" onClick={()=>send({name:"制作样片"})}>{asset.filename}</button>}');
  assert.match(code,/value="制作样片"/); assert.match(code,/send\(\{name:"制作样片"\}\)/);
  assert.match(code,/\{asset.filename\}/); assert.match(code,/aria-label=\{__ui/);
});

test('注册、上传、局部修饰、审片与经营主要入口的实际源码均产生译文', async () => {
  for(const [name, label] of [['pages/Auth','电子邮箱'],['pages/Workbench','客片工作台'],['UploadPanel','继续上传'],
    ['LocalRetouch','处理工具'],['pages/Jobs','审片通过'],['pages/Admin','运营管理中心']]) {
    const source = await readFile(path.join(root,'src',name+'.tsx'),'utf8');
    const localized = translate(source,name);
    assert.ok(localized.includes('__ui("'+label+'")'), name+': '+label);
    assert.ok(dictionary.japanese[label], label);
    const parsed = ts.createSourceFile(name, localized, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    assert.equal(parsed.parseDiagnostics.length, 0, name);
  }
});
