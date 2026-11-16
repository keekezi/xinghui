// 导出文件的元数据：只写两样，别的都不保留。
//   JPEG：插入一段只含「方向 = 1（正常）」和「色彩空间 = sRGB」的 EXIF（APP1）。像素在解码时已经按原图的 EXIF 方向摆正，
//         方向写 1 是为了让看图软件不再转一次；原图的相机、镜头、GPS、拍摄时间等一律不带（浏览器画布编码本来就不带）。
//   PNG ：插入 sRGB 块（渲染意图 0 = 感知）；已有 sRGB / iCCP 块时不动。
// 都是纯字节操作，不依赖 DOM。

/** TIFF 结构（大端）：IFD0 { Orientation=1, ExifIFDPointer } → ExifIFD { ColorSpace=1 (sRGB) } */
function exifSegment(): Uint8Array {
  const tiff = new Uint8Array(56);
  const v = new DataView(tiff.buffer);
  tiff.set([0x4d, 0x4d, 0x00, 0x2a]);      // "MM", 42
  v.setUint32(4, 8);                        // IFD0 偏移
  v.setUint16(8, 2);                        // 2 项
  // Orientation (0x0112) SHORT ×1 = 1
  v.setUint16(10, 0x0112); v.setUint16(12, 3); v.setUint32(14, 1); v.setUint16(18, 1);
  // ExifIFDPointer (0x8769) LONG ×1 = 38
  v.setUint16(22, 0x8769); v.setUint16(24, 4); v.setUint32(26, 1); v.setUint32(30, 38);
  v.setUint32(34, 0);                       // 没有下一个 IFD
  v.setUint16(38, 1);                       // ExifIFD：1 项
  // ColorSpace (0xA001) SHORT ×1 = 1 (sRGB)
  v.setUint16(40, 0xa001); v.setUint16(42, 3); v.setUint32(44, 1); v.setUint16(48, 1);
  v.setUint32(52, 0);
  const head = new TextEncoder().encode('Exif\0\0');
  const len = 2 + head.length + tiff.length;
  const seg = new Uint8Array(2 + len);
  seg.set([0xff, 0xe1, len >> 8, len & 255]);
  seg.set(head, 4);
  seg.set(tiff, 4 + head.length);
  return seg;
}

/** 去掉已有的 APP1（EXIF/XMP）段，在 SOI（和 JFIF 的 APP0）之后插入只含方向与色彩空间的 EXIF */
export function jpegWithSrgbExif(jpeg: Uint8Array): Uint8Array {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;
  const parts: Uint8Array[] = [jpeg.subarray(0, 2)];
  let i = 2, inserted = false;
  while (i + 4 <= jpeg.length && jpeg[i] === 0xff) {
    const m = jpeg[i + 1];
    if (m === 0xda || m === 0xd9) break;   // 图像数据开始
    const len = (jpeg[i + 2] << 8) | jpeg[i + 3];
    const seg = jpeg.subarray(i, i + 2 + len);
    if (m === 0xe0) parts.push(seg);       // JFIF 留着（规范要求它在最前）
    else {
      if (!inserted) { parts.push(exifSegment()); inserted = true; }
      if (m !== 0xe1) parts.push(seg);     // 其它 APP1 不要
    }
    i += 2 + len;
  }
  if (!inserted) parts.push(exifSegment());
  parts.push(jpeg.subarray(i));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** PNG：IHDR 之后插入 sRGB 块（已有 sRGB / iCCP 时原样返回） */
export function pngWithSrgb(png: Uint8Array): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (sig.some((b, i) => png[i] !== b)) return png;
  const type = (o: number) => String.fromCharCode(png[o + 4], png[o + 5], png[o + 6], png[o + 7]);
  for (let o = 8; o + 8 <= png.length;) {
    const len = ((png[o] << 24) | (png[o + 1] << 16) | (png[o + 2] << 8) | png[o + 3]) >>> 0;
    const t = type(o);
    if (t === 'sRGB' || t === 'iCCP') return png;
    if (t === 'IDAT' || t === 'IEND') break;
    o += 12 + len;
  }
  const chunk = new Uint8Array(13);
  const v = new DataView(chunk.buffer);
  v.setUint32(0, 1);
  chunk.set([0x73, 0x52, 0x47, 0x42, 0], 4);   // "sRGB", 渲染意图 0
  v.setUint32(9, crc32(chunk.subarray(4, 9)));
  const at = 8 + 25;                          // 签名 + IHDR（13 字节数据 + 12）
  const out = new Uint8Array(png.length + 13);
  out.set(png.subarray(0, at));
  out.set(chunk, at);
  out.set(png.subarray(at), at + 13);
  return out;
}
