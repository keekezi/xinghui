// 导出：文件命名、单张下载、多张打 ZIP（超过 800 MB 分卷）、清单 CSV、流水 CSV。
// 逐张处理：做完一张就交给压缩包，不同时把几十张 4K 图摆在画布上。
import { TIER_LABEL } from '../api';
import type { AssetMeta, ExportOptions, Id, LedgerEntry } from './types';
import { t2i, setPrefs } from './state';
import { getImage, ledgerBetween, patchAssets } from './db';
import { embedText, metaFields, renderTo, sizeForExport, stampAiBadge, tierLabelOf } from './imaging';
import { makeZip } from './zip';
import { presetOf, ratioText } from './presets';

export const PATTERN_TOKENS: readonly { token: string; desc: string }[] = [
  { token: '{项目}', desc: '所在项目的名字，没归档的写「未归档」' },
  { token: '{标题}', desc: '这张图的标题' },
  { token: '{模板}', desc: '用的模板名，手写的写「手写」' },
  { token: '{日期}', desc: '生成日期，如 20261115' },
  { token: '{时间}', desc: '生成时间，如 140233' },
  { token: '{序号}', desc: '流水号，四位，如 0042' },
  { token: '{宽}', desc: '导出宽度（像素）' },
  { token: '{高}', desc: '导出高度（像素）' },
  { token: '{档位}', desc: '导出尺寸对应的档位：1K、2K、4K' },
];

/** 一个压缩包最多多大，超过就分卷 */
export const VOLUME_BYTES = 800 * 1024 * 1024;

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 把任意文字变成能当文件名的一段：非法字符换成 _，去掉首尾的点和空格，最长 120 字 */
export function safeName(raw: string): string {
  let s = raw
    .replace(/\s+/g, ' ')                 // 换行、制表符先变成空格，再处理其余控制字符
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/_{2,}/g, '_')
    .replace(/^[\s._]+|[\s._]+$/g, '');
  if (s.length > 120) s = s.slice(0, 120).replace(/[\s._]+$/g, '');
  if (!s) s = '未命名';
  if (RESERVED.test(s)) s = `_${s}`;
  return s;
}

