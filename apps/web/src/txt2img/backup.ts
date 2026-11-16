// 备份导出与导入。
//
// 包里有什么：
//   manifest.json                    包的说明（版本、时间、第几卷、各类条数）
//   data/assets.json                 全部资产的元数据（每一卷都带全量，体积很小）
//   data/projects.json、templates.json、ledger.json、usage.json、prefs.json
//   images/<资产 id>.<png|jpg|webp>   底片（分卷时每卷只带一部分）
//   thumbs/<资产 id>.jpg              只给已瘦身的资产带（它们没有底片，缩略图没法重做）
//   refs/<参考图 id>.jpg              参考图，跟着引用它的资产走
// 有底片的资产不带缩略图，导入时从底片重做。
//
// 分卷：按元数据里记的字节数预先分好，每卷不超过 800 MB。每一卷都能单独导入——
// 只导入「图片文件就在这一卷里」的资产，别的卷里的等导入那一卷时再进来。
//
// 导入规则：按主键合并，已有的跳过，不覆盖本机现有的任何东西。
import type { AssetMeta, Id, LedgerEntry, LibPrefs, Project, UsageDay, UserTemplate } from './types';
import { t2i, reloadFromDb } from './state';
import {
  allAssets, allProjects, allTemplates, allUsageDays, bulkImport, dbErrorText, getImage, getRef, getThumb, isQuotaError,
  ledgerBetween, putAssetRaw, putRef, rebuildUsage,
} from './db';
import { imageSize, makeThumb } from './imaging';
import { makeZip, readZip } from './zip';
import { downloadBlob, VOLUME_BYTES } from './exporter';
import { ensureSeqAtLeast, writeLastBackup, writeLib } from './prefs';

export const BACKUP_APP = 'xinghui-txt2img';
export const BACKUP_VERSION = 1;

interface Manifest {
  app: string;
  kind: 'backup';
  version: number;
  createdAt: number;
  volume: number;
  volumes: number;
  counts: { assets: number; projects: number; templates: number; ledger: number };
}

const pad = (n: number) => String(n).padStart(2, '0');
const json = (v: unknown) => new Blob([JSON.stringify(v)], { type: 'application/json' });
const aborted = () => new DOMException('已取消', 'AbortError');

function extOf(blob: Blob): string {
  if (blob.type === 'image/jpeg') return 'jpg';
  if (blob.type === 'image/webp') return 'webp';
  return 'png';
}

/** 纯函数：按字节数把资产分卷，每卷不超过 limit（单张就超的自己占一卷） */
export function planVolumes(assets: Pick<AssetMeta, 'id' | 'bytes'>[], limit: number): Id[][] {
  const out: Id[][] = [[]];
  let size = 0;
  for (const a of assets) {
    const b = Math.max(0, a.bytes || 0);
    if (size + b > limit && out[out.length - 1]!.length) { out.push([]); size = 0; }
    out[out.length - 1]!.push(a.id);
    size += b;
  }
  return out;
}

/**
 * 备份：manifest.json、data/assets.json、projects.json、templates.json、ledger.json、usage.json、prefs.json，
 * images/<id>.png、refs/<id>.jpg。缩略图不带，导入时重做（已瘦身的资产例外，带缩略图）。超过 800 MB 分卷，每卷都能单独导入。
 * 文件名「星绘文生图备份-YYYYMMDD-HHmm[-卷N].zip」。
 * 返回 files 是下载了几个压缩包。signal 中止时抛 AbortError（DOMException），已经下载的分卷保留。
 */
