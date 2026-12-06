// 图片下载 / 压缩 / 取色（Service Worker 和设置页都能用：只依赖 OffscreenCanvas）

const MAX_SIDE = 2048;

function upgradeUrl(src) {
  try {
    const u = new URL(src);
    // 推特图片：取更高清的版本，OCR 更准
    if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
      u.searchParams.set('name', 'large');
      return u.href;
    }
  } catch { /* ignore */ }
  return src;
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function fetchBlob(src) {
  let res;
  try {
    res = await fetch(upgradeUrl(src), { credentials: 'include' });
    if (!res.ok && upgradeUrl(src) !== src) res = await fetch(src, { credentials: 'include' });
  } catch (e) {
    throw new Error('下载图片失败：' + e.message);
  }
  if (!res.ok) throw new Error(`下载图片失败：HTTP ${res.status}`);
  return res.blob();
}

/**
 * 返回：发给模型的 JPEG（base64）+ 用于取色的像素数据
 */
export async function prepareImage({ src, dataUrl }) {
  const blob = dataUrl ? await (await fetch(dataUrl)).blob() : await fetchBlob(src);
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    throw new Error('无法解码这张图片（格式不支持）');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; // 透明 PNG 垫白底
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  const b64 = toBase64(await out.arrayBuffer());
  const pixels = ctx.getImageData(0, 0, w, h);
  return { b64, mime: 'image/jpeg', w, h, pixels };
}

const dist = (a, b) => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

function median(arr) {
  if (!arr.length) return 0;
  arr.sort((a, b) => a - b);
  return arr[arr.length >> 1];
}

/**
 * 给每个文字块估计「背景色」和「文字色」，让译文盖上去像原图一样。
 * bg   = 文字框外一圈像素的中位数
 * fg   = 框内与背景差异最大的那部分像素的平均色
 * busy = 背景是否复杂（照片/渐变），复杂时前端用半透明+模糊
 */
export function analyzeColors(pixels, blocks) {
  const { data, width: W, height: H } = pixels;
  const px = (x, y) => {
    const i = (y * W + x) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  for (const b of blocks) {
    const x0 = Math.floor(b.x0 * W), x1 = Math.ceil(b.x1 * W);
    const y0 = Math.floor(b.y0 * H), y1 = Math.ceil(b.y1 * H);
    const bw = x1 - x0, bh = y1 - y0;
    const lineH = b.lineH ? b.lineH * H : bh / b.lines;
    const pad = Math.max(2, Math.round(lineH * 0.25));
    const ex0 = Math.max(0, x0 - pad), ex1 = Math.min(W - 1, x1 + pad);
    const ey0 = Math.max(0, y0 - pad), ey1 = Math.min(H - 1, y1 + pad);

    // 外圈
    const ring = [];
    const stepR = Math.max(1, Math.round((2 * (bw + bh)) / 600));
    for (let x = ex0; x <= ex1; x += stepR) {
      for (let y = ey0; y < Math.min(y0, ey1); y++) ring.push(px(x, y));
      for (let y = Math.max(y1, ey0); y <= ey1; y++) ring.push(px(x, y));
    }
    for (let y = ey0; y <= ey1; y += stepR) {
      for (let x = ex0; x < Math.min(x0, ex1); x++) ring.push(px(x, y));
      for (let x = Math.max(x1, ex0); x <= ex1; x++) ring.push(px(x, y));
    }
    if (!ring.length) ring.push(px(Math.min(W - 1, x0), Math.min(H - 1, y0)));
    // 取外圈「出现最多的颜色」作为背景（比中位数更不容易被旁边的按钮/照片带偏）
    const buckets = new Map();
    for (const p of ring) {
      const k = ((p[0] >> 4) << 8) | ((p[1] >> 4) << 4) | (p[2] >> 4);
      const arr = buckets.get(k);
      if (arr) arr.push(p);
      else buckets.set(k, [p]);
    }
    let top = [];
    for (const arr of buckets.values()) if (arr.length > top.length) top = arr;
    const mode = [0, 1, 2].map((k) => median(top.map((p) => p[k])));
    const share = ring.filter((p) => dist(p, mode) < 40).length / ring.length;
    const bg = share >= 0.35 ? mode : [0, 1, 2].map((k) => median(ring.map((p) => p[k])));
    const spread = share >= 0.7 ? 0 : 100;

    // 框内
    const inside = [];
    const stepI = Math.max(1, Math.round(Math.sqrt((bw * bh) / 5000)));
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y += stepI) {
      for (let x = Math.max(0, x0); x < Math.min(W, x1); x += stepI) {
        const p = px(x, y);
        const d = dist(p, bg);
        if (d > 60) inside.push([d, p]);
      }
    }
    let fg;
    if (inside.length >= 6) {
      inside.sort((a, b) => b[0] - a[0]);
      const top = inside.slice(0, Math.max(3, Math.floor(inside.length * 0.4)));
      fg = [0, 1, 2].map((k) => Math.round(top.reduce((s, [, p]) => s + p[k], 0) / top.length));
    }
    if (!fg || dist(fg, bg) < 70) fg = lum(bg) > 0.55 ? [20, 20, 20] : [250, 250, 250];

    b.bg = bg;
    b.fg = fg;
    b.busy = spread > 26;
  }
  return blocks;
}
