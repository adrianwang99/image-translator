import { loadSettings, activeProfile } from './lib/providers.js';
import { recognizeAndTranslate, translateLines } from './lib/llm.js';
import { prepareImage, analyzeColors } from './lib/image.js';

// ---- 结果缓存：内存 + session storage（浏览器重启前一直有效） ----
const memCache = new Map();
const inflight = new Map();

async function cacheGet(key) {
  if (memCache.has(key)) return memCache.get(key);
  const k = 'r:' + key;
  const v = (await chrome.storage.session.get(k))[k];
  if (v) memCache.set(key, v);
  return v;
}
async function cacheSet(key, v) {
  memCache.set(key, v);
  try {
    await chrome.storage.session.set({ ['r:' + key]: v });
  } catch {
    // session storage 满了：清掉旧结果
    await chrome.storage.session.clear();
  }
}

// ---- 本地 OCR：在 offscreen 文档里跑 Tesseract ----
let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: '在 Web Worker 中运行本地 OCR 识别图片文字位置' })
    .catch((e) => {
      if (!/single offscreen/i.test(e.message)) throw e;
    })
    .finally(() => (creatingOffscreen = null));
  await creatingOffscreen;
}

async function runOCR(img, langs) {
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'ocr',
    langs,
    dataUrl: `data:${img.mime};base64,${img.b64}`,
  });
  if (!r?.ok) throw new Error('本地 OCR 失败：' + (r?.error || '无响应'));
  return r.lines.map((l, i) => ({ ...l, id: i + 1 }));
}

const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const spread = (a) => Math.max(...a) - Math.min(...a);

/** OCR 行 + 模型分组 → 覆盖块（位置来自 OCR，精确） */
function groupsToBlocks(lines, groups) {
  const byId = new Map(lines.map((l) => [l.id, l]));
  return groups.map((g) => {
    const ls = g.ids.map((id) => byId.get(id));
    const x0 = Math.min(...ls.map((l) => l.x0));
    const x1 = Math.max(...ls.map((l) => l.x1));
    let align = 'left';
    if (ls.length > 1) {
      const lefts = spread(ls.map((l) => l.x0));
      const centers = spread(ls.map((l) => (l.x0 + l.x1) / 2));
      const rights = spread(ls.map((l) => l.x1));
      if (centers < lefts * 0.5 && centers < rights * 0.5) align = 'center';
      else if (rights < lefts * 0.5) align = 'right';
    }
    return {
      x0,
      x1,
      y0: Math.min(...ls.map((l) => l.y0)),
      y1: Math.max(...ls.map((l) => l.y1)),
      text: ls.map((l) => l.text).join('\n'),
      translation: g.translation,
      lines: ls.length,
      lineH: median(ls.map((l) => l.y1 - l.y0)),
      bold: g.bold,
      align,
      vertical: false,
    };
  });
}

async function runPipeline(img, settings, profile) {
  if (settings.ocrMode === 'vision') return recognizeAndTranslate(profile, img, settings);
  const lines = await runOCR(img, settings.ocrLangs || 'eng');
  if (!lines.length) return [];
  const groups = await translateLines(profile, lines, settings);
  return groupsToBlocks(lines, groups);
}

async function translate(msg) {
  const settings = await loadSettings();
  const profile = activeProfile(settings);
  const key = [
    profile.provider, profile.model, settings.targetLang, settings.extraPrompt,
    settings.ocrMode, settings.ocrLangs, msg.key || msg.src,
  ].join('|');

  if (!msg.force) {
    const hit = await cacheGet(key);
    if (hit) return hit;
  }
  if (inflight.has(key)) return inflight.get(key);

  const job = (async () => {
    const img = await prepareImage({ src: msg.src, dataUrl: msg.dataUrl });
    const blocks = await runPipeline(img, settings, profile);
    analyzeColors(img.pixels, blocks);
    const result = { blocks, model: profile.model, at: Date.now() };
    await cacheSet(key, result);
    return result;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

// content script 通过长连接请求（长连接 + 心跳让 Service Worker 在等模型时不被回收）
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'itx') return;
  let alive = true;
  port.onDisconnect.addListener(() => (alive = false));
  port.onMessage.addListener(async (msg) => {
    if (msg.type !== 'translate') return;
    let reply;
    try {
      reply = { type: 'result', ok: true, ...(await translate(msg)) };
    } catch (e) {
      console.warn('[图片翻译]', e);
      reply = { type: 'result', ok: false, error: e.message || String(e) };
    }
    if (alive) port.postMessage(reply);
  });
});

// 设置页「测试一下」：走和网页里完全相同的流程，不读缓存
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'itx-test') return;
  (async () => {
    const settings = await loadSettings();
    const img = await prepareImage({ dataUrl: msg.dataUrl });
    const blocks = await runPipeline(img, settings, activeProfile(settings));
    analyzeColors(img.pixels, blocks);
    return blocks;
  })().then(
    (blocks) => sendResponse({ ok: true, blocks }),
    (e) => sendResponse({ ok: false, error: e.message || String(e) }),
  );
  return true;
});

// ---- 右键菜单 / 快捷键 / 工具栏图标 ----
chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.removeAll(() =>
    chrome.contextMenus.create({ id: 'itx-translate', title: '翻译图片中的文字', contexts: ['image'] }),
  );
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
  injectIntoOpenTabs();
});

// 安装 / 更新后，已经打开的网页不刷新也能用
async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  for (const tab of tabs) {
    if (!tab.id || tab.discarded) continue;
    chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['content.css'] }).catch(() => {});
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => {});
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'itx-translate' || !tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'ctx', srcUrl: info.srcUrl }, { frameId: info.frameId || 0 }).catch(() => {});
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'translate-hovered') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: 'hotkey' }).catch(() => {});
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
