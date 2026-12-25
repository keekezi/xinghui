// 测试专用样片：应用里已经没有「用示例看看」，测试改用文件选择器把这张照片放进页面。
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '../../..');
const samplePath = join(root, 'tests/fixtures/sample.jpg');
const sampleDataUrl = `data:image/jpeg;base64,${readFileSync(samplePath).toString('base64')}`;

/** 点「选择照片」，用文件选择器放入样片；文件名保持「示例人像.jpg」，沿用原来的断言。 */
async function loadSample(page, button = '选择照片') {
  // 测试里还有几处直接读 window.__XH_SAMPLE__ 造旋转图/参考图；应用本身已经不再读它。
  await page.addInitScript((u) => { window.__XH_SAMPLE__ = u; }, sampleDataUrl);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: button, exact: true }).click(),
  ]);
  await chooser.setFiles({ name: '示例人像', mimeType: 'image/jpeg', buffer: readFileSync(samplePath) });
}

module.exports = { root, samplePath, sampleDataUrl, loadSample };
