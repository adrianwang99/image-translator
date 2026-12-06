// 本地 OCR（Tesseract.js）：只负责「文字在哪里」，返回精确的行框。
// 在 offscreen 文档里运行（Service Worker 里不能开 Web Worker）。
/* global Tesseract */

const ITX_OCR = (() => {
  let worker = null;
  let workerLangs = '';
  let queue = Promise.resolve();

  async function getWorker(langs) {
    if (worker && workerLangs === langs) return worker;
    if (worker) {
      await worker.terminate().catch(() => {});
      worker = null;
    }
    const base = chrome.runtime.getURL('vendor/tesseract/');
    worker = await Tesseract.createWorker(langs.split('+'), 1, {
      workerPath: base + 'worker.min.js',
      corePath: base + 'tesseract-core-simd-lstm.wasm.js',
      workerBlobURL: false,
      // 语言包第一次从 jsDelivr 下载，之后缓存在浏览器里
    });
    workerLangs = langs;
    return worker;
  }

  function loadImage(src) {
    return new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('OCR 读取图片失败'));
      im.src = src;
    });
  }

  /** 遍历 Tesseract 的 blocks 树，取出所有行（带单词） */
  function collectLines(blocks) {
    const lines = [];
    for (const b of blocks || []) {
      for (const p of b.paragraphs || []) {
        for (const l of p.lines || []) {
          const words = (l.words || [])
            .filter((w) => w.text && w.text.trim())
            .map((w) => ({ text: w.text.trim(), conf: w.confidence, ...w.bbox }));
          if (words.length) lines.push({ words, ...l.bbox });
        }
      }
    }
    return lines;
  }

  /** 一行里单词间距特别大时（多栏、行号、Q/A 标签），拆成几段 */
  function splitLine(line) {
    const h = Math.max(1, line.y1 - line.y0);
    const words = [...line.words].sort((a, b) => a.x0 - b.x0);
    const segs = [];
    let cur = [words[0]];
    for (let i = 1; i < words.length; i++) {
      const gap = words[i].x0 - words[i - 1].x1;
      if (gap > h * 1.6) {
        segs.push(cur);
        cur = [];
      }
      cur.push(words[i]);
    }
    segs.push(cur);
    return segs.map((ws) => ({
      text: ws.map((w) => w.text).join(' '),
      conf: ws.reduce((s, w) => s + (w.conf || 0), 0) / ws.length,
      x0: Math.min(...ws.map((w) => w.x0)),
      y0: Math.min(...ws.map((w) => w.y0)),
      x1: Math.max(...ws.map((w) => w.x1)),
      y1: Math.max(...ws.map((w) => w.y1)),
    }));
  }

  async function run({ dataUrl, langs }) {
    const im = await loadImage(dataUrl);
    // 小图放大再识别，小字准确率高很多
    const scale = Math.max(im.width, im.height) < 1400 ? 2 : 1;
    const c = document.createElement('canvas');
    c.width = im.width * scale;
    c.height = im.height * scale;
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(im, 0, 0, c.width, c.height);

    const w = await getWorker(langs || 'eng');
    await w.setParameters({ tessedit_pageseg_mode: '3', preserve_interword_spaces: '1' });
    const { data } = await w.recognize(c, {}, { blocks: true, text: false });
    const W = c.width;
    const H = c.height;
    const out = [];
    for (const line of collectLines(data.blocks)) {
      for (const s of splitLine(line)) {
        if (s.conf < 35) continue; // 识别置信度太低，多半是图案/噪点
        if (!/[\p{L}\p{N}]/u.test(s.text)) continue;
        out.push({ text: s.text, x0: s.x0 / W, y0: s.y0 / H, x1: s.x1 / W, y1: s.y1 / H });
      }
    }
    out.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    return { lines: out };
  }

  return {
    recognize(msg) {
      // 一个 worker 串行处理
      const job = queue.then(() => run(msg));
      queue = job.catch(() => {});
      return job;
    },
  };
})();
