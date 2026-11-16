// 合成测试图（不含任何真实人像）：参数化的「人脸状图案」与 PNG 编码。
// 脸：肤色椭圆 + 头发 + 脖子 + 眼（眼白、虹膜）+ 眉 + 鼻影 + 嘴 + 几颗痣 + 细纹理噪声；背景是带结构的渐变与色块。
// 可控量：脸的位置与大小（cx, cy, fw）、只挪脸的平移（faceDx, faceDy，像素）、只缩放脸（faceScale）、
//   整体亮度（ev，按线性光乘 2^ev）、整体色偏（tint，[r,g,b] 加量）、结构变体（variant：'a' 默认，'b' 五官位置与形状全变）、
//   纹理种子（seed）、皮肤纹理强度（grain）、肤色（skinRgb）。
const zlib = require('node:zlib');

const srgb2lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lin2srgb = (v) => { v = Math.max(0, Math.min(1, v)); return 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055); };

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

/** 平滑的值噪声：双线性插值的格点随机数 */
function valueNoise(w, h, cell, seed) {
  const r = rng(seed);
  const gw = Math.ceil(w / cell) + 2, gh = Math.ceil(h / cell) + 2;
  const g = new Float32Array(gw * gh);
  for (let i = 0; i < g.length; i++) g[i] = r() - 0.5;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const fx = x / cell, fy = y / cell, ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy;
    const a = g[iy * gw + ix], b = g[iy * gw + ix + 1], c = g[(iy + 1) * gw + ix], d = g[(iy + 1) * gw + ix + 1];
    out[y * w + x] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }
  return out;
}

const VARIANTS = {
  a: { eyeY: 0.40, eyeX: 0.21, eyeRx: 0.085, eyeRy: 0.032, browY: 0.335, browTilt: 0.0, noseY: 0.58, mouthY: 0.74, mouthW: 0.19, mouthH: 0.035, moles: [[0.30, 0.62], [-0.18, 0.50], [0.08, 0.30]] },
  // a2：五官位置不变、眼睛和嘴变大（模拟模型「大眼、丰唇」这类改动），配准仍然过关
  a2: { eyeY: 0.40, eyeX: 0.21, eyeRx: 0.1, eyeRy: 0.045, browY: 0.325, browTilt: 0.0, noseY: 0.58, mouthY: 0.74, mouthW: 0.23, mouthH: 0.05, moles: [[0.30, 0.62], [-0.18, 0.50], [0.08, 0.30]] },
  b: { eyeY: 0.50, eyeX: 0.15, eyeRx: 0.06, eyeRy: 0.055, browY: 0.40, browTilt: 0.08, noseY: 0.70, mouthY: 0.86, mouthW: 0.10, mouthH: 0.06, moles: [[-0.28, 0.72], [0.22, 0.25]] },
};

function geometry(width, height, o) {
  const fw = width * (o.fw ?? 0.34) * (o.faceScale ?? 1), fh = fw * 1.3;
  const cx = width * (o.cx ?? 0.5) + (o.faceDx ?? 0), cy = height * (o.cy ?? 0.42) + (o.faceDy ?? 0);
  return { fw, fh, cx, cy, top: cy - fh / 2 };
}
const ell = (x, y, ex, ey, rx, ry) => ((x - ex) / rx) ** 2 + ((y - ey) / ry) ** 2;

/**
 * @returns {{ data: Uint8ClampedArray, width: number, height: number, face: {x,y,w,h} }}
 * face：脸椭圆的外接框（像素）
 */
