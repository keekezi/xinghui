// 本机资产库：IndexedDB（库名 xinghui-txt2img），打不开时退到内存实现，两种实现的函数签名相同。
//
// 八个对象仓库：assets（元数据）、images（底片）、thumbs（缩略图）、refs（参考图）、projects、templates、ledger（流水）、usage（每日汇总）。
// 约定：
//   - 一张图入库是一个事务，同时写 assets、images、thumbs；流水和日汇总是另一个事务。
//   - 事务失败一律向上抛：配额不足抛浏览器原样的 DOMException（name 为 QuotaExceededError，用 isQuotaError 判断），
//     其余包成带中文说明的 Error。没有任何一处吞掉写入错误。
//   - 另一个标签页升级了库（versionchange）时关库让路，之后的读写抛「请刷新」的错误，并通过 onDbEvent 通知界面。
//   - 浏览器把库关掉（比如用户清了本站数据）时下次读写自动重开，并通知界面。
import type { AssetMeta, Id, LedgerEntry, Project, UsageDay, UserTemplate } from './types';
import { addEntry, dayKeyOf, daysFromLedger, emptyDay } from './usage';

export const DB_NAME = 'xinghui-txt2img';
export const DB_VERSION = 1;

// ---------------------------------------------------------------------------
// 按账号分库：账号系统开着且登录了，库名是 DB_NAME + '-u' + 用户 id；没登录或账号系统关着用 DB_NAME（老库）
// ---------------------------------------------------------------------------
let ownerId: number | null = null;
let ownerGate: Promise<unknown> | null = null;
/** 当前用的库名 */
export function dbName(): string { return ownerId === null ? DB_NAME : `${DB_NAME}-u${ownerId}`; }
/**
 * 开库前先等这个（账号模块问清楚是谁登录了再开，免得先开了公共库又换）。最多等 6 秒，等不到照常开。
 * 没有账号模块的页面（单测）不调它，开库不等。
 */
export function holdDbOwner(p: Promise<unknown>): void {
  ownerGate = Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(r, 6000))]);
}

type StoreName = 'assets' | 'images' | 'thumbs' | 'refs' | 'projects' | 'templates' | 'ledger' | 'usage';
type BulkStore = 'assets' | 'projects' | 'templates' | 'ledger' | 'usage';
interface BlobRow { id: Id; blob: Blob }
interface RefRow { id: Id; blob: Blob; width: number; height: number }

export interface DbEvent {
  /** versionchange 别的标签页升级了库；closed 浏览器把库关了；fallback 打不开库，已改用内存 */
  type: 'versionchange' | 'closed' | 'fallback';
  /** 给人看的说明 */
  message: string;
}

// ---------------------------------------------------------------------------
// 主键与错误
// ---------------------------------------------------------------------------
let lastIdMs = 0;
/** 主键：36 进制毫秒时间戳（9 位）+ 6 位随机，字典序近似时间序。不依赖 crypto.subtle */
export function newId(): Id {
  // 同一毫秒里连着要多个时把时间往后拨一格，保证先要的排在前面
  lastIdMs = Math.max(Date.now(), lastIdMs + 1);
  let rand = '';
  const buf = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(buf);
  else for (let i = 0; i < 6; i++) buf[i] = Math.floor(Math.random() * 256);
  for (let i = 0; i < 6; i++) rand += (buf[i]! % 36).toString(36);
  return lastIdMs.toString(36).padStart(9, '0') + rand;
}

/** 是不是「空间不足」 */
export function isQuotaError(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const x = e as { name?: string; code?: number };
  return x.name === 'QuotaExceededError' || x.name === 'NS_ERROR_DOM_QUOTA_REACHED' || x.code === 22;
}

/** 库的错误变成给人看的话 */
export function dbErrorText(e: unknown): string {
  if (isQuotaError(e)) return '浏览器给本站的存储空间不够了。先下载需要的图，再到「存储」里清理。';
  if (e instanceof Error && e.message) return e.message;
  return '本机资产库读写出错。';
}

const UPGRADED_TEXT = '星绘已在另一个标签页里更新，本页的资产库已停用。请刷新本页后继续。';