export async function exportBackup(
  onProgress?: (done: number, total: number) => void, signal?: AbortSignal,
): Promise<{ files: number; bytes: number; assets: number }> {
  const [assets, projects, templates, ledger, usage] = await Promise.all([
    allAssets(), allProjects(), allTemplates(), ledgerBetween(0, Number.MAX_SAFE_INTEGER), allUsageDays(),
  ]);
  const s = t2i.get();
  const data: { name: string; blob: Blob }[] = [
    { name: 'data/assets.json', blob: json(assets) },
    { name: 'data/projects.json', blob: json(projects) },
    { name: 'data/templates.json', blob: json(templates) },
    { name: 'data/ledger.json', blob: json(ledger) },
    { name: 'data/usage.json', blob: json(usage) },
    { name: 'data/prefs.json', blob: json({ prefs: s.prefs, lib: s.lib, ui: s.ui }) },
  ];
  const plan = planVolumes(assets, VOLUME_BYTES);
  const byId = new Map(assets.map((a) => [a.id, a]));
  const createdAt = Date.now();
  const d = new Date(createdAt);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const total = assets.length;
  let done = 0, bytes = 0, files = 0;
  const refsDone = new Set<Id>();
  onProgress?.(0, total);

  for (let v = 0; v < plan.length; v++) {
    const manifest: Manifest = {
      app: BACKUP_APP, kind: 'backup', version: BACKUP_VERSION, createdAt, volume: v + 1, volumes: plan.length,
      counts: { assets: assets.length, projects: projects.length, templates: templates.length, ledger: ledger.length },
    };
    const list: { name: string; blob: Blob }[] = [{ name: 'manifest.json', blob: json(manifest) }, ...data];
    for (const id of plan[v]!) {
      if (signal?.aborted) throw aborted();
      const a = byId.get(id)!;
      const image = a.hasImage ? await getImage(id) : null;
      if (image) list.push({ name: `images/${id}.${extOf(image)}`, blob: image });
      else {
        // 已瘦身，或者底片意外读不到：带上缩略图，导入后至少还有参数和小图
        const thumb = await getThumb(id);
        if (thumb) list.push({ name: `thumbs/${id}.jpg`, blob: thumb });
      }
      const refId = a.params?.refId;
      if (refId && !refsDone.has(refId)) {
        refsDone.add(refId);
        const ref = await getRef(refId);
        if (ref) list.push({ name: `refs/${refId}.jpg`, blob: ref.blob });
      }
      onProgress?.(++done, total);
    }
    if (signal?.aborted) throw aborted();
    const zip = await makeZip(list);
    downloadBlob(zip, `星绘文生图备份-${stamp}${plan.length > 1 ? `-卷${v + 1}` : ''}.zip`);
    bytes += zip.size;
    files++;
    // 让一帧出来：进度条能动，多卷时浏览器来得及弹下一个下载
    await new Promise<void>((r) => setTimeout(r, plan.length > 1 ? 400 : 0));
  }
  writeLastBackup(createdAt);
  return { files, bytes, assets: assets.length };
}

// ---------------------------------------------------------------------------
// 导入
// ---------------------------------------------------------------------------
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;

/** 备份里的一条资产元数据：字段不全的补上，关键字段不对的丢掉（返回 null） */
export function saneAsset(raw: unknown): AssetMeta | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !ID_OK.test(raw.id)) return null;
  const p = raw.params;
  if (!isRec(p) || typeof p.prompt !== 'string') return null;
  const ratio = isRec(p.ratio) && num(p.ratio.w) > 0 && num(p.ratio.h) > 0 ? { w: num(p.ratio.w), h: num(p.ratio.h) } : null;
  const width = Math.round(num(raw.width)), height = Math.round(num(raw.height));
  if (!ratio || width <= 0 || height <= 0 || !(num(raw.createdAt) > 0)) return null;
  const tier = p.tier === '2k' || p.tier === '4k' ? p.tier : '1k';
  const src: Rec = isRec(p.source) ? p.source : {};
  const native = isRec(raw.native) ? raw.native : {};
  const refId = typeof p.refId === 'string' && ID_OK.test(p.refId) ? p.refId : null;
  return {
    id: raw.id,
    seq: Math.max(0, Math.round(num(raw.seq))),
    createdAt: num(raw.createdAt),
    batchId: str(raw.batchId),
    params: {
      prompt: p.prompt,
      negative: str(p.negative),
      presetId: str(p.presetId, '1:1'),
      ratio,
      tier,
      provider: typeof p.provider === 'string' && p.provider ? p.provider : null,
      refId,
      source: {
        templateId: typeof src.templateId === 'string' && src.templateId ? src.templateId : null,
        templateTitle: typeof src.templateTitle === 'string' && src.templateTitle ? src.templateTitle : null,
        body: str(src.body, p.prompt),
        varDefs: Array.isArray(src.varDefs)
          ? src.varDefs.filter((d): d is Rec => isRec(d) && typeof d.key === 'string').map((d) => {
            const def: AssetMeta['params']['source']['varDefs'][number] = { key: str(d.key), label: str(d.label, str(d.key)), default: str(d.default) };
            if (Array.isArray(d.options)) def.options = d.options.filter((o): o is string => typeof o === 'string');
            return def;
          })
          : [],
        vars: isRec(src.vars) ? Object.fromEntries(Object.entries(src.vars).filter((e): e is [string, string] => typeof e[1] === 'string')) : {},
        modifiers: Array.isArray(src.modifiers)
          ? src.modifiers.filter((m): m is Rec => isRec(m) && typeof m.text === 'string').map((m) => ({ label: str(m.label, str(m.text)), text: str(m.text) }))
          : [],
      },
    },
    title: str(raw.title, '未命名').slice(0, 80) || '未命名',
    note: str(raw.note).slice(0, 2000),
    width, height,
    native: { width: Math.round(num(native.width, width)), height: Math.round(num(native.height, height)) },
    model: str(raw.model),
    provider: str(raw.provider),
    fallback: raw.fallback === true,
    ms: Math.max(0, num(raw.ms)),
    bytes: Math.max(0, num(raw.bytes)),
    hasImage: raw.hasImage !== false,
    favorite: raw.favorite === 1 ? 1 : 0,
    projectId: typeof raw.projectId === 'string' && ID_OK.test(raw.projectId) ? raw.projectId : '',
    tags: Array.isArray(raw.tags) ? [...new Set(raw.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim().slice(0, 24)))] : [],
    trashedAt: Math.max(0, num(raw.trashedAt)),
    downloadedAt: Math.max(0, num(raw.downloadedAt)),
  };
}

