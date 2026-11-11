let csrfToken = '';
let formatMessage = (value: string) => value;
export function setApiMessageFormatter(format: (value:string)=>string) { formatMessage = format; }
export const setCsrf = (token: string) => { csrfToken = token; };
export class ApiError extends Error { constructor(public code: string, message: string, public status = 0) { super(formatMessage(message)); this.name = 'ApiError'; } }
export const errorText = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请稍后重试。';
export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-CSRFToken'] = csrfToken;
  if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { method, credentials: 'same-origin', headers, signal, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('network', method === 'GET' ? '连接暂时中断，请检查服务后刷新。' : '暂未确认本次操作结果，请先查看记录，再使用相同内容重试。');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('studio:session-expired'));
    throw new ApiError(data?.error?.code || 'request_failed', data?.error?.message || (response.status === 403 ? '当前账号没有此操作权限。' : '服务暂时无法完成操作，请稍后重试。'), response.status);
  }
  if (data === null) throw new ApiError('invalid_response', '服务返回格式异常，请刷新后重试。');
  return data as T;
}
type UploadResult = { assets: import('./types').Asset[]; errors: { filename: string; message: string }[] };

export function uploadAsset(projectId: string, file: File, signal: AbortSignal, progress: (percent: number) => void): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('上传已停止', 'AbortError')); return; }
    const request = new XMLHttpRequest();
    request.open('POST', '/api/assets');
    request.setRequestHeader('Accept', 'application/json');
    request.setRequestHeader('X-CSRFToken', csrfToken);
    request.responseType = 'json';
    request.timeout = 15 * 60_000;
    const abort = () => request.abort();
    let idle = 0;
    let expired = false;
    const arm = (ms: number) => {
      window.clearTimeout(idle);
      idle = window.setTimeout(() => { expired = true; request.abort(); }, ms);
    };
    const timeoutMessage = '等待上传确认超时。请先刷新查看项目已收照片，再补传缺少的文件。';
    request.upload.onprogress = event => {
      arm(60_000);
      if (event.lengthComputable) progress(Math.min(99, Math.floor(event.loaded * 100 / event.total)));
    };
    request.upload.onload = () => { arm(120_000); progress(100); };
    request.onabort = () => reject(expired ? new Error(timeoutMessage) : new DOMException('上传已停止', 'AbortError'));
    request.ontimeout = () => reject(new Error(timeoutMessage));
    request.onerror = () => reject(new Error('网络连接中断，请先刷新查看已收照片，再补传缺少的文件。'));
    request.onload = () => {
      const data = request.response;
      if (request.status === 401) window.dispatchEvent(new Event('studio:session-expired'));
      if (request.status >= 200 && request.status < 300 && Array.isArray(data?.assets) && Array.isArray(data?.errors)) resolve(data);
      else reject(new Error(data?.error?.message || (request.status === 413 ? '文件超过服务器上传限制。' : '未收到有效的上传确认，请刷新查看项目已收照片。')));
    };
    request.onloadend = () => { window.clearTimeout(idle); signal.removeEventListener('abort', abort); };
    const form = new FormData();
    form.append('project_id', projectId);
    form.append('files', file);
    signal.addEventListener('abort', abort, { once: true });
    arm(60_000);
    request.send(form);
  });
}
export async function downloadZip(ids: string[]): Promise<void> {
  const response = await fetch('/api/export', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrfToken }, body: JSON.stringify({ job_ids: ids }) });
  if (!response.ok) { const error = await response.json().catch(() => null); throw new Error(error?.error?.message || '导出未完成，请稍后重试。'); }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = `星绘-image_已审片_${new Date().toISOString().slice(0, 10)}.zip`; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export const uid = () => crypto.randomUUID();
// Motion Prompt #092 · MIT © 2026 Shohei Ohtaki. Real route swap when the
// orange curtain fully covers the page: .4s eIO in / .1s hold / .45s eIO out.
let routeSerial = 0;
export const go = (path: string) => {
  if (window.location.hash.slice(1) === path) return;
  const serial = ++routeSerial; document.querySelector('.page-curtain')?.remove();
  const curtain = document.createElement('div'); curtain.className = 'page-curtain'; curtain.setAttribute('aria-hidden', 'true'); curtain.textContent = '星绘-image'; document.body.appendChild(curtain);
  const eIO = (x: number) => x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  const frames = (from: number, to: number) => Array.from({ length: 41 }, (_, i) => ({ offset: i / 40, transform: `translateY(${from + (to - from) * eIO(i / 40)}%)` }));
  curtain.animate(frames(-100, 0), { duration: 400, fill: 'forwards', easing: 'linear' }).finished.then(() => {
    if (serial !== routeSerial) { curtain.remove(); return; } window.location.hash = path;
    window.setTimeout(() => { if (!curtain.isConnected) return; curtain.animate(frames(0, 100), { duration: 450, fill: 'forwards', easing: 'linear' }).finished.then(() => curtain.remove()).catch(() => curtain.remove()); }, 100);
  }).catch(() => curtain.remove());
};
export const money = (cents: number | string | null | undefined) => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(cents || 0) / 100);
export const number = (value: number | string | undefined) => new Intl.NumberFormat('zh-CN').format(Number(value || 0));
export const date = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
export const fileSize = (bytes: number) => bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;


export function putUploadPart(path: string, chunk: Blob, digest: string, signal: AbortSignal,
    onBytes: (bytes: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('已暂停', 'AbortError')); return; }
    const request = new XMLHttpRequest();
    request.open('PUT', '/api' + path);
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.setRequestHeader('X-Part-SHA256', digest);
    request.setRequestHeader('X-CSRFToken', csrfToken);
    request.responseType = 'json';
    let lastBytes = 0;
    let timer = 0;
    let expired = false;
    function arm(delay: number) {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { expired = true; request.abort(); }, delay);
    }
    const abort = () => request.abort();
    request.upload.onprogress = event => {
      if (event.loaded <= lastBytes) return;
      lastBytes = event.loaded;
      arm(90_000);
      onBytes(Math.min(chunk.size, event.loaded));
    };
    request.upload.onload = () => { arm(120_000); onBytes(chunk.size); };
    request.onerror = () => reject(new Error('网络连接中断，继续上传时会核对已收分片。'));
    request.onabort = () => reject(expired ? new Error('分片传输或确认已停滞，请继续上传。') : new DOMException('已暂停', 'AbortError'));
    request.onload = () => {
      if (request.status === 401) window.dispatchEvent(new Event('studio:session-expired'));
      if (request.status >= 200 && request.status < 300 && Array.isArray(request.response?.received)) resolve();
      else reject(new ApiError(request.response?.error?.code || 'part_failed',
        request.response?.error?.message || '分片未确认，继续上传时会核对服务器记录。', request.status));
    };
    request.onloadend = () => { window.clearTimeout(timer); signal.removeEventListener('abort', abort); };
    signal.addEventListener('abort', abort, {once: true});
    arm(90_000);
    request.send(chunk);
  });
}
