import { api, ApiError, putUploadPart } from './api';
import type { Asset } from './types';

export type Session = { id: string; part_size: number; received: number[]; asset_id: string | null };
export interface Receipt {
  key: string; name: string; size: number; digest: string; session: string; received: number;
}
export async function sha256(data: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await data.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// One deadline per HTTP exchange, including reading its response body.
async function bounded<T>(signal: AbortSignal, call: (child: AbortSignal) => Promise<T>, ms = 120_000) {
  if (signal.aborted) throw new DOMException('已暂停', 'AbortError');
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = window.setTimeout(abort, ms);
  try { return await call(controller.signal); }
  catch (error) {
    if (controller.signal.aborted && !signal.aborted) throw new Error('服务器响应超时，继续上传时会核对已收到的分片。');
    throw error;
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export async function transfer(projectId: string, file: File, row: Receipt, signal: AbortSignal,
    update: (patch: Partial<Receipt>, phase: 'sending' | 'confirming') => void, onBytes: (bytes: number) => void) {
  const init = (key: string) => bounded(signal, child => api<Session>('/uploads', 'POST',
    { project_id: projectId, filename: file.name, byte_size: file.size, sha256: row.digest, request_key: key }, child));
  let session: Session;
  try { session = await init(row.key); }
  catch (error) {
    if (!(error instanceof ApiError && error.status === 410)) throw error;
    throw new Error('上传会话已过期，请移除此记录，再重新选择原片。');
  }
  if (!Number.isSafeInteger(session.part_size) || session.part_size <= 0) throw new Error('无效的分片大小。');
  const path = '/uploads/' + encodeURIComponent(session.id);
  const count = Math.ceil(file.size / session.part_size);
  const received = new Set(session.received);
  let bytes = 0;
  for (let i = 0; i < count; i++) if (received.has(i)) bytes += Math.min(session.part_size, file.size - i * session.part_size);
  update({session: session.id, received: bytes}, 'sending');
  for (let i = 0; !session.asset_id && i < count; i++) {
    if (received.has(i)) continue;
    const part = file.slice(i * session.part_size, (i + 1) * session.part_size);
    const digest = await sha256(part);
    await putUploadPart(path + '/parts/' + i, part, digest, signal, onBytes);
    bytes += part.size;
    update({received: bytes}, 'sending');
  }
  update({received: file.size}, 'confirming');
  return (await bounded(signal, child => api<{asset: Asset}>(path + '/complete', 'POST', {}, child))).asset;
}
