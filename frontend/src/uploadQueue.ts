import { api, ApiError, errorText, uploadAsset } from './api';
import { sha256, transfer, type Receipt } from './resumableUpload';
import type { Asset } from './types';

type Phase = 'waiting' | 'checking' | 'sending' | 'confirming' | 'paused' | 'done';
export interface QueueRow extends Receipt {
  phase: Phase; note: string; updated: number; inFlight?: number; asset?: Asset;
}
const day = 24 * 60 * 60_000;

export class UploadQueue {
  private rows: QueueRow[] = [];
  private files = new Map<string, File>();
  private listeners = new Set<() => void>();
  private active: { key: string; controller: AbortController } | null = null;
  readonly prefix: string;
  onAsset: (asset: Asset) => void = () => {};
  onStorageError: () => void = () => {};

  constructor(scope: string, readonly projectId: string) {
    this.prefix = 'xinghui-upload-v1/' + scope + '/' + projectId + '/';
    try {
      const keys = Object.keys(localStorage).filter(key => key.startsWith(this.prefix));
      for (const key of keys) {
        const row = JSON.parse(localStorage.getItem(key) || 'null') as QueueRow | null;
        if (!row || !Number.isFinite(row.size) || !row.key || key !== this.prefix + row.key || Date.now() - row.updated > day) {
          localStorage.removeItem(key);
          continue;
        }
        this.rows.push({ ...row, phase: 'paused', note: '重新选择原文件以核对并续传' });
      }
      this.rows.sort((a, b) => a.updated - b.updated);
    } catch { /* Storage may be disabled. In-tab uploads still work. */ }
  }

  snapshot = () => this.rows;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private publish() { this.rows = [...this.rows]; this.listeners.forEach(fn => fn()); }
  private persist(row: QueueRow) {
    try {
      if (row.phase === 'done') localStorage.removeItem(this.prefix + row.key);
      else localStorage.setItem(this.prefix + row.key, JSON.stringify(row));
    } catch { this.onStorageError(); }
  }
  private patch(key: string, value: Partial<QueueRow>, durable = true) {
    const i = this.rows.findIndex(row => row.key === key);
    if (i < 0) return;
    this.rows[i] = { ...this.rows[i], ...value, updated: Date.now() };
    if (durable) this.persist(this.rows[i]);
    this.publish();
  }
  async discard(key: string) {
    const row = this.rows.find(item => item.key === key);
    if (!row || !['paused','done'].includes(row.phase)) return;
    if (row.session && row.phase === 'paused') {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 30_000);
      try { await api('/uploads/' + encodeURIComponent(row.session), 'DELETE', undefined, controller.signal); }
      catch (error) {
        if (!(error instanceof ApiError && [404, 410].includes(error.status))) {
          this.patch(key, { note: '暂未确认分片已清理，请稍后重试。' });
          return;
        }
      } finally { window.clearTimeout(timer); }
    }
    this.remove(key);
  }
  hasFile(key: string) { return this.files.has(key); }
  add(files: File[]) {
    for (const file of files) {
      const row: QueueRow = { key: crypto.randomUUID(), name: file.name, size: file.size, digest: '', session: '',
        received: 0, phase: 'waiting', note: '', updated: Date.now() };
      this.files.set(row.key, file);
      this.rows.push(row);
      this.persist(row);
    }
    this.publish();
    void this.pump();
  }
  resume(key: string, file?: File) {
    if (file) this.files.set(key, file);
    if (!this.files.has(key)) return;
    this.patch(key, { phase: 'waiting', note: '' });
    void this.pump();
  }
  pause(key: string) {
    if (this.active?.key === key) this.active.controller.abort();
    this.patch(key, { phase: 'paused', note: '已暂停' });
  }
  remove(key: string) {
    if (this.active?.key === key) this.active.controller.abort();
    this.files.delete(key);
    this.rows = this.rows.filter(row => row.key !== key);
    try { localStorage.removeItem(this.prefix + key); } catch { /* In-tab only. */ }
    this.publish();
  }
  close() {
    for (const row of this.rows) if (!['done', 'paused'].includes(row.phase)) this.pause(row.key);
    this.files.clear();
  }
  private async pump() {
    if (this.active) return;
    const row = this.rows.find(item => item.phase === 'waiting');
    if (!row) return;
    const file = this.files.get(row.key);
    if (!file) { this.pause(row.key); return; }
    const controller = new AbortController();
    this.active = { key: row.key, controller };
    const signal = controller.signal;
    try {
      this.patch(row.key, { phase: 'checking' });
      if (file.name !== row.name || file.size !== row.size) {
        this.files.delete(row.key);
        throw new Error('所选文件与记录不符，请重新选择原文件。');
      }
      const digest = await sha256(file);
      if (signal.aborted) return;
      if (row.digest && digest !== row.digest) {
        this.files.delete(row.key);
        throw new Error('文件内容与原片不同，请重新选择原文件。');
      }
      // A normal multi-select after reload should also find a prior upload.
      const previous = this.rows.find(other => other.key !== row.key && other.phase === 'paused'
        && other.name === row.name && other.digest === digest && other.size === row.size);
      if (!row.session && previous) {
        this.remove(row.key);
        this.resume(previous.key, file);
        return;
      }
      this.patch(row.key, { digest });
      let asset: Asset;
      try {
        asset = await transfer(this.projectId, file, { ...row, digest }, signal, (patch, phase) => {
          if (!signal.aborted) this.patch(row.key, { ...patch, phase, inFlight: 0 });
        }, bytes => { if (!signal.aborted) this.patch(row.key, { inFlight: bytes }, false); });
      } catch (error) {
        // An old server can still accept the original single-file endpoint.
        if (!(error instanceof Error && 'status' in error && error.status === 404 && !row.session
              && !this.rows.find(item => item.key === row.key)?.session)) throw error;
        const result = await uploadAsset(this.projectId, file, signal, percent => this.patch(row.key,
          { phase: percent === 100 ? 'confirming' : 'sending', note: '兼容上传，断开后需重传', received: Math.floor(file.size * percent / 100) }));
        if (!result.assets.length) throw new Error(result.errors[0]?.message || '原片未入库。');
        asset = result.assets[0];
      }
      if (signal.aborted) return;
      this.patch(row.key, { phase: 'done', received: row.size, note: '', asset });
      this.files.delete(row.key);
      this.onAsset(asset);
    } catch (error) {
      if (!signal.aborted) this.patch(row.key, { phase: 'paused', note: errorText(error) });
    } finally {
      this.active = null;
      void this.pump();
    }
  }
}