function saneProject(raw: unknown): Project | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !ID_OK.test(raw.id) || typeof raw.name !== 'string' || !raw.name.trim()) return null;
  return { id: raw.id, name: raw.name.trim().slice(0, 40), note: str(raw.note).slice(0, 2000), createdAt: num(raw.createdAt, Date.now()) };
}

function saneTemplate(raw: unknown): UserTemplate | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !ID_OK.test(raw.id) || typeof raw.title !== 'string' || typeof raw.prompt !== 'string') return null;
  const ratios = ['1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9'] as const;
  const ratio = ratios.find((r) => r === raw.ratio) ?? '1:1';
  const tpl: UserTemplate = {
    id: raw.id, title: raw.title.slice(0, 60), use: str(raw.use).slice(0, 200), prompt: raw.prompt.slice(0, 8000), ratio,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string').slice(0, 12) : [],
    custom: true, createdAt: num(raw.createdAt, Date.now()), updatedAt: num(raw.updatedAt, Date.now()),
  };
  if (typeof raw.negative === 'string' && raw.negative) tpl.negative = raw.negative.slice(0, 2000);
  if (Array.isArray(raw.vars)) {
    tpl.vars = raw.vars.filter((d): d is Rec => isRec(d) && typeof d.key === 'string' && !!d.key).map((d) => {
      const def: NonNullable<UserTemplate['vars']>[number] = { key: str(d.key), label: str(d.label, str(d.key)), default: str(d.default) };
      if (Array.isArray(d.options)) def.options = d.options.filter((o): o is string => typeof o === 'string');
      return def;
    });
  }
  return tpl;
}

function saneLedger(raw: unknown): LedgerEntry | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !ID_OK.test(raw.id) || !(num(raw.at) > 0)) return null;
  const status = raw.status === 'ok' || raw.status === 'failed' || raw.status === 'cancelled' ? raw.status : null;
  if (!status) return null;
  return {
    id: raw.id, at: num(raw.at), jobId: str(raw.jobId), batchId: str(raw.batchId), status,
    tier: raw.tier === '2k' || raw.tier === '4k' ? raw.tier : '1k', units: Math.max(0, num(raw.units)),
    model: str(raw.model), provider: str(raw.provider), fallback: raw.fallback === true, ms: Math.max(0, num(raw.ms)),
    errorCode: typeof raw.errorCode === 'string' ? raw.errorCode : null,
    ...(raw.source === 'aigen' || raw.source === 'mretouch' ? { source: raw.source } : {}),
  };
}

