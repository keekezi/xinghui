import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/uploadQueue.ts', import.meta.url));
const { outputFiles } = await build({ entryPoints: [source], bundle: true, write: false, format: 'esm', target: 'es2022' });
const { UploadQueue } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
const fixture = new File(['abcdefghij'], 'test.jpg');
function setup() {
  globalThis.window = { setTimeout, clearTimeout, dispatchEvent() {} };
  globalThis.localStorage = {};
  for (const [key, value] of Object.entries({
    setItem(k, v) { this[k] = v; }, getItem(k) { return this[k] ?? null; }, removeItem(k) { delete this[k]; }
  })) Object.defineProperty(localStorage, key, {value});
  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.headers = {}; }
    open(method,url) { this.method=method; this.url=url; }
    setRequestHeader(key,value) { this.headers[key]=value; }
    abort() { this.aborted=true; this.onabort(); this.onloadend(); }
    async send(chunk) {
      try {
        this.upload.onprogress({loaded:chunk.size});
        this.upload.onload();
        const response=await fetch(this.url,{method:this.method,headers:this.headers,body:chunk});
        if(this.aborted) return;
        this.response=await response.json(); this.status=response.status; this.onload();
      } catch { if(!this.aborted) this.onerror(); }
      finally { if(!this.aborted) this.onloadend(); }
    }
  };
  const state = { received: [], partsSent: [], firstLost: true, completeLost: false, completeCalls: 0, assets: 0, initKeys: [] };
  const info = () => ({ id:'test-session', part_size:4, received:state.received, asset_id:state.assets ? 'saved' : null });
  globalThis.fetch = async (url, options) => {
    if (url === '/api/uploads') {
      const body = JSON.parse(options.body);
      state.initKeys.push(body.request_key);
      assert.match(body.sha256, /^[0-9a-f]{64}$/);
      return Response.json(info());
    }
    if (url.includes('/parts/')) {
      const index = Number(url.split('/').pop());
      assert.equal(options.method, 'PUT');
      assert.match(options.headers['X-Part-SHA256'], /^[0-9a-f]{64}$/);
      state.partsSent.push(index);
      if (!state.received.includes(index)) state.received.push(index);
      if (index === 0 && state.firstLost) { state.firstLost = false; throw new TypeError('测试断线'); }
      return Response.json(info());
    }
    assert.equal(url, '/api/uploads/test-session/complete');
    state.completeCalls++;
    state.assets = 1;
    if (state.completeLost) { state.completeLost = false; throw new TypeError('确认回执丢失'); }
    return Response.json({asset:{id:'saved', filename:'test.jpg'}});
  };
  return state;
}
async function phase(queue, expected) {
  const limit = Date.now() + 2000;
  while (Date.now() < limit) {
    const row = queue.snapshot().find(r => r.phase === expected);
    if (row) return row;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('未到达 ' + expected + '，当前状态 ' + JSON.stringify(queue.snapshot()));
}

test('丢失分片回执后重开工作台，重选同一原片只发未收到块', async () => {
  const state = setup();
  const queue = new UploadQueue('tenant/user','project');
  queue.add([fixture]);
  const paused = await phase(queue, 'paused');
  queue.close();
  const reopened = new UploadQueue('tenant/user','project');
  assert.equal(reopened.snapshot()[0].key, paused.key);
  assert.equal(new UploadQueue('other/user','project').snapshot().length, 0);
  assert.equal(new UploadQueue('tenant/user','other').snapshot().length, 0);
  reopened.add([fixture]);
  const done = await phase(reopened, 'done');
  assert.equal(done.asset.id, 'saved');
  assert.deepEqual(state.partsSent, [0,1,2]);
  assert.equal(new Set(state.initKeys).size, 1);
  assert.equal(Object.keys(localStorage).length, 0);
});

test('同名同长度但内容不同的文件不能接管已有会话', async () => {
  const state = setup();
  const first = new UploadQueue('tenant/user','project');
  first.add([fixture]);
  const row = await phase(first, 'paused');
  first.close();
  const next = new UploadQueue('tenant/user','project');
  next.resume(row.key, new File(['abcdefghik'], 'test.jpg'));
  const paused = await phase(next, 'paused');
  assert.match(paused.note, /内容与原片不同/);
  assert.equal(next.hasFile(row.key), false);
  assert.deepEqual(state.partsSent, [0]);
});

test('入库成功但回执丢失，继续时复用同一资产且不发送任何分片', async () => {
  const state = setup();
  state.firstLost = false;
  state.completeLost = true;
  const queue = new UploadQueue('tenant/user','project');
  queue.add([fixture]);
  const row = await phase(queue, 'paused');
  queue.resume(row.key);
  assert.equal((await phase(queue,'done')).asset.id, 'saved');
  assert.deepEqual(state.partsSent, [0,1,2]);
  assert.equal(state.completeCalls, 2);
  assert.equal(new Set(state.initKeys).size, 1);
});