function wrapError(e: unknown, doing: string): unknown {
  if (isQuotaError(e)) return e;                       // 原样抛，调用方按 name 判断
  if (e instanceof Error && e.message.startsWith('星绘')) return e;
  const name = (e as { name?: string } | null)?.name ?? '';
  const detail = (e as { message?: string } | null)?.message ?? '';
  const err = new Error(`${doing}失败：${detail || name || '浏览器没有给出原因'}`);
  (err as Error & { cause?: unknown }).cause = e;
  return err;
}

// ---------------------------------------------------------------------------
// 两种实现共用的接口
// ---------------------------------------------------------------------------
interface Backend {
  allAssets(): Promise<AssetMeta[]>;
  getAssetMetas(ids: Id[]): Promise<AssetMeta[]>;
  putAssetRaw(meta: AssetMeta, image: Blob | null, thumb: Blob | null): Promise<void>;
  patchAssets(ids: Id[], patch: Partial<AssetMeta>): Promise<void>;
  putAssetMetas(rows: AssetMeta[]): Promise<void>;
  deleteAssets(ids: Id[]): Promise<void>;
  dropImages(ids: Id[]): Promise<void>;
  getBlob(store: 'images' | 'thumbs', id: Id): Promise<Blob | null>;
  putRef(row: RefRow): Promise<void>;
  getRef(id: Id): Promise<RefRow | null>;
  all<T>(store: 'projects' | 'templates' | 'usage'): Promise<T[]>;
  put(store: 'projects' | 'templates', row: { id: string }): Promise<void>;
  del(store: 'projects' | 'templates', id: string): Promise<void>;
  appendLedger(e: LedgerEntry): Promise<UsageDay>;
  ledgerBetween(from: number, to: number): Promise<LedgerEntry[]>;
  bulkImport(store: BulkStore, rows: unknown[]): Promise<number>;
  rebuildUsage(): Promise<UsageDay[]>;
}

const keyOf = (store: BulkStore) => (store === 'usage' ? 'day' : 'id');
const byCreatedDesc = (a: AssetMeta, b: AssetMeta) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function validKey(store: BulkStore, row: unknown): string | null {
  if (typeof row !== 'object' || row === null) return null;
  const k = (row as Record<string, unknown>)[keyOf(store)];
  return typeof k === 'string' && k ? k : null;
}