function saneUsageDay(raw: unknown): UsageDay | null {
  if (!isRec(raw) || typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) return null;
  const t: Rec = isRec(raw.byTier) ? raw.byTier : {};
  return {
    day: raw.day, ok: Math.max(0, num(raw.ok)), failed: Math.max(0, num(raw.failed)), cancelled: Math.max(0, num(raw.cancelled)),
    units: Math.max(0, num(raw.units)), byTier: { '1k': Math.max(0, num(t['1k'])), '2k': Math.max(0, num(t['2k'])), '4k': Math.max(0, num(t['4k'])) },
    fallback: Math.max(0, num(raw.fallback)), msTotal: Math.max(0, num(raw.msTotal)),
  };
}

async function readJson(files: Map<string, Blob>, name: string): Promise<unknown[]> {
  const blob = files.get(name);
  if (!blob) return [];
  let v: unknown;
  try { v = JSON.parse(await blob.text()); } catch { throw new Error(`备份里的 ${name} 读不出来，文件可能已损坏。`); }
  return Array.isArray(v) ? v : [];
}

function sane<T>(rows: unknown[], fn: (raw: unknown) => T | null): T[] {
  const out: T[] = [];
  for (const r of rows) {
    const v = fn(r);
    if (v) out.push(v);
  }
  return out;
}

/** 把备份里的库偏好并进本机的：收藏、我的常用修饰词取并集，变量历史只补本机没有的 */
function mergeLib(mine: LibPrefs, raw: unknown): LibPrefs | null {
  if (!isRec(raw)) return null;
  const fav = Array.isArray(raw.fav) ? raw.fav.filter((x): x is string => typeof x === 'string' && !!x) : [];
  const mods = Array.isArray(raw.myModifiers) ? raw.myModifiers.filter((m): m is Rec => isRec(m) && typeof m.text === 'string' && !!(m.text as string).trim()) : [];
  const out: LibPrefs = {
    fav: [...new Set([...mine.fav, ...fav])].slice(0, 2000),
    recent: mine.recent,
    varHistory: { ...mine.varHistory },
    myModifiers: [...mine.myModifiers],
  };
  for (const m of mods) {
    const text = str(m.text);
    if (!out.myModifiers.some((x) => x.text === text)) out.myModifiers.push({ label: str(m.label, text.slice(0, 8)) || text.slice(0, 8), text });
  }
  if (isRec(raw.varHistory)) {
    for (const [k, v] of Object.entries(raw.varHistory)) {
      if (out.varHistory[k] || !Array.isArray(v)) continue;
      const list = v.filter((x): x is string => typeof x === 'string' && !!x).slice(0, 5);
      if (list.length) out.varHistory[k] = list;
    }
  }
  return out;
}

/**
 * 导入：按主键合并，已有的跳过。导入完刷新 t2i 里的资产、项目、模板、用量。
 * 返回：assets 新导入的张数；skipped 跳过的张数（本机已有的，加上图片文件不在这一卷里的）；projects、templates 新导入的条数。
 * 中途空间不足时停下并抛错，错误信息里写明已经导入了多少张（已导入的保留，再导一次会接着来）。
 */
