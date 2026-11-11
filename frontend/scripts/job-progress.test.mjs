import assert from 'node:assert/strict';
import test from 'node:test';
import { jobProgressState, estimatedProgress, nextAnchor, observeJobProgress } from '../src/jobProgress.ts';

test('生成阶段在轮询间隔内连续增长，慢任务始终保留保存阶段', () => {
  const state = jobProgressState('processing', 15);
  const anchor = nextAnchor(undefined, state, 0);
  let previous = 15;
  for (let ms = 250; ms <= 120000; ms += 250) {
    const value = estimatedProgress(anchor, ms);
    assert.ok(value > previous && value - previous <= 0.5);
    assert.ok(Math.floor(value) < 95);
    previous = value;
  }
  assert.ok(estimatedProgress(anchor, 600000) > previous);
  assert.ok(estimatedProgress(anchor, 86400000) < 95);
  assert.equal(state.stage, 1);
});

test('排队不冒充处理，阶段切换时接着前一帧增长', () => {
  let anchor = nextAnchor(undefined, jobProgressState('queued'), 0);
  assert.equal(estimatedProgress(anchor, 3600000), 0);
  for (const [milestone, now, limit] of [[5,3600000,15], [15,3603000,95], [95,3612000,100]]) {
    const before = estimatedProgress(anchor, now);
    anchor = nextAnchor(anchor, jobProgressState('processing', milestone), now);
    assert.equal(estimatedProgress(anchor, now), before);
    assert.ok(estimatedProgress(anchor, now + 250) > before);
    assert.ok(estimatedProgress(anchor, now + 250) - before <= 0.5);
    assert.ok(estimatedProgress(anchor, now + 86400000) < limit);
  }
});

test('列表、详情和页面刷新共用任务进度，各任务单独计时', async () => {
  const values = new Map();
  globalThis.sessionStorage = {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value)};
  const state = jobProgressState('processing', 15);
  const row = observeJobProgress('sample', state, 1000);
  const dialog = observeJobProgress('sample', state, 8000);
  const second = observeJobProgress('batch', state, 8000);
  assert.deepEqual(row, dialog);
  assert.ok(estimatedProgress(row, 8000) > estimatedProgress(second, 8000));
  const reloaded = await import('../src/jobProgress.ts?reload');
  assert.deepEqual(reloaded.observeJobProgress('sample', state, 9000), row);
  assert.deepEqual(nextAnchor(row, jobProgressState('processing', 5), 9000), row);
  delete globalThis.sessionStorage;
});

test('成功独占 100%，失败、取消和未知都撤下预计数值', () => {
  assert.equal(jobProgressState('succeeded').value, 100);
  for (const status of ['failed', 'unknown', 'cancelled']) {
    assert.equal(jobProgressState(status, 100).active, false);
    assert.equal(jobProgressState(status, 100).value, null);
  }
});