// ---------------------------------------------------------------------------
// 内存实现：隐私模式、库被占用、浏览器不支持时用。数据关页面就没了
// ---------------------------------------------------------------------------
function memoryBackend(): Backend {
  const m = {
    assets: new Map<string, AssetMeta>(), images: new Map<string, Blob>(), thumbs: new Map<string, Blob>(), refs: new Map<string, RefRow>(),
    projects: new Map<string, { id: string }>(), templates: new Map<string, { id: string }>(),
    ledger: new Map<string, LedgerEntry>(), usage: new Map<string, UsageDay>(),
  };
  const dropOrphanRefs = (refIds: Set<string>) => {
    for (const r of refIds) {
      let used = false;
      for (const a of m.assets.values()) if (a.params?.refId === r) { used = true; break; }
      if (!used) m.refs.delete(r);
    }
  };
  return {
    async allAssets() { return [...m.assets.values()].sort(byCreatedDesc); },
    async getAssetMetas(ids) { return ids.map((id) => m.assets.get(id)).filter((a): a is AssetMeta => !!a); },
    async putAssetRaw(meta, image, thumb) {
      m.assets.set(meta.id, meta);
      if (image) m.images.set(meta.id, image);
      if (thumb) m.thumbs.set(meta.id, thumb);
    },
    async patchAssets(ids, patch) {
      for (const id of ids) {
        const row = m.assets.get(id);
        if (row) m.assets.set(id, { ...row, ...patch, id });
      }
    },
    async putAssetMetas(rows) { for (const r of rows) if (m.assets.has(r.id)) m.assets.set(r.id, r); },
    async deleteAssets(ids) {
      const refIds = new Set<string>();
      for (const id of ids) {
        const refId = m.assets.get(id)?.params?.refId;
        if (refId) refIds.add(refId);
        m.assets.delete(id); m.images.delete(id); m.thumbs.delete(id);
      }
      dropOrphanRefs(refIds);
    },
    async dropImages(ids) {
      for (const id of ids) {
        m.images.delete(id);
        const row = m.assets.get(id);
        if (row) m.assets.set(id, { ...row, hasImage: false, bytes: m.thumbs.get(id)?.size ?? 0 });
      }
    },
    async getBlob(store, id) { return m[store].get(id) ?? null; },
    async putRef(row) { m.refs.set(row.id, row); },
    async getRef(id) { return m.refs.get(id) ?? null; },
    async all<T>(store: 'projects' | 'templates' | 'usage') {
      const rows = [...m[store].values()] as unknown as T[];
      if (store === 'usage') (rows as unknown as UsageDay[]).sort((a, b) => (a.day < b.day ? -1 : 1));
      return rows;
    },
    async put(store, row) { m[store].set(row.id, row); },
    async del(store, id) { m[store].delete(id); },
    async appendLedger(e) {
      const key = dayKeyOf(e.at);
      if (m.ledger.has(e.id)) return m.usage.get(key) ?? emptyDay(key);   // 这条已经记过：不重复计数
      m.ledger.set(e.id, e);
      const day = addEntry(m.usage.get(key) ?? emptyDay(key), e);
      m.usage.set(key, day);
      return day;
    },
    async ledgerBetween(from, to) {
      return [...m.ledger.values()].filter((e) => e.at >= from && e.at <= to).sort((a, b) => a.at - b.at);
    },
    async bulkImport(store, rows) {
      let n = 0;
      const map = m[store] as Map<string, unknown>;
      for (const row of rows) {
        const k = validKey(store, row);
        if (!k || map.has(k)) continue;
        map.set(k, row);
        n++;
      }
      return n;
    },
    async rebuildUsage() {
      if (m.ledger.size) {
        m.usage.clear();
        for (const d of daysFromLedger([...m.ledger.values()])) m.usage.set(d.day, d);
      }
      return [...m.usage.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
    },
  };
}

// ---------------------------------------------------------------------------
// IndexedDB 实现
// ---------------------------------------------------------------------------
/** 建库与升级。每一版的改动写在自己的 if 里，旧库从哪一版升上来都能走到最新 */
function migrate(db: IDBDatabase, oldVersion: number) {
  if (oldVersion < 1) {
    const assets = db.createObjectStore('assets', { keyPath: 'id' });
    assets.createIndex('createdAt', 'createdAt');
    assets.createIndex('projectId', 'projectId');
    assets.createIndex('batchId', 'batchId');
    assets.createIndex('refId', 'params.refId');       // 没用参考图的（null）不进索引
    assets.createIndex('trashedAt', 'trashedAt');
    assets.createIndex('tags', 'tags', { multiEntry: true });
    db.createObjectStore('images', { keyPath: 'id' });
    db.createObjectStore('thumbs', { keyPath: 'id' });
    db.createObjectStore('refs', { keyPath: 'id' });
    db.createObjectStore('projects', { keyPath: 'id' });
    db.createObjectStore('templates', { keyPath: 'id' });
    db.createObjectStore('ledger', { keyPath: 'id' }).createIndex('at', 'at');
    db.createObjectStore('usage', { keyPath: 'day' });
  }
  // 以后加版本：if (oldVersion < 2) { … }，同时把 DB_VERSION 加一
}

function idbBackend(getDb: () => Promise<IDBDatabase>): Backend {
  /**
   * 跑一个事务。work 里只管发请求、用 done 交出结果；事务提交后才 resolve，
   * 中止（含配额不足）时 reject，所以调用方拿到成功就一定已经落盘。
   */
  async function run<T>(stores: StoreName[], mode: IDBTransactionMode, doing: string, work: (t: IDBTransaction, done: (v: T) => void) => void): Promise<T> {
    const db = await getDb();
    return new Promise<T>((resolve, reject) => {
      let t: IDBTransaction;
      try { t = db.transaction(stores, mode); } catch (e) { reject(wrapError(e, doing)); return; }
      let result: T | undefined;
      let failure: unknown = null;
      t.oncomplete = () => resolve(result as T);
      t.onabort = () => reject(wrapError(failure ?? t.error, doing));
      t.onerror = (ev) => { if (!failure) failure = (ev.target as IDBRequest | null)?.error ?? t.error; };
      try {
        work(t, (v) => { result = v; });
      } catch (e) {
        failure = e;
        try { t.abort(); } catch { reject(wrapError(e, doing)); }
      }
    });
  }

  return {
    allAssets: () => run<AssetMeta[]>(['assets'], 'readonly', '读取资产', (t, done) => {
      const r = t.objectStore('assets').getAll();
      r.onsuccess = () => done((r.result as AssetMeta[]).sort(byCreatedDesc));
    }),
    getAssetMetas: (ids) => run<AssetMeta[]>(['assets'], 'readonly', '读取资产', (t, done) => {
      const out: AssetMeta[] = [];
      done(out);
      const s = t.objectStore('assets');
      for (const id of ids) {
        const r = s.get(id);
        r.onsuccess = () => { if (r.result) out.push(r.result as AssetMeta); };
      }
    }),
    putAssetRaw: (meta, image, thumb) => run<void>(['assets', 'images', 'thumbs'], 'readwrite', '保存图片', (t) => {
      t.objectStore('assets').put(meta);
      if (image) t.objectStore('images').put({ id: meta.id, blob: image } satisfies BlobRow);
      if (thumb) t.objectStore('thumbs').put({ id: meta.id, blob: thumb } satisfies BlobRow);
    }),
    patchAssets: (ids, patch) => run<void>(['assets'], 'readwrite', '修改资产', (t) => {
      const s = t.objectStore('assets');
      for (const id of ids) {
        const r = s.get(id);
        r.onsuccess = () => { if (r.result) s.put({ ...(r.result as AssetMeta), ...patch, id }); };
      }
    }),
    putAssetMetas: (rows) => run<void>(['assets'], 'readwrite', '修改资产', (t) => {
      const s = t.objectStore('assets');
      for (const row of rows) {
        const r = s.getKey(row.id);
        r.onsuccess = () => { if (r.result !== undefined) s.put(row); };   // 已经被删掉的不写回去
      }
    }),
    deleteAssets: (ids) => run<void>(['assets', 'images', 'thumbs', 'refs'], 'readwrite', '删除资产', (t) => {
      const assets = t.objectStore('assets');
      const refIds = new Set<string>();
      let pending = ids.length;
      const afterDeletes = () => {
        // 同一事务里请求按发出的顺序执行，这里的 count 看到的已经是删完之后的样子
        const idx = assets.index('refId');
        for (const refId of refIds) {
          const c = idx.count(IDBKeyRange.only(refId));
          c.onsuccess = () => { if (c.result === 0) t.objectStore('refs').delete(refId); };
        }
      };
      for (const id of ids) {
        const r = assets.get(id);
        r.onsuccess = () => {
          const refId = (r.result as AssetMeta | undefined)?.params?.refId;
          if (refId) refIds.add(refId);
          assets.delete(id);
          t.objectStore('images').delete(id);
          t.objectStore('thumbs').delete(id);
          if (--pending === 0) afterDeletes();
        };
      }
    }),
    dropImages: (ids) => run<void>(['assets', 'images', 'thumbs'], 'readwrite', '瘦身', (t) => {
      const assets = t.objectStore('assets');
      for (const id of ids) {
        t.objectStore('images').delete(id);
        const th = t.objectStore('thumbs').get(id);
        th.onsuccess = () => {
          const size = (th.result as BlobRow | undefined)?.blob?.size ?? 0;
          const r = assets.get(id);
          r.onsuccess = () => { if (r.result) assets.put({ ...(r.result as AssetMeta), hasImage: false, bytes: size }); };
        };
      }
    }),
    getBlob: (store, id) => run<Blob | null>([store], 'readonly', '读取图片', (t, done) => {
      done(null);
      const r = t.objectStore(store).get(id);
      r.onsuccess = () => done((r.result as BlobRow | undefined)?.blob ?? null);
    }),
    putRef: (row) => run<void>(['refs'], 'readwrite', '保存参考图', (t) => { t.objectStore('refs').put(row); }),
    getRef: (id) => run<RefRow | null>(['refs'], 'readonly', '读取参考图', (t, done) => {
      done(null);
      const r = t.objectStore('refs').get(id);
      r.onsuccess = () => done((r.result as RefRow | undefined) ?? null);
    }),
    all: <T,>(store: 'projects' | 'templates' | 'usage') => run<T[]>([store], 'readonly', '读取数据', (t, done) => {
      const r = t.objectStore(store).getAll();
      r.onsuccess = () => done(r.result as T[]);
    }),
    put: (store, row) => run<void>([store], 'readwrite', '保存', (t) => { t.objectStore(store).put(row); }),
    del: (store, id) => run<void>([store], 'readwrite', '删除', (t) => { t.objectStore(store).delete(id); }),
    appendLedger: (e) => run<UsageDay>(['ledger', 'usage'], 'readwrite', '记用量', (t, done) => {
      const ledger = t.objectStore('ledger');
      const key = dayKeyOf(e.at);
      const usage = t.objectStore('usage');
      const had = ledger.getKey(e.id);
      had.onsuccess = () => {
        const r = usage.get(key);
        r.onsuccess = () => {
          const cur = (r.result as UsageDay | undefined) ?? emptyDay(key);
          // 同一条流水重写（补写时可能发生）不重复计数
          if (had.result !== undefined) { done(cur); return; }
          const day = addEntry(cur, e);
          ledger.put(e);
          usage.put(day);
          done(day);
        };
      };
    }),
    ledgerBetween: (from, to) => {
      if (!(from <= to)) return Promise.resolve([]);
      return run<LedgerEntry[]>(['ledger'], 'readonly', '读取流水', (t, done) => {
        const r = t.objectStore('ledger').index('at').getAll(IDBKeyRange.bound(from, to));
        r.onsuccess = () => done(r.result as LedgerEntry[]);
      });
    },
    bulkImport: (store, rows) => run<number>([store], 'readwrite', '导入', (t, done) => {
      let n = 0;
      done(0);
      const s = t.objectStore(store);
      for (const row of rows) {
        const k = validKey(store, row);
        if (!k) continue;
        // 先看主键在不在，在就跳过：不用 add 报错的办法，免得一条冲突中止整个事务
        const r = s.getKey(k);
        r.onsuccess = () => {
          if (r.result !== undefined) return;
          const w = s.add(row);
          w.onsuccess = () => done(++n);
        };
      }
    }),
    rebuildUsage: () => run<UsageDay[]>(['ledger', 'usage'], 'readwrite', '重算用量', (t, done) => {
      const usage = t.objectStore('usage');
      const r = t.objectStore('ledger').getAll();
      r.onsuccess = () => {
        const entries = r.result as LedgerEntry[];
        if (!entries.length) {
          const all = usage.getAll();
          all.onsuccess = () => done(all.result as UsageDay[]);
          return;
        }
        const days = daysFromLedger(entries);
        usage.clear();
        for (const d of days) usage.put(d);
        done(days);
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 打开与生命周期
// ---------------------------------------------------------------------------
let mode: 'idb' | 'memory' | null = null;
let backend: Backend | null = null;
let conn: IDBDatabase | null = null;
let opening: Promise<'idb' | 'memory'> | null = null;
let reopening: Promise<IDBDatabase> | null = null;
let upgradedElsewhere = false;
let fallbackReason = '';

/**
 * 换库主人（登录、退出、换账号）。主人变了返回 true：关掉当前连接，下一次读写按新库名重开。
 * 调用方随后应 openDb() 并重新读资产列表。
 */
let ownerGen = 0;
export function setDbOwner(id: number | null): boolean {
  if (id === ownerId) return false;
  ownerId = id;
  ownerGen++;
  const db = conn;
  conn = null;
  backend = null;
  mode = null;
  opening = null;
  reopening = null;
  upgradedElsewhere = false;
  fallbackReason = '';
  if (db) {
    db.onclose = null;
    db.onversionchange = null;
    try { db.close(); } catch { /* 已经关了 */ }
  }
  return true;
}
const listeners = new Set<(e: DbEvent) => void>();

function emit(e: DbEvent) {
  for (const l of listeners) {
    try { l(e); } catch { /* 监听方出错不影响库 */ }
  }
}

/** 订阅库的状态变化（别的标签页升级、被浏览器关闭、退到内存）。返回取消订阅的函数 */
export function onDbEvent(cb: (e: DbEvent) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** 现在用的是哪种实现；内存模式时 reason 说明为什么 */
export function dbInfo(): { mode: 'idb' | 'memory' | null; reason: string } {
  return { mode, reason: fallbackReason };
}

/** 等多久还打不开就放弃：有的浏览器在隐私模式下 open 既不成功也不报错 */
const OPEN_TIMEOUT_MS = 8000;
/** 被别的标签页挡住（它开着旧版本不放）时等多久 */
const BLOCKED_TIMEOUT_MS = 5000;

function openConnection(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('这个浏览器没有提供本机数据库')); return; }
    let settled = false;
    let req: IDBOpenDBRequest;
    const fail = (why: string) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(why)); } };
    let timer = setTimeout(() => fail('浏览器迟迟不让打开本机数据库（多见于隐私模式）'), OPEN_TIMEOUT_MS);
    try { req = indexedDB.open(dbName(), DB_VERSION); } catch (e) { fail(e instanceof Error && e.message ? e.message : '浏览器不让打开本机数据库'); return; }
    req.onupgradeneeded = (ev) => {
      try { migrate(req.result, ev.oldVersion); } catch (e) {
        try { req.transaction?.abort(); } catch { /* 已经中止 */ }
        fail(`升级本机数据库失败：${e instanceof Error ? e.message : String(e)}`);
      }
    };
    req.onblocked = () => {
      // 另一个标签页开着旧版本，没有让路。再等一会儿，等不到就先用内存
      clearTimeout(timer);
      timer = setTimeout(() => fail('另一个标签页开着旧版本的星绘，占着资产库。关掉那个标签页再刷新本页'), BLOCKED_TIMEOUT_MS);
    };
    req.onerror = (ev) => {
      ev.preventDefault();
      const name = req.error?.name ?? '';
      if (name === 'VersionError') fail('本机的资产库是更新版本的星绘建的，这个版本读不了。请刷新页面拿到最新版本');
      else fail(req.error?.message || name || '浏览器不让打开本机数据库（多见于隐私模式）');
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) { db.close(); return; }                // 已经超时放弃了，迟到的连接关掉
      settled = true;
      clearTimeout(timer);
      db.onversionchange = () => {
        // 别的标签页要升级或删库：立刻让路，不然对方会一直被挡住
        db.close();
        if (conn === db) conn = null;
        upgradedElsewhere = true;
        emit({ type: 'versionchange', message: UPGRADED_TEXT });
      };
      db.onclose = () => {
        if (conn === db) conn = null;
        emit({ type: 'closed', message: '浏览器关闭了本站的资产库（可能是清理了本站数据）。已出的图请尽快下载，刷新页面后重新载入。' });
      };
      resolve(db);
    };
  });
}

