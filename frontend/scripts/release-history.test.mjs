import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve('playwright', { paths: [
  process.cwd(), ...(process.env.CODEX_MCP_NODE_PATH || '').split(delimiter),
] }));
const project = fileURLToPath(new URL('../', import.meta.url));
const app = await build({
  stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { ReleaseHistory } from './src/pages/ReleaseHistory';
    import { useReleaseReadState } from './src/releaseHistory';
    import './src/styles.css';
    import './src/commercial.css';
    const root = createRoot(document.getElementById('app'));
    function Harness({userId}) {
      const {unreadCount} = useReleaseReadState(userId);
      return <><header className="topbar">星绘-image <output id="unread">{unreadCount}</output></header>
        <ReleaseHistory userId={userId} initialVersion={new URLSearchParams(location.hash.split('?')[1]).get('version') || ''}/></>;
    }
    window.show = userId => root.render(<Harness key={userId} userId={userId}/>);
    window.show(101);
  `, resolveDir: project, loader: 'tsx' },
  outdir: project, bundle: true, write: false, jsx: 'automatic',
});
const js = app.outputFiles.find(file => file.path.endsWith('.js')).text;
const css = app.outputFiles.find(file => file.path.endsWith('.css')).text;

test('release history supports real reading, account isolation and navigation', async t => {
  const browser = await chromium.launch({
    executablePath: process.env.REVIEW_BROWSER_PATH || [chromium.executablePath(),
      join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    ].find(path => existsSync(path)), headless: true,
  });
  t.after(() => browser.close());
  async function pageFor(options = {}, init) {
    const context = await browser.newContext(options);
    t.after(() => context.close());
    if (init) await context.addInitScript(init);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.route('https://release.test/**', route => route.fulfill({ contentType:'text/html',
      body:`<!doctype html><html lang="zh-CN"><style>${css}</style><body><div id="app"></div><script>${js.replaceAll('</script>', '<\\/script>')}</script></body></html>`,
    }));
    await page.goto('https://release.test/#/app/releases');
    await page.getByRole('heading', {name:'迭代记录', exact:true}).waitFor();
    return { page, errors };
  }
  const count = (page, expected) => page.waitForFunction(value => document.getElementById('unread')?.textContent === String(value), expected);

  await t.test('only opening a version marks it read, persists and stays per account', async () => {
    const {page, errors} = await pageFor();
    await count(page, 5);
    await page.getByRole('button', {name:'查看更新详情 · 4 项'}).first().click();
    await count(page, 4);
    await page.getByRole('button', {name:'收起详情'}).click();
    await page.reload(); await count(page, 4);
    assert.equal(await page.locator('.xh-release-disclosure[aria-expanded=true]').count(), 0);
    await page.evaluate(() => window.show(102)); await count(page, 5);
    await page.evaluate(() => window.show(101)); await count(page, 4);
    assert.deepEqual(errors, []);
  });
  await t.test('timeline links retain location and first release keeps its complete list', async () => {
    const {page, errors} = await pageFor();
    const rail = page.getByRole('navigation', {name:'按版本浏览迭代记录'});
    await rail.locator('a').last().click();
    assert.match(page.url(), /version=20261109-first-release/);
    assert.equal(await rail.locator('a[aria-current]').getAttribute('aria-controls'), 'release-20261109-first-release');
    await page.getByRole('button', {name:'查看首次上线完整功能 · 18 项'}).click();
    assert.equal(await page.locator('.xh-release-initial>li').count(), 18);
    await page.reload();
    await page.waitForFunction(() => window.scrollY > 300);
    assert.equal(await rail.locator('a[aria-current]').getAttribute('aria-controls'), 'release-20261109-first-release');
    await rail.locator('a').first().focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-controls')), 'release-20261111-continuous-review');
    await page.keyboard.press('Enter');
    assert.match(page.url(), /version=20261111-continuous-review/);
    await page.getByRole('button', {name:'查看更新详情 · 4 项'}).nth(1).click();
    await page.getByRole('button', {name:'查看更新详情 · 4 项'}).first().click();
    assert.equal(await page.locator('.xh-release-disclosure[aria-expanded=true]').count(), 2);
    assert.deepEqual(errors, []);
  });
  await t.test('unavailable storage does not block reading or mix accounts', async () => {
    const {page, errors} = await pageFor({}, () => Object.defineProperty(window, 'localStorage', {get() {throw Error('storage disabled');}}));
    await count(page, 5);
    await page.getByRole('button', {name:'查看更新详情 · 4 项'}).first().click(); await count(page, 4);
    await page.evaluate(() => window.show(102)); await count(page, 5);
    await page.evaluate(() => window.show(101)); await count(page, 4);
    assert.deepEqual(errors, []);
  });
  await t.test('narrow layout fits and accordion still animates with reduced motion enabled', async () => {
    const {page, errors} = await pageFor({viewport:{width:390,height:844}, reducedMotion:'reduce'});
    await page.getByRole('button', {name:'查看更新详情 · 4 项'}).first().click();
    const sample = await page.locator('.xh-release-details').first().evaluate(element => ({
      duration:getComputedStyle(element).transitionDuration,
      running:element.getAnimations().length,
    }));
    assert.match(sample.duration, /0\.35s/);
    assert.ok(sample.running > 0, 'expansion should actually animate');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.getByRole('button', {name:'查看首次上线完整功能 · 18 项'}).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(errors, []);
  });
});
