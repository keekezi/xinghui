import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Uses an existing Playwright installation; no client uploads or live API calls.
const require = createRequire(import.meta.url);
const search = [process.cwd(), ...(process.env.CODEX_MCP_NODE_PATH || '').split(delimiter)];
const { chromium } = require(require.resolve('playwright', { paths: search }));
const project = fileURLToPath(new URL('../', import.meta.url));
const app = await build({
  stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { ReviewPhotoTransition } from './src/ReviewPhotoTransition';
    const root = createRoot(document.getElementById('app'));
    window.show = (id, animate) => root.render(<ReviewPhotoTransition photoId={id}
      transitionTo={animate ? id : null} name={id} original={'/original/'+id}
      output={'/output/'+id} onSettled={(id, ready) => window.settled = {id, ready}}/>);
    window.show('A',false);
  `, resolveDir: project, loader: 'tsx' },
  outdir: project, bundle: true, write: false, jsx: 'automatic',
});
const js = app.outputFiles.find(file => file.path.endsWith('.js')).text;
const css = app.outputFiles.find(file => file.path.endsWith('.css')).text;

test('only a confirmed next photo dissolves, after both images load', async t => {
  const browser = await chromium.launch({
    executablePath: process.env.REVIEW_BROWSER_PATH || [
      chromium.executablePath(),
      join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    ].find(path => existsSync(path)),
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let release;
  let unavailable = true;
  const waiting = new Promise(resolve => { release = resolve; });
  await page.route('http://review.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({contentType:'text/html',body:'<link rel="stylesheet" href="/style"><div id="app"></div><script src="/script"></script>'});
    if (path === '/style') return route.fulfill({contentType:'text/css',body:css});
    if (path === '/script') return route.fulfill({contentType:'text/javascript',body:js});
    if (path === '/output/B') await waiting;
    if (unavailable && path === '/output/C') return route.fulfill({status:404, body:''});
    return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="160"><rect width="128" height="160" fill="blue"/></svg>'});
  });
  await page.goto('http://review.test/');
  await page.waitForFunction(() => window.settled?.id === 'A' && window.settled.ready);
  await page.locator('.image-review-split input').focus();
  await page.keyboard.press('ArrowRight');
  await page.evaluate(() => window.show('A',true));
  assert.equal(await page.locator('.image-review-split input').inputValue(), '51');
  assert.equal(await page.locator('.is-dissolving').count(), 0);
  await page.evaluate(() => window.show('B',true));
  await page.locator('.review-film-incoming.is-loading').waitFor({state:'attached'});
  assert.equal(await page.locator('.review-film-outgoing .image-review-split input').inputValue(), '51');
  assert.equal(await page.locator('.review-film-outgoing').getAttribute('inert'), '');
  assert.equal(await page.locator('.is-dissolving').count(), 0);
  release();
  await page.waitForFunction(() => {
    const node = document.querySelector('.is-dissolving');
    return node && Number(getComputedStyle(node).opacity) > 0.2 && Number(getComputedStyle(node).opacity) < 0.8;
  });
  assert.equal(await page.locator('.review-film-outgoing').evaluate(node => getComputedStyle(node).opacity), '1');
  await page.waitForFunction(() => window.settled?.id === 'B' && window.settled.ready);
  assert.equal(await page.locator('.review-film-outgoing').count(), 0);
  await page.evaluate(() => window.show('C',true));
  await page.getByRole('alert').waitFor();
  assert.equal((await page.evaluate(() => window.settled)).ready, false);
  unavailable = false;
  await page.getByRole('button', {name:'重新载入'}).click();
  await page.waitForFunction(() => window.settled?.id === 'C' && window.settled.ready);
  assert.equal(await page.locator('.is-dissolving').count(), 0);
  await page.evaluate(() => window.show('D',false));
  await page.waitForFunction(() => window.settled?.id === 'D' && window.settled.ready);
  assert.equal(await page.locator('.review-film-incoming, .review-film-outgoing').count(), 0);
});