async function currentDb(): Promise<IDBDatabase> {
  if (upgradedElsewhere) throw new Error(UPGRADED_TEXT);
  if (conn) return conn;
  // 库被浏览器关过：重开一次。开不了就把原因抛给这次操作
  reopening ??= openConnection()
    .then((db) => { conn = db; return db; })
    .catch((e) => { throw new Error(`星绘的资产库打不开了：${e instanceof Error ? e.message : String(e)}。已出的图请先下载，再刷新页面。`); })
    .finally(() => { reopening = null; });
  return reopening;
}

/** 打开库。失败时内部切到内存实现并返回 'memory'。之后的函数两种实现签名相同。重复调用返回同一个结果 */
export function openDb(): Promise<'idb' | 'memory'> {
  if (opening) return opening;
  const gate = ownerGate;
  const gen = ownerGen;
  const p: Promise<'idb' | 'memory'> = (gate ? gate.then(() => openConnection()) : openConnection()).then(
    (db) => {
      // 开库途中换了主人：这条连接是旧库的，关掉按新主人重开
      if (gen !== ownerGen) { db.close(); return openDb(); }
      conn = db;
      backend = idbBackend(currentDb);
      mode = 'idb';
      return mode;
    },
    (e) => {
      if (gen !== ownerGen) return openDb();
      fallbackReason = e instanceof Error ? e.message : String(e);
      backend = memoryBackend();
      mode = 'memory';
      emit({ type: 'fallback', message: `资产库打不开（${fallbackReason}），这次的图只留在内存里，关页面后不保留，请及时下载。` });
      return mode;
    },
  );
  opening = p;
  return p;
}