/** 纯函数版：项目名由调用方给，方便测试 */
export function fileNameWith(
  asset: AssetMeta, pattern: string, size: { width: number; height: number }, projectName: string, used?: Map<string, number>,
): string {
  const d = new Date(asset.createdAt);
  const values: Record<string, string> = {
    '{项目}': projectName || '未归档',
    '{标题}': asset.title || '未命名',
    '{模板}': asset.params?.source?.templateTitle || '手写',
    '{日期}': `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`,
    '{时间}': `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
    '{序号}': pad(asset.seq || 0, 4),
    '{宽}': String(size.width),
    '{高}': String(size.height),
    '{档位}': tierLabelOf(size.width, size.height),
  };
  // 每个值先各自清洗（标题里的 / : 不能把文件名拆成路径），再清洗一遍整体
  const filled = (pattern.trim() || '{标题}_{序号}').replace(/\{[^{}]+\}/g, (tok) => (tok in values ? safeName(values[tok]!) : tok));
  const base = safeName(filled);
  if (!used) return base;
  // Windows 和 macOS 默认不分大小写，按小写判重
  const key = base.toLowerCase();
  if (!used.has(key)) { used.set(key, 1); return base; }
  let n = used.get(key)!;
  let name: string;
  // 加了序号以后可能又撞上别人的原名（极少见），撞上就接着往后数
  do { n++; name = `${base}-${n}`; } while (used.has(name.toLowerCase()));
  used.set(key, n);
  used.set(name.toLowerCase(), 1);
  return name;
}

/** 按命名规则出文件名（不含扩展名）。used 传入时同名的依次加 -2、-3 */
export function fileName(asset: AssetMeta, pattern: string, size: { width: number; height: number }, used?: Map<string, number>): string {
  const project = asset.projectId ? t2i.get().projects.find((p) => p.id === asset.projectId)?.name ?? '' : '';
  return fileNameWith(asset, pattern, size, project, used);
}

const extOf = (format: ExportOptions['format']) => (format === 'jpeg' ? 'jpg' : 'png');

/**
 * 把一张资产按选项做成最终文件。name 带扩展名。已瘦身（没有底片）的抛错。
 * AI 生成标识字段始终写进文件；opts.embedMeta 决定带不带提示词等参数。
 */
export async function renderAsset(
  asset: AssetMeta, opts: ExportOptions, used?: Map<string, number>,
): Promise<{ blob: Blob; name: string; width: number; height: number; upscaled: boolean }> {
  const master = asset.hasImage ? await getImage(asset.id) : null;
  if (!master) throw new Error('这张图已经瘦身，只剩参数和缩略图，不能导出。可以按原参数重新生成。');
  const size = sizeForExport(asset, opts.size);
  let blob = await renderTo(master, size.width, size.height, opts.format, opts.quality);
  if (opts.aiBadge) blob = await stampAiBadge(blob, opts.format, opts.quality);
  blob = await embedText(blob, opts.format, metaFields(asset, opts.embedMeta));
  const name = `${fileName(asset, opts.pattern, size, used)}.${extOf(opts.format)}`;
  return { blob, name, width: size.width, height: size.height, upscaled: size.upscaled };
}

/** 触发浏览器下载。地址在一分钟后释放（立刻释放的话有的浏览器会下载失败） */
export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------
/** 一格：带引号转义；以 = + - @ 开头的前面加单引号，Excel 不会把提示词当公式执行 */
export function csvCell(v: string | number): string {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 整张表：UTF-8 带 BOM，行尾 CRLF，Excel 直接能开 */
export function toCsv(rows: (string | number)[][]): string {
  return `\uFEFF${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

const timeText = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** 批量导出的清单：文件名、提示词、反向词、画幅、尺寸、模型、时间 */
export function manifestCsv(items: { name: string; asset: AssetMeta; width: number; height: number; upscaled: boolean }[]): string {
  const rows: (string | number)[][] = [['文件名', '标题', '提示词', '反向词', '画幅', '尺寸', '是否本机放大', '模型', '生成时间', '项目', '标签']];
  const projects = new Map(t2i.get().projects.map((p) => [p.id, p.name]));
  for (const it of items) {
    const a = it.asset;
    rows.push([
      it.name, a.title, a.params.prompt, a.params.negative,
      `${presetOf(a.params.presetId).name}（${ratioText(a.params.ratio)}）`,
      `${it.width}×${it.height}`, it.upscaled ? '是' : '否', a.model, timeText(a.createdAt),
      a.projectId ? projects.get(a.projectId) ?? '' : '', a.tags.join('、'),
    ]);
  }
  return toCsv(rows);
}

const STATUS_TEXT: Record<LedgerEntry['status'], string> = { ok: '成功', failed: '失败', cancelled: '取消' };

/** 流水表：每次尝试一行 */
export function ledgerCsv(entries: LedgerEntry[]): string {
  const rows: (string | number)[][] = [['时间', '状态', '档位', '点数', '模型', '服务商', '备用模型', '耗时（秒）', '错误码', '任务', '批次', '来源']];
  for (const e of entries) {
    rows.push([
      timeText(e.at), STATUS_TEXT[e.status] ?? e.status, TIER_LABEL[e.tier] ?? e.tier, e.units, e.model, e.provider,
      e.fallback ? '是' : '否', Math.round((e.ms || 0) / 100) / 10, e.errorCode ?? '', e.jobId, e.batchId, e.source === 'aigen' ? 'AI 生图' : e.source === 'mretouch' ? '模型修图' : '文生图',
    ]);
  }
  return toCsv(rows);
}

const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;

// ---------------------------------------------------------------------------
// 下载
// ---------------------------------------------------------------------------
/**
 * 下载：一张直接下，多张打 ZIP（超过 800 MB 分卷），opts.manifest 为真时附「清单.csv」。
 * 已瘦身的资产跳过并计入 skipped。完成后给这些资产写 downloadedAt，并把 opts 记进 prefs.exportOptions。
 * signal 中止时停在当前这张：已经打好的分卷照常下载，没处理的不计入任何一项。
 */
export async function downloadAssets(
  ids: Id[], opts: ExportOptions, onProgress?: (done: number, total: number) => void, signal?: AbortSignal,
): Promise<{ ok: number; failed: number; skipped: number }> {
  const byId = new Map(t2i.get().assets.map((a) => [a.id, a]));
  const all = ids.map((id) => byId.get(id)).filter((a): a is AssetMeta => !!a);
  const list = all.filter((a) => a.hasImage);
  const result = { ok: 0, failed: 0, skipped: all.length - list.length };
  const total = list.length;
  const delivered: Id[] = [];
  onProgress?.(0, total);

  const finish = async () => {
    if (delivered.length) {
      const at = Date.now();
      try {
        await patchAssets(delivered, { downloadedAt: at });
        const set = new Set(delivered);
        t2i.set((s) => ({ assets: s.assets.map((a) => (set.has(a.id) ? { ...a, downloadedAt: at } : a)) }));
      } catch (e) {
        console.warn('[文生图] 已下载标记没写上：', e);
      }
    }
    setPrefs({ exportOptions: opts });
    return result;
  };

  if (total === 1) {
    if (signal?.aborted) return finish();
    try {
      const out = await renderAsset(list[0]!, opts);
      downloadBlob(out.blob, out.name);
      delivered.push(list[0]!.id);
      result.ok = 1;
    } catch (e) {
      console.warn('[文生图] 导出失败：', e);
      result.failed = 1;
    }
    onProgress?.(1, 1);
    return finish();
  }

  const used = new Map<string, number>();
  const when = stamp();
  let volume: { name: string; blob: Blob }[] = [];
  let volumeItems: { name: string; asset: AssetMeta; width: number; height: number; upscaled: boolean }[] = [];
  let volumeBytes = 0;
  let volumeNo = 0;
  let split = false;

  const flush = async (last: boolean) => {
    if (!volume.length) return;
    volumeNo++;
    if (!last) split = true;
    const files = [...volume];
    if (opts.manifest) files.push({ name: '清单.csv', blob: new Blob([manifestCsv(volumeItems)], { type: 'text/csv;charset=utf-8' }) });
    const ids2 = volumeItems.map((x) => x.asset.id);
    try {
      const zip = await makeZip(files);
      downloadBlob(zip, `星绘出图-${when}${split ? `-卷${volumeNo}` : ''}.zip`);
      delivered.push(...ids2);
      result.ok += ids2.length;
    } catch (e) {
      // 打包失败：这一卷里的都算失败，后面的卷照常做
      console.warn('[文生图] 打包失败：', e);
      result.failed += ids2.length;
    }
    volume = []; volumeItems = []; volumeBytes = 0;
  };

  let done = 0;
  for (const asset of list) {
    if (signal?.aborted) break;
    try {
      const out = await renderAsset(asset, opts, used);
      if (volumeBytes + out.blob.size > VOLUME_BYTES && volume.length) await flush(false);
      volume.push({ name: out.name, blob: out.blob });
      volumeItems.push({ name: out.name, asset, width: out.width, height: out.height, upscaled: out.upscaled });
      volumeBytes += out.blob.size;
    } catch (e) {
      console.warn('[文生图] 导出失败：', asset.id, e);
      result.failed++;
    }
    onProgress?.(++done, total);
    // 让一帧出来，进度条能动，取消按钮能点
    await new Promise<void>((r) => setTimeout(r, 0));
  }
  await flush(true);
  return finish();
}

/** 流水导出成 CSV 并下载 */
export async function downloadLedgerCsv(from: number, to: number): Promise<void> {
  const entries = await ledgerBetween(from, to || Number.MAX_SAFE_INTEGER);
  downloadBlob(new Blob([ledgerCsv(entries)], { type: 'text/csv;charset=utf-8' }), `星绘用量流水-${stamp()}.csv`);
}