function synthFace(width, height, o = {}) {
  const v = VARIANTS[o.variant || 'a'];
  const { fw, fh, cx, cy, top } = geometry(width, height, o);
  const ev = 2 ** (o.ev ?? 0);
  const tint = o.tint ?? [0, 0, 0];
  const grain = o.grain ?? 1;
  const skin = o.skinRgb ?? [222, 178, 152];
  const noise = valueNoise(width, height, Math.max(2, fw / 90), o.seed ?? 7);
  const noise2 = valueNoise(width, height, Math.max(6, fw / 20), (o.seed ?? 7) + 101);
  const bgNoise = valueNoise(width, height, Math.max(8, width / 40), 999);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let r = 95 + 60 * (y / height), g = 105 + 50 * (y / height), b = 120 + 30 * (y / height);
    const bn = bgNoise[y * width + x] * 40;
    r += bn; g += bn; b += bn;
    if (x < width * 0.18 && y > height * 0.15 && y < height * 0.55) { r = 60; g = 80; b = 70; }
    if (x > width * 0.8 && y > height * 0.6) { r = 170; g = 150; b = 110; }
    if (ell(x, y, cx, cy - fh * 0.12, fw * 0.62, fh * 0.6) < 1 && y < cy + fh * 0.1) { const hn = noise2[y * width + x] * 30; r = 40 + hn; g = 30 + hn; b = 26 + hn; }
    const neck = Math.abs(x - cx) < fw * 0.2 && y > cy + fh * 0.3 && y < cy + fh * 0.95;
    const shoulder = y > cy + fh * 0.85 && ell(x, y, cx, cy + fh * 1.5, fw * 1.4, fh * 0.7) < 1;
    const inFace = ell(x, y, cx, cy, fw / 2, fh / 2) < 1;
    if (shoulder) { r = 70; g = 75; b = 110; }
    if (neck || inFace) {
      const u = (x - cx) / fw, t = (y - top) / fh;
      const shade = 1 - 0.18 * Math.max(0, u * 2) - (neck && !inFace ? 0.12 : 0);
      const n1 = noise[y * width + x] * 26 * grain, n2 = noise2[y * width + x] * 14;
      r = (skin[0] + n1 + n2) * shade; g = (skin[1] + n1 * 0.9 + n2) * shade; b = (skin[2] + n1 * 0.8 + n2) * shade;
      if (inFace) {
        for (const s of [-1, 1]) {
          const ex = s * v.eyeX, ey = v.eyeY;
          if (((u - ex) / v.eyeRx) ** 2 + ((t - ey) / v.eyeRy) ** 2 < 1) { r = 235; g = 232; b = 228; }
          if (((u - ex) / (v.eyeRy * 0.95)) ** 2 + ((t - ey) / (v.eyeRy * 0.95)) ** 2 < 1) { r = 60; g = 42; b = 30; }
          if (((u - ex) / (v.eyeRy * 0.45)) ** 2 + ((t - ey) / (v.eyeRy * 0.45)) ** 2 < 1) { r = 12; g = 10; b = 10; }
          const by = v.browY + v.browTilt * s * (u - ex) / 0.1;
          if (Math.abs(u - ex) < v.eyeRx * 1.25 && Math.abs(t - by) < 0.014) { r = 55; g = 40; b = 32; }
        }
        if (Math.abs(u - 0.035) < 0.012 && t > v.eyeY + 0.05 && t < v.noseY) { r *= 0.86; g *= 0.84; b *= 0.84; }
        if (ell(u, t, 0, v.noseY, 0.08, 0.025) < 1) { r *= 0.8; g *= 0.76; b *= 0.76; }
        for (const s of [-1, 1]) if (ell(u, t, s * 0.035, v.noseY + 0.005, 0.014, 0.009) < 1) { r = 90; g = 55; b = 50; }
        if (ell(u, t, 0, v.mouthY, v.mouthW, v.mouthH) < 1) { r = 178; g = 82; b = 86; }
        if (Math.abs(t - v.mouthY) < 0.004 && Math.abs(u) < v.mouthW * 0.95) { r = 110; g = 40; b = 45; }
        for (const [mu, mt] of v.moles) if (ell(u, t, mu, mt, 0.012, 0.009) < 1) { r = 85; g = 55; b = 45; }
      }
    }
    const i = 4 * (y * width + x);
    data[i] = lin2srgb(srgb2lin(Math.max(0, Math.min(255, r + tint[0]))) * ev);
    data[i + 1] = lin2srgb(srgb2lin(Math.max(0, Math.min(255, g + tint[1]))) * ev);
    data[i + 2] = lin2srgb(srgb2lin(Math.max(0, Math.min(255, b + tint[2]))) * ev);
    data[i + 3] = 255;
  }
  return { data, width, height, face: { x: cx - fw / 2, y: cy - fh / 2, w: fw, h: fh } };
}

/** 皮肤掩膜（0..255）：脸椭圆与脖子，去掉眼、眉、嘴（与 synthFace 同一套几何） */
function synthSkin(width, height, o = {}) {
  const v = VARIANTS[o.variant || 'a'];
  const { fw, fh, cx, cy, top } = geometry(width, height, o);
  const m = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inFace = ell(x, y, cx, cy, fw / 2, fh / 2) < 0.92;
    const neck = Math.abs(x - cx) < fw * 0.18 && y > cy + fh * 0.32 && y < cy + fh * 0.9;
    if (!inFace && !neck) continue;
    const u = (x - cx) / fw, t = (y - top) / fh;
    let skin = true;
    if (inFace) {
      for (const s of [-1, 1]) {
        if (((u - s * v.eyeX) / (v.eyeRx * 1.3)) ** 2 + ((t - v.eyeY) / (v.eyeRy * 1.6)) ** 2 < 1) skin = false;
        if (Math.abs(u - s * v.eyeX) < v.eyeRx * 1.4 && Math.abs(t - v.browY) < 0.03) skin = false;
      }
      if (ell(u, t, 0, v.mouthY, v.mouthW * 1.2, v.mouthH * 1.5) < 1) skin = false;
    }
    if (skin) m[y * width + x] = 255;
  }
  return m;
}

/** 眼与嘴的外接框（像素），测「保脸后这些区域来自原片」用 */
function featureBoxes(width, height, o = {}) {
  const v = VARIANTS[o.variant || 'a'];
  const { fw, fh, cx, top } = geometry(width, height, o);
  const box = (u, t, ru, rt) => ({ x: Math.round(cx + (u - ru) * fw), y: Math.round(top + (t - rt) * fh), w: Math.round(2 * ru * fw), h: Math.round(2 * rt * fh) });
  return {
    eyeL: box(-v.eyeX, v.eyeY, v.eyeRx * 1.2, v.eyeRy * 2.2),
    eyeR: box(v.eyeX, v.eyeY, v.eyeRx * 1.2, v.eyeRy * 2.2),
    mouth: box(0, v.mouthY, v.mouthW * 1.1, v.mouthH * 2.2),
  };
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGBA8 → PNG */
function encodePng(rgba, width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

function synthFacePng(width, height, o) {
  const f = synthFace(width, height, o || {});
  return encodePng(f.data, width, height);
}

module.exports = { synthFace, synthSkin, featureBoxes, synthFacePng, encodePng, srgb2lin, lin2srgb, VARIANTS };
