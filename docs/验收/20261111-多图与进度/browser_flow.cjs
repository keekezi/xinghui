const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fixture = JSON.parse(fs.readFileSync(0,'utf8'));
const origin = 'http://127.0.0.1:' + fixture.port;
const workspace = '/app/workspace?project=' + fixture.project;
(async () => {
  const browser = await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
  try {
    const context = await browser.newContext({locale:'zh-CN'});
    await context.addCookies([{name:'sessionid',value:fixture.session,url:origin}]);
    const page = await context.newPage();
    await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
    page.setDefaultTimeout(12000);
    await page.goto(origin + '/#' + workspace);
    for (const i of [0,1]) await page.getByRole('button',{name:'选择 fixture-' + i + '.png',exact:true}).click();
    await page.getByRole('button',{name:'修图配方',exact:true}).click();
    await page.getByRole('button',{name:'获取批量报价'}).click();
    await page.getByText('确认批量报价',{exact:true}).waitFor();
    const result = page.waitForResponse(r => r.url().endsWith('/api/jobs') && r.request().method() === 'POST');
    await page.getByRole('button',{name:/确认使用.*积分/}).click();
    const batch = await (await result).json();
    assert.equal(new Set(batch.jobs.map(j=>j.asset_id)).size,2);
    await page.goto(origin + '/#/app/jobs?project=' + fixture.project);
    const row = page.locator('article.job-row').filter({has:page.getByRole('heading',{name:'fixture-2.png'})});
    const bar = row.getByRole('progressbar');
    await bar.waitFor();
    const steps=[];
    for (let i=0;i<6;i++){
      steps.push(Number(await bar.getAttribute('aria-valuenow')));
      await page.waitForTimeout(900);
    }
    assert.ok(steps.every((v,i)=>v<100 && (!i || v>=steps[i-1])) && steps.at(-1)>steps[0]);
    const first = page.locator('article.job-row').filter({has:page.getByRole('heading',{name:'fixture-0.png'})}).filter({hasText:'待审片'});
    await first.getByRole('button',{name:'查看并审片'}).click();
    const dialog = page.getByRole('dialog');
    const approve = dialog.getByRole('button',{name:'审片通过',exact:true});
    await dialog.locator('textarea').fill('保留本条备注');
    await page.route('**/api/jobs/*/review',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{message:'测试保存失败'}})}),{times:1});
    await approve.click();
    await page.getByText('测试保存失败',{exact:true}).waitFor();
    assert.equal(await dialog.locator('textarea').inputValue(),'保留本条备注');
    await approve.click();
    await dialog.getByRole('heading',{name:'fixture-1.png',exact:true}).waitFor();
    assert.equal(await dialog.locator('textarea').inputValue(),'');
    await approve.click();
    await page.waitForURL(url=>url.hash==='#'+workspace);
    await page.getByRole('heading',{name:'客片工作台'}).waitFor();
    assert.equal(await dialog.count(),0);
    const report={batch:batch.jobs.length,progress:steps,failedReviewRetained:true,nextPhoto:'fixture-1.png',returnedToProject:true};
    fs.writeFileSync(path.join(__dirname,'浏览器回归.json'),JSON.stringify(report,null,2)); console.log(report);
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