export async function importBackup(
  file: Blob, onProgress?: (done: number, total: number) => void,
): Promise<{ assets: number; skipped: number; projects: number; templates: number }> {
  const entries = await readZip(file, { verify: true });
  const files = new Map(entries.map((e) => [e.name, e.blob]));
  const manifestBlob = files.get('manifest.json');
  if (!manifestBlob) throw new Error('这不是星绘文生图的备份包（里面没有 manifest.json）。');
  let manifest: Partial<Manifest>;
  try { manifest = JSON.parse(await manifestBlob.text()) as Partial<Manifest>; } catch { throw new Error('备份包的说明文件读不出来，文件可能已损坏。'); }
  if (manifest.app !== BACKUP_APP || manifest.kind !== 'backup') throw new Error('这不是星绘文生图的备份包。');
  if (typeof manifest.version !== 'number' || manifest.version > BACKUP_VERSION) throw new Error('这个备份是更新版本的星绘导出的，请先把星绘更新到最新再导入。');

  const assets = sane(await readJson(files, 'data/assets.json'), saneAsset);
  const projectsIn = sane(await readJson(files, 'data/projects.json'), saneProject);
  const templatesIn = sane(await readJson(files, 'data/templates.json'), saneTemplate);
  const ledgerIn = sane(await readJson(files, 'data/ledger.json'), saneLedger);
  const usageIn = sane(await readJson(files, 'data/usage.json'), saneUsageDay);

  const result = { assets: 0, skipped: 0, projects: 0, templates: 0 };
  try {
    result.projects = await bulkImport('projects', projectsIn);
    result.templates = await bulkImport('templates', templatesIn);
    const ledgerAdded = await bulkImport('ledger', ledgerIn);
    // 每日汇总以流水为准重算；备份里没有流水时才直接用它带的汇总
    if (ledgerAdded > 0) await rebuildUsage();
    else if (!ledgerIn.length) await bulkImport('usage', usageIn);
  } catch (e) {
    throw new Error(`导入没成功：${dbErrorText(e)}`);
  }

  // 图片文件按资产 id 找：images/<id>.<ext>、thumbs/<id>.jpg
  const imageOf = new Map<string, Blob>();
  const thumbOf = new Map<string, Blob>();
  const refOf = new Map<string, Blob>();
  for (const [name, blob] of files) {
    const m = /^(images|thumbs|refs)\/([A-Za-z0-9_-]{1,64})\.[a-z0-9]+$/.exec(name);
    if (!m) continue;
    (m[1] === 'images' ? imageOf : m[1] === 'thumbs' ? thumbOf : refOf).set(m[2]!, blob);
  }

  const have = new Set((await allAssets()).map((a) => a.id));
  const projectIds = new Set((await allProjects()).map((p) => p.id));
  const total = assets.length;
  let done = 0, maxSeq = 0;
  onProgress?.(0, total);
  try {
    for (const raw of assets) {
      const image = imageOf.get(raw.id) ?? null;
      const thumbIn = thumbOf.get(raw.id) ?? null;
      if (have.has(raw.id) || (!image && !thumbIn)) {
        // 本机已有，或者这张的图片在别的分卷里
        result.skipped++;
        onProgress?.(++done, total);
        continue;
      }
      const meta: AssetMeta = { ...raw, projectId: raw.projectId && projectIds.has(raw.projectId) ? raw.projectId : '' };
      let thumb: Blob | null = thumbIn;
      if (image) {
        try {
          thumb = await makeThumb(image);
          const size = await imageSize(image);
          meta.width = size.width; meta.height = size.height;
        } catch {
          // 底片解不开：这张不要了，免得库里躺一张打不开的图
          result.skipped++;
          onProgress?.(++done, total);
          continue;
        }
      }
      meta.hasImage = !!image;
      meta.bytes = (image?.size ?? 0) + (thumb?.size ?? 0);
      // 参考图先进，再进资产：顺序反了的话，中途失败会留下指着空参考图的资产
      const refId = meta.params.refId;
      if (refId) {
        const refBlob = refOf.get(refId);
        if (refBlob && !(await getRef(refId))) {
          try {
            const size = await imageSize(refBlob);
            await putRef(refId, refBlob, size.width, size.height);
          } catch (e) {
            if (isQuotaError(e)) throw e;
            meta.params = { ...meta.params, refId: null };
          }
        } else if (!refBlob && !(await getRef(refId))) meta.params = { ...meta.params, refId: null };
      }
      await putAssetRaw(meta, image, thumb);
      have.add(meta.id);
      maxSeq = Math.max(maxSeq, meta.seq);
      result.assets++;
      onProgress?.(++done, total);
    }
  } catch (e) {
    ensureSeqAtLeast(maxSeq);
    await reloadFromDb().catch(() => { /* 刷新失败不盖住真正的原因 */ });
    if (isQuotaError(e)) throw new Error(`空间不足，导入了 ${result.assets} 张后停下了。先清理空间，再导入一次会接着来。`);
    throw new Error(`导入了 ${result.assets} 张后出错：${dbErrorText(e)}`);
  }

  // 库偏好：收藏和我的常用修饰词并进来；设置（并发数、导出选项等）不动本机的
  const prefsBlob = files.get('data/prefs.json');
  if (prefsBlob) {
    try {
      const parsed = JSON.parse(await prefsBlob.text()) as { lib?: unknown };
      const lib = mergeLib(t2i.get().lib, parsed.lib);
      if (lib) { t2i.set({ lib }); writeLib(lib); }
    } catch { /* 偏好读不出来不影响资产 */ }
  }

  ensureSeqAtLeast(maxSeq);
  await reloadFromDb();
  return result;
}
