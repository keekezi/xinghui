import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/api.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { uploadAsset, setCsrf, putUploadPart } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

function setup() {
  const timers = new Map();
  let nextTimer = 0;
  let now = 0;
  let xhr;
  globalThis.window = {
    setTimeout(fn, delay) { timers.set(++nextTimer, { fn, delay, due: now + delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    dispatchEvent() {},
    advance(ms) { now += ms; for (const timer of [...timers.values()]) if (timer.due <= now) timer.fn(); },
  };
  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.headers = {}; xhr = this; }
    open(...args) { this.openArgs = args; }
    setRequestHeader(key, value) { this.headers[key] = value; }
    send(form) { this.form = form; }
    abort() { this.onabort(); this.onloadend(); }
  };
  const controller = new AbortController();
  const progress = [];
  setCsrf('test-csrf');
  const pending = uploadAsset('project-one', new File(['abc'], 'synthetic.jpg'), controller.signal, value => progress.push(value));
  return { xhr, timers, controller, pending, progress };
}

test('一张照片对应一次同源 CSRF 请求并接收已入库结果', async () => {
  const { xhr, timers, pending, progress } = setup();
  assert.deepEqual(xhr.openArgs, ['POST', '/api/assets']);
  assert.equal(xhr.headers['X-CSRFToken'], 'test-csrf');
  assert.equal(xhr.form.get('project_id'), 'project-one');
  assert.equal(xhr.form.getAll('files').length, 1);
  xhr.upload.onprogress({ lengthComputable: true, loaded: 2, total: 3 });
  xhr.upload.onload();
  assert.deepEqual(progress, [66, 100]);
  xhr.status = 200;
  xhr.response = { assets: [{ id: 'one' }], errors: [] };
  xhr.onload();
  xhr.onloadend();
  assert.deepEqual(await pending, xhr.response);
  assert.equal(timers.size, 0);
});

for (const phase of ['transfer', 'confirmation']) {
  test('挂起请求最终退出 ' + phase, async () => {
    const { xhr, timers, pending } = setup();
    if (phase === 'confirmation') xhr.upload.onload();
    const [deadline] = timers.values();
    assert.equal(deadline.delay, phase === 'transfer' ? 60_000 : 120_000);
    deadline.fn();
    await assert.rejects(pending, /确认超时/);
    assert.equal(timers.size, 0);
  });
}

test('离开项目取消传输并回收计时器', async () => {
  const { controller, pending, timers } = setup();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(timers.size, 0);
});

test('代理拒绝过大请求返回可见错误', async () => {
  const { xhr, pending } = setup();
  xhr.status = 413;
  xhr.response = null;
  xhr.onload();
  xhr.onloadend();
  await assert.rejects(pending, /上传限制/);
});

test('慢网持续传输超过两分钟可完成；重复进度事件不延长停滞期限', async () => {
  const { xhr: original, timers, controller, pending } = setup();
  original.status=200; original.response={assets:[],errors:[]}; original.onload(); original.onloadend(); await pending;
  const events=[];
  let xhr;
  const Base=globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest=class extends Base { constructor(){super();xhr=this;} };
  const promise=putUploadPart('/uploads/id/parts/0', new Blob(['abcdef']), 'abc', controller.signal, bytes=>events.push(bytes));
  const first=[...timers.keys()][0]; assert.equal(timers.get(first).delay,90_000);
  assert.equal(xhr.timeout || 0, 0);
  for (const loaded of [1,2,3,4,5]) {
    window.advance(50_000);
    const previous=[...timers.keys()][0];
    xhr.upload.onprogress({loaded});
    const rearmed=[...timers.keys()][0]; assert.notEqual(rearmed,previous);
    xhr.upload.onprogress({loaded}); assert.equal([...timers.keys()][0],rearmed);
  }
  xhr.upload.onload(); assert.equal([...timers.values()][0].delay,120_000);
  xhr.status=200; xhr.response={received:[0]}; xhr.onload(); xhr.onloadend(); await promise;
  assert.deepEqual(events,[1,2,3,4,5,6]); assert.equal(timers.size,0);
});

test('分片停滞按截止退出，手动暂停可以立即中断', async () => {
  for (const userPause of [false,true]) {
    const {xhr,timers,controller,pending}=setup();
    xhr.status=200; xhr.response={assets:[],errors:[]}; xhr.onload(); xhr.onloadend(); await pending;
    const promise=putUploadPart('/uploads/test/parts/0',new Blob(['a']),'a',controller.signal,()=>{});
    if(userPause) controller.abort(); else [...timers.values()][0].fn();
    await assert.rejects(promise,userPause ? {name:'AbortError'} : /停滞/);
    assert.equal(timers.size,0);
  }
});