async function be(): Promise<Backend> {
  if (!backend) await openDb();
  return backend!;
}

// ---------------------------------------------------------------------------
// 对外函数
// ---------------------------------------------------------------------------
/** 全部资产（含回收站），createdAt 降序 */
export async function allAssets(): Promise<AssetMeta[]> { return (await be()).allAssets(); }
/** 按 id 取元数据，不存在的跳过 */
export async function getAssetMetas(ids: Id[]): Promise<AssetMeta[]> { return ids.length ? (await be()).getAssetMetas(ids) : []; }
/** 一个事务写元数据、底片、缩略图。配额不足时抛 DOMException（name 为 QuotaExceededError） */
export async function putAsset(meta: AssetMeta, image: Blob, thumb: Blob): Promise<void> { return (await be()).putAssetRaw(meta, image, thumb); }
/** 同 putAsset，但底片或缩略图可以没有（导入已瘦身的资产时只有缩略图） */
export async function putAssetRaw(meta: AssetMeta, image: Blob | null, thumb: Blob | null): Promise<void> { return (await be()).putAssetRaw(meta, image, thumb); }
/** 给一批资产打同一个补丁。不存在的 id 跳过 */
export async function patchAssets(ids: Id[], patch: Partial<AssetMeta>): Promise<void> { if (ids.length) await (await be()).patchAssets(ids, patch); }
/** 整条覆盖一批元数据（各条改得不一样时用，一个事务）。库里已经没有的不写回去 */
export async function putAssetMetas(rows: AssetMeta[]): Promise<void> { if (rows.length) await (await be()).putAssetMetas(rows); }
/** 彻底删除：元数据、底片、缩略图，并清掉没人引用的参考图 */
export async function deleteAssets(ids: Id[]): Promise<void> { if (ids.length) await (await be()).deleteAssets(ids); }
/** 只删底片（瘦身）。同一事务里把元数据标成 hasImage: false、bytes 改成缩略图大小 */
export async function dropImages(ids: Id[]): Promise<void> { if (ids.length) await (await be()).dropImages(ids); }
export async function getImage(id: Id): Promise<Blob | null> { return (await be()).getBlob('images', id); }
export async function getThumb(id: Id): Promise<Blob | null> { return (await be()).getBlob('thumbs', id); }

