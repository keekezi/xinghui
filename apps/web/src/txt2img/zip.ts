// 零依赖的 ZIP：只存储不压缩（PNG、JPEG 本身已压缩，再压没有意义）。
// 文件名按 UTF-8 写并置通用标志第 11 位。不支持 ZIP64：单个文件、整包或文件数超过经典格式上限时直接报错，不出坏包。

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32（与 ZIP、PNG 用的是同一个）。seed 传上一段的结果可以分段接着算 */
export function crc32(bytes: Uint8Array, seed = 0): number {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 经典 ZIP 的上限：单个文件与各偏移量都要小于 4 GB，文件数不超过 65535 */
const MAX_U32 = 0xffffffff;
const MAX_FILES = 0xffff;
const FLAG_UTF8 = 0x0800;
/** 算 CRC 时一次读多少，免得把大文件整个读进内存 */
const CHUNK = 8 * 1024 * 1024;

const enc = new TextEncoder();

async function crcOfBlob(blob: Blob): Promise<number> {
  let c = 0;
  for (let at = 0; at < blob.size; at += CHUNK) {
    c = crc32(new Uint8Array(await blob.slice(at, Math.min(blob.size, at + CHUNK)).arrayBuffer()), c);
  }
  return c;
}

/** 包内路径：统一用正斜杠，不许空名、绝对路径和 .. */
function cleanName(name: string): string {
  const n = name.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!n || n.startsWith('/') || n.endsWith('/') || n.split('/').some((seg) => seg === '' || seg === '..' || seg === '.')) {
    throw new Error(`打包失败：文件名「${name}」不能放进压缩包。`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(n)) throw new Error('打包失败：文件名里有控制字符。');
  return n;
}

function dosTime(d: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * 只存储不压缩的 ZIP。文件名按 UTF-8 写并置 UTF-8 标志位。
 * 结果 Blob 直接引用传入的各个 Blob，不复制文件内容。
 * 单个文件或整包达到 4 GB、文件数超过 65535、包内重名时抛错（中文说明）。
 */
export async function makeZip(files: { name: string; blob: Blob }[], opts: { date?: Date } = {}): Promise<Blob> {
  if (files.length > MAX_FILES) throw new Error(`打包失败：一个压缩包最多放 ${MAX_FILES} 个文件，这次有 ${files.length} 个，请分批。`);
  const { time, date } = dosTime(opts.date ?? new Date());
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  const seen = new Set<string>();
  let offset = 0;

  for (const f of files) {
    const name = cleanName(f.name);
    if (seen.has(name)) throw new Error(`打包失败：压缩包里有两个「${name}」。`);
    seen.add(name);
    const nameBytes = enc.encode(name);
    if (nameBytes.length > 0xffff) throw new Error(`打包失败：文件名「${name.slice(0, 20)}…」太长。`);
    const size = f.blob.size;
    if (size >= MAX_U32) throw new Error(`打包失败：「${name}」超过 4 GB，放不进压缩包。`);
    if (offset + 30 + nameBytes.length + size >= MAX_U32) throw new Error('打包失败：压缩包总大小超过 4 GB，请分批导出。');
    const crc = await crcOfBlob(f.blob);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);            // 解压所需版本 2.0
    lv.setUint16(6, FLAG_UTF8, true);     // 通用标志：第 11 位，文件名是 UTF-8
    lv.setUint16(8, 0, true);             // 压缩方式：存储
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);            // 制作版本
    cv.setUint16(6, 20, true);            // 解压所需版本
    cv.setUint16(8, FLAG_UTF8, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);            // 扩展字段长度
    cv.setUint16(32, 0, true);            // 注释长度
    cv.setUint16(34, 0, true);            // 起始磁盘号
    cv.setUint16(36, 0, true);            // 内部属性
    cv.setUint32(38, 0, true);            // 外部属性
    cv.setUint32(42, offset, true);       // 本地文件头的位置
    cen.set(nameBytes, 46);

    parts.push(local, f.blob);
    central.push(cen);
    offset += local.length + size;
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  if (offset + centralSize + 22 >= MAX_U32) throw new Error('打包失败：压缩包总大小超过 4 GB，请分批导出。');
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...parts, ...central, end] as BlobPart[], { type: 'application/zip' });
}

const dec = new TextDecoder('utf-8');

/**
 * 读自己写出的 ZIP（只支持存储方式）。返回各文件，blob 是对原文件的切片。
 * verify 为真时逐个核对 CRC，对不上抛错（备份导入用，防止半截文件或坏盘）。
 */
export async function readZip(file: Blob, opts: { verify?: boolean } = {}): Promise<{ name: string; blob: Blob }[]> {
  const BAD = '这个压缩包读不了：文件不完整，或者不是星绘导出的包。';
  if (file.size < 22) throw new Error(BAD);
  // 结尾记录在最后 22 字节（带注释时更靠前，最多再往前 65535 字节）
  const tailStart = Math.max(0, file.size - 22 - 0xffff);
  const tail = new Uint8Array(await file.slice(tailStart).arrayBuffer());
  const tv = new DataView(tail.buffer);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50) { at = i; break; }
  }
  if (at < 0) throw new Error(BAD);
  const count = tv.getUint16(at + 10, true);
  const centralSize = tv.getUint32(at + 12, true);
  const centralAt = tv.getUint32(at + 16, true);
  if (count === 0xffff || centralAt === MAX_U32) throw new Error('这个压缩包超过 4 GB 或文件太多（ZIP64），这里读不了。');
  if (centralAt + centralSize > file.size) throw new Error(BAD);

  const cen = new Uint8Array(await file.slice(centralAt, centralAt + centralSize).arrayBuffer());
  const cv = new DataView(cen.buffer);
  const out: { name: string; blob: Blob }[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cen.length || cv.getUint32(p, true) !== 0x02014b50) throw new Error(BAD);
    const flags = cv.getUint16(p + 8, true);
    const method = cv.getUint16(p + 10, true);
    const crc = cv.getUint32(p + 16, true);
    const csize = cv.getUint32(p + 20, true);
    const usize = cv.getUint32(p + 24, true);
    const nameLen = cv.getUint16(p + 28, true);
    const extraLen = cv.getUint16(p + 30, true);
    const commentLen = cv.getUint16(p + 32, true);
    const localAt = cv.getUint32(p + 42, true);
    const name = dec.decode(cen.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;                       // 目录条目
    if (flags & 1) throw new Error('这个压缩包加了密码，这里读不了。');
    if (method !== 0 || csize !== usize) throw new Error(`压缩包里的「${name}」是压缩过的，这里只读星绘自己导出的包。`);
    if (localAt + 30 > file.size) throw new Error(BAD);
    const lh = new DataView(await file.slice(localAt, localAt + 30).arrayBuffer());
    if (lh.getUint32(0, true) !== 0x04034b50) throw new Error(BAD);
    const dataAt = localAt + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    if (dataAt + usize > file.size) throw new Error(BAD);
    const blob = file.slice(dataAt, dataAt + usize);
    if (opts.verify && (await crcOfBlob(blob)) !== crc) throw new Error(`压缩包里的「${name}」校验对不上，文件可能已损坏。`);
    out.push({ name, blob });
  }
  return out;
}