export async function putRef(id: Id, blob: Blob, width: number, height: number): Promise<void> { return (await be()).putRef({ id, blob, width, height }); }
export async function getRef(id: Id): Promise<{ blob: Blob; width: number; height: number } | null> {
  const row = await (await be()).getRef(id);
  return row ? { blob: row.blob, width: row.width, height: row.height } : null;
}

export async function allProjects(): Promise<Project[]> {
  return (await (await be()).all<Project>('projects')).sort((a, b) => a.createdAt - b.createdAt);
}
export async function putProject(p: Project): Promise<void> { return (await be()).put('projects', p); }
export async function deleteProject(id: Id): Promise<void> { return (await be()).del('projects', id); }

export async function allTemplates(): Promise<UserTemplate[]> {
  return (await (await be()).all<UserTemplate>('templates')).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}
export async function putTemplate(t: UserTemplate): Promise<void> { return (await be()).put('templates', t); }
export async function deleteTemplate(id: string): Promise<void> { return (await be()).del('templates', id); }

/** 一个事务：追加流水并更新当天汇总，返回更新后的当天汇总 */
export async function appendLedger(e: LedgerEntry): Promise<UsageDay> { return (await be()).appendLedger(e); }
/** at 在 [from, to] 之间的流水，旧的在前 */
export async function ledgerBetween(from: number, to: number): Promise<LedgerEntry[]> { return (await be()).ledgerBetween(from, to); }
/** 每日汇总，旧的在前 */
export async function allUsageDays(): Promise<UsageDay[]> { return (await be()).all<UsageDay>('usage'); }
/** 备份导入用：整批写入，已有主键的跳过，返回实际写入条数 */
export async function bulkImport(store: BulkStore, rows: unknown[]): Promise<number> { return rows.length ? (await be()).bulkImport(store, rows) : 0; }
/** 按全部流水重算每日汇总（导入流水之后调）。库里没有流水时不动现有汇总 */
export async function rebuildUsage(): Promise<UsageDay[]> { return (await be()).rebuildUsage(); }
