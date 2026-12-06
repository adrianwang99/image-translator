(() => {
  // 扩展更新后会重新注入：让旧实例失效，只保留最新的
  const INSTANCE = Math.random().toString(36).slice(2);
  window.__itxInstance = INSTANCE;
  const stale = () => window.__itxInstance !== INSTANCE;
  document.getElementById('__itx_ui')?.remove();

  const MIN_W = 100;
  const MIN_H = 60;
  const isTwitter = /(^|\.)(x|twitter)\.com$/.test(location.hostname);

  /** img -> { img, key, src, state, result, overlay, showing, ... } */
  const entries = new WeakMap();
  /** key -> result，用于推特虚拟列表回收 DOM 后重新贴上译文 */
  const results = new Map();
  /** key -> Promise，同一张图并发请求只发一次 */
  const pending = new Map();
  const autoTried = new Set();

  let opts = { autoViewer: true, autoAll: false };
  chrome.storage.local.get(opts).then((v) => {
    opts = v;
    scheduleScan();
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    for (const k of Object.keys(opts)) if (ch[k]) opts[k] = ch[k].newValue;
    scheduleScan();
  });

  // ---------- 工具 ----------
  const srcOf = (img) => img.currentSrc || img.src || '';
  function keyOf(src) {
    try {
      const u = new URL(src, location.href);
      if (u.hostname === 'pbs.twimg.com') return u.origin + u.pathname + '?' + (u.searchParams.get('format') || '');
      return u.href;
    } catch {
      return src;
    }
  }
  function eligible(img, minW = MIN_W, minH = MIN_H) {
    if (!(img instanceof HTMLImageElement) || !img.isConnected) return false;
    const src = srcOf(img);
    if (!src || /\.svg(\?|#|$)/i.test(src) || src.startsWith('data:image/svg')) return false;
    if (/\/(emoji|profile_images)\//.test(src)) return false;
    if (!img.complete || img.naturalWidth < 80 || img.naturalHeight < 30) return false;
    const r = img.getBoundingClientRect();
    return r.width >= minW && r.height >= minH;
  }
  const rgb = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  function blobToDataUrl(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  // ---------- 和后台通信 ----------
  function requestTranslate(payload) {
    return new Promise((resolve, reject) => {
      let port;
      try {
        port = chrome.runtime.connect({ name: 'itx' });
      } catch {
        reject(new Error('扩展已更新，请刷新页面'));
        return;
      }
      let done = false;
      const ping = setInterval(() => {
        try { port.postMessage({ type: 'ping' }); } catch { /* ignore */ }
      }, 10000);
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        clearInterval(ping);
        try { port.disconnect(); } catch { /* ignore */ }
        fn(v);
      };
      port.onMessage.addListener((m) => {
        if (m.type !== 'result') return;
        if (m.ok) finish(resolve, { blocks: m.blocks || [], model: m.model });
        else finish(reject, new Error(m.error || '翻译失败'));
      });
      port.onDisconnect.addListener(() =>
        finish(reject, new Error(chrome.runtime.lastError?.message || '后台连接中断，请重试')),
      );
      port.postMessage({ type: 'translate', ...payload });
    });
  }

  async function fetchResult(e, force) {
    if (!force && results.has(e.key)) return results.get(e.key);
    if (!force && pending.has(e.key)) return pending.get(e.key);
    const p = (async () => {
      const payload = { src: e.src, key: e.key, force };
      if (e.src.startsWith('blob:')) payload.dataUrl = await blobToDataUrl(await (await fetch(e.src)).blob());
      const r = await requestTranslate(payload);
      results.set(e.key, r);
      return r;
    })();
    pending.set(e.key, p);
    try {
      return await p;
    } finally {
      pending.delete(e.key);
    }
  }

  // ---------- 主流程 ----------
  function getEntry(img) {
    const src = srcOf(img);
    const key = keyOf(src);
    let e = entries.get(img);
    if (e && e.key !== key) {
      destroy(e);
      e = null;
    }
    if (!e) {
      e = { img, key, src, state: 'idle', showing: true };
      entries.set(img, e);
    }
    return e;
  }

  async function translate(img, { force = false, auto = false } = {}) {
    const e = getEntry(img);
    if (e.state === 'loading') return;
    if ((e.state === 'done' || e.state === 'empty') && !force) return;
    e.state = 'loading';
    e.error = null;
    ensureOverlay(e);
    renderBadge(e);
    refreshBar();
    try {
      const r = await fetchResult(e, force);
      if (entries.get(img) !== e) return;
      e.result = r;
      e.state = r.blocks.length ? 'done' : 'empty';
      e.showing = true;
      renderBlocks(e);
      if (!r.blocks.length && !auto) toast('没有发现需要翻译的文字');
    } catch (err) {
      if (entries.get(img) !== e) return;
      e.state = 'error';
      e.error = err.message;
      renderBadge(e);
      if (!auto || isViewerImage(img)) toast('翻译失败：' + err.message, true);
    }
    refreshBar();
  }

  function applyCached(img, r) {
    const e = getEntry(img);
    if (e.state === 'loading') return;
    e.result = r;
    e.state = r.blocks.length ? 'done' : 'empty';
    if (e.state === 'done') renderBlocks(e);
  }

  function toggle(img) {
    const e = entries.get(img);
    if (!e || e.state !== 'done') return translate(img);
    e.showing = !e.showing;
    e.overlay?.classList.toggle('__itx_hidden', !e.showing);
    refreshBar();
  }

  // ---------- 覆盖层渲染 ----------
  function ensureOverlay(e) {
    if (e.overlay?.isConnected && e.overlay.previousElementSibling === e.img) return;
    e.overlay?.remove();
    const ov = document.createElement('div');
    ov.className = '__itx_overlay';
    ov.setAttribute('aria-hidden', 'true');
    e.img.insertAdjacentElement('afterend', ov);
    e.overlay = ov;
    if (!e.ro) {
      e.ro = new ResizeObserver(() => layout(e));
      e.ro.observe(e.img);
      e.mo = new MutationObserver(() => {
        if (keyOf(srcOf(e.img)) !== e.key) destroy(e);
      });
      e.mo.observe(e.img, { attributes: true, attributeFilter: ['src', 'srcset'] });
    }
  }

  function destroy(e) {
    e.ro?.disconnect();
    e.mo?.disconnect();
    e.overlay?.remove();
    e.overlay = null;
    if (entries.get(e.img) === e) entries.delete(e.img);
  }

  function renderBadge(e) {
    ensureOverlay(e);
    const ov = e.overlay;
    ov.textContent = '';
    ov.classList.remove('__itx_hidden');
    if (e.state === 'loading') {
      ov.innerHTML = '<div class="__itx_scan"></div><div class="__itx_badge"><span class="__itx_spin"></span><span>正在识别翻译…</span></div>';
    } else if (e.state === 'error') {
      const b = document.createElement('div');
      b.className = '__itx_badge __itx_err';
      b.textContent = '翻译失败：' + e.error;
      ov.append(b);
      setTimeout(() => {
        if (e.state === 'error' && b.isConnected) b.remove();
      }, 5000);
    }
    layout(e);
  }

  function renderBlocks(e) {
    ensureOverlay(e);
    const ov = e.overlay;
    ov.textContent = '';
    ov.classList.toggle('__itx_hidden', !e.showing);
    if (e.state !== 'done') return;
    const canvas = document.createElement('div');
    canvas.className = '__itx_canvas';
    for (const b of e.result.blocks) {
      const el = document.createElement('div');
      el.className = '__itx_block' + (b.busy ? ' __itx_busy' : '');
      el.style.setProperty('background', rgb(b.bg, b.busy ? 0.82 : 1), 'important');
      if (!b.busy) el.style.setProperty('box-shadow', `0 0 3px 1px ${rgb(b.bg)}`, 'important');
      const t = document.createElement('div');
      t.className = '__itx_text';
      t.textContent = b.translation;
      t.style.setProperty('color', rgb(b.fg), 'important');
      t.style.setProperty('font-weight', b.bold ? '700' : '500', 'important');
      t.style.setProperty('text-align', b.align, 'important');
      t.style.setProperty(
        'justify-content',
        { left: 'flex-start', center: 'center', right: 'flex-end' }[b.align] || 'flex-start',
        'important',
      );
      if (b.vertical) t.style.setProperty('writing-mode', 'vertical-rl', 'important');
      el.append(t);
      el._b = b;
      canvas.append(el);
    }
    ov.append(canvas);
    layout(e);
  }

  /** 计算图片内容在 <img> 盒子里的实际显示区域（处理 object-fit / 推特的 background-size: cover） */
  function contentRect(img) {
    const W = img.offsetWidth;
    const H = img.offsetHeight;
    const nw = img.naturalWidth || W;
    const nh = img.naturalHeight || H;
    const cs = getComputedStyle(img);
    let fit = cs.objectFit;
    let pos = cs.objectPosition;
    // 推特：<img> 透明，真正显示的是兄弟节点的 background-image
    if (parseFloat(cs.opacity) === 0) {
      const sib = img.previousElementSibling || img.parentElement?.firstElementChild;
      if (sib && sib !== img) {
        const ss = getComputedStyle(sib);
        if (/url\(/.test(ss.backgroundImage)) {
          fit = ss.backgroundSize === 'contain' ? 'contain' : ss.backgroundSize === 'cover' ? 'cover' : 'fill';
          pos = ss.backgroundPosition;
        }
      }
    }
    let sx, sy;
    if (fit === 'cover') sx = sy = Math.max(W / nw, H / nh);
    else if (fit === 'contain') sx = sy = Math.min(W / nw, H / nh);
    else if (fit === 'scale-down') sx = sy = Math.min(1, W / nw, H / nh);
    else if (fit === 'none') sx = sy = 1;
    else { sx = W / nw; sy = H / nh; }
    const cw = nw * sx;
    const ch = nh * sy;
    const [px, py] = (pos || '50% 50%').split(/\s+/).map((v) => {
      if (v === 'left' || v === 'top') return 0;
      if (v === 'right' || v === 'bottom') return 1;
      if (v === 'center') return 0.5;
      if (v.endsWith('%')) return parseFloat(v) / 100;
      return NaN;
    });
    const dx = Number.isFinite(px) ? (W - cw) * px : (W - cw) / 2;
    const dy = Number.isFinite(py) ? (H - ch) * py : (H - ch) / 2;
    return { W, H, dx, dy, cw, ch };
  }

  function fitFont(el, t, maxFs) {
    let lo = 5;
    let hi = Math.max(lo + 1, maxFs);
    const fits = (fs) => {
      t.style.setProperty('font-size', fs + 'px', 'important');
      return t.scrollHeight <= t.clientHeight + 1 && t.scrollWidth <= t.clientWidth + 1;
    };
    if (fits(hi)) return;
    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
    fits(lo);
  }

  function layout(e) {
    const { img, overlay: ov } = e;
    if (!ov || !ov.isConnected) return;
    const set = (el, k, v) => el.style.setProperty(k, v, 'important');
    set(ov, 'left', img.offsetLeft + 'px');
    set(ov, 'top', img.offsetTop + 'px');
    set(ov, 'width', img.offsetWidth + 'px');
    set(ov, 'height', img.offsetHeight + 'px');
    const br = getComputedStyle(img).borderRadius;
    if (br && br !== '0px') set(ov, 'border-radius', br);
    const canvas = ov.querySelector('.__itx_canvas');
    if (!canvas || !img.offsetWidth) return;
    const { dx, dy, cw, ch } = contentRect(img);
    set(canvas, 'left', dx + 'px');
    set(canvas, 'top', dy + 'px');
    set(canvas, 'width', cw + 'px');
    set(canvas, 'height', ch + 'px');
    for (const el of canvas.children) {
      const b = el._b;
      const bw = (b.x1 - b.x0) * cw;
      const bh = (b.y1 - b.y0) * ch;
      const lineH = b.lineH ? b.lineH * ch : b.vertical ? bw / b.lines : bh / b.lines;
      const pad = Math.min(10, Math.max(1.5, lineH * 0.2));
      set(el, 'left', b.x0 * cw - pad + 'px');
      set(el, 'top', b.y0 * ch - pad + 'px');
      set(el, 'width', bw + pad * 2 + 'px');
      set(el, 'height', bh + pad * 2 + 'px');
      set(el, 'padding', pad * 0.6 + 'px');
      fitFont(el, el.firstChild, Math.min(lineH * (b.lineH ? 1.05 : 0.95), Math.max(bw, bh)));
    }
  }

  // ---------- 悬浮按钮（Shadow DOM，样式与网页隔离） ----------
  const host = document.createElement('div');
  host.id = '__itx_ui';
  host.style.cssText = 'position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;z-index:2147483647!important;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  :host { all: initial; }
  .bar { position: fixed; display: flex; gap: 4px; align-items: center; font: 600 12px/1 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .bar[hidden] { display: none; }
  button { all: unset; box-sizing: border-box; cursor: pointer; height: 28px; min-width: 28px; padding: 0 10px; border-radius: 14px;
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    background: rgba(15,20,25,.82); color: #fff; backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
    box-shadow: 0 1px 4px rgba(0,0,0,.3); transition: background .15s, transform .1s; white-space: nowrap; }
  button:hover { background: rgba(29,155,240,.95); }
  button:active { transform: scale(.94); }
  button.sub { padding: 0; width: 28px; font-size: 14px; }
  button[hidden] { display: none; }
  .spin { width: 10px; height: 10px; border: 2px solid rgba(255,255,255,.35); border-top-color: #fff; border-radius: 50%; animation: r .8s linear infinite; }
  @keyframes r { to { transform: rotate(360deg); } }
  .toast { position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%); max-width: min(520px, 90vw);
    padding: 10px 16px; border-radius: 10px; background: rgba(15,20,25,.92); color: #fff;
    font: 500 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.3); }
  .toast.err { background: rgba(190,35,35,.95); }
  .toast[hidden] { display: none; }
</style>
<div class="bar" hidden>
  <button class="sub copy" title="复制全部译文" hidden>⧉</button>
  <button class="sub retry" title="重新翻译" hidden>↻</button>
  <button class="main"></button>
</div>
<div class="toast" hidden></div>`;
  const bar = root.querySelector('.bar');
  const btnMain = root.querySelector('.main');
  const btnRetry = root.querySelector('.retry');
  const btnCopy = root.querySelector('.copy');
  const toastEl = root.querySelector('.toast');
  (document.body || document.documentElement).append(host);

  let hoverImg = null;
  let hideTimer = 0;
  let toastTimer = 0;
  let mx = -1;
  let my = -1;
  let raf = 0;

  function toast(msg, err = false) {
    toastEl.textContent = msg;
    toastEl.className = 'toast' + (err ? ' err' : '');
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), err ? 5000 : 2200);
  }

  function refreshBar() {
    if (!hoverImg) {
      bar.hidden = true;
      return;
    }
    const e = entries.get(hoverImg);
    const st = e?.state || 'idle';
    btnRetry.hidden = !(st === 'done' || st === 'empty' || st === 'error');
    btnCopy.hidden = st !== 'done';
    btnMain.title = '';
    if (st === 'loading') btnMain.innerHTML = '<span class="spin"></span>翻译中';
    else if (st === 'done') {
      btnMain.textContent = e.showing ? '看原图' : '看译文';
      btnMain.title = '切换原图 / 译文（Alt+T）';
    } else if (st === 'empty') btnMain.textContent = '无需翻译';
    else if (st === 'error') {
      btnMain.textContent = '重试';
      btnMain.title = e.error || '';
    } else {
      btnMain.textContent = '译';
      btnMain.title = '翻译图片中的文字（Alt+T）';
    }
    bar.hidden = false;
    placeBar();
  }

  function placeBar() {
    if (!hoverImg || bar.hidden) return;
    const r = hoverImg.getBoundingClientRect();
    const bw = bar.offsetWidth || 40;
    const right = Math.min(r.right, innerWidth) - 8;
    const top = Math.max(r.top, 0) + 8;
    bar.style.left = Math.max(r.left + 8, right - bw) + 'px';
    bar.style.top = Math.min(top, r.bottom - 36) + 'px';
  }

  /** 元素是否会把下面的图片挡住（有不透明背景） */
  function isOpaque(el) {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.3) return false;
    if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
    const m = cs.backgroundColor.match(/rgba?\(([^)]+)\)/);
    if (!m) return false;
    const parts = m[1].split(/[ ,/]+/).filter(Boolean);
    const alpha = parts.length > 3 ? parseFloat(parts[3]) : 1;
    return alpha > 0.5;
  }

  const contains = (img, x, y) => {
    const r = img.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };

  /**
   * 找鼠标下方的图片。
   * - 推特的 <img> 是透明的、真正显示的是兄弟 div 的背景图，所以也从「背景图 div 的兄弟」里找
   * - 某些站点 <img> 设了 pointer-events:none，elementsFromPoint 拿不到，同样靠兄弟/子元素兜底
   * - 图片上面盖着不透明的东西（弹窗遮罩等）时不算
   */
  function imageAt(x, y) {
    const els = document.elementsFromPoint(x, y);
    for (let i = 0; i < Math.min(els.length, 12); i++) {
      const el = els[i];
      if (el === host || el.classList?.contains('__itx_overlay') || el.closest?.('.__itx_overlay')) continue;
      let img = null;
      if (el.tagName === 'IMG') img = el;
      else {
        const sibs = el.parentElement ? [...el.parentElement.children] : [];
        img = sibs.find((c) => c.tagName === 'IMG' && contains(c, x, y)) ||
          [...el.children].find((c) => c.tagName === 'IMG' && contains(c, x, y)) || null;
      }
      if (img) {
        if (!eligible(img)) {
          if (el.tagName === 'IMG') return null;
          continue;
        }
        const scope = img.parentElement?.parentElement || img.parentElement;
        for (let j = 0; j < i; j++) {
          const above = els[j];
          if (above.contains(img) || (scope && scope.contains(above))) continue;
          if (isOpaque(above)) return null;
        }
        return img;
      }
      // 已经被不透明的东西完全挡住了，下面的图片不再考虑
      if (isOpaque(el) && el.tagName !== 'IMG') {
        const r = el.getBoundingClientRect();
        if (r.width > 200 && r.height > 200) return null;
      }
    }
    return null;
  }

  function onPointer() {
    raf = 0;
    if (stale()) return;
    if (mx < 0) return;
    const top = document.elementFromPoint(mx, my);
    if (top === host) {
      clearTimeout(hideTimer);
      return;
    }
    const img = imageAt(mx, my);
    if (img) {
      clearTimeout(hideTimer);
      if (img !== hoverImg) {
        hoverImg = img;
        refreshBar();
      }
      return;
    }
    if (hoverImg && !hideTimer) {
      hideTimer = setTimeout(() => {
        hideTimer = 0;
        hoverImg = null;
        refreshBar();
      }, 250);
    }
  }

  document.addEventListener(
    'mousemove',
    (ev) => {
      mx = ev.clientX;
      my = ev.clientY;
      if (!raf) raf = requestAnimationFrame(onPointer);
    },
    { passive: true, capture: true },
  );
  addEventListener('scroll', () => requestAnimationFrame(() => (hoverImg ? onPointer() || placeBar() : 0)), {
    passive: true,
    capture: true,
  });

  // 按钮事件：彻底拦住，避免触发推特打开大图/跳转
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick']) {
    bar.addEventListener(type, (ev) => {
      ev.stopPropagation();
      if (type !== 'click') return;
      ev.preventDefault();
      const img = hoverImg;
      if (!img) return;
      const btn = ev.target.closest('button');
      if (btn === btnMain) toggle(img);
      else if (btn === btnRetry) translate(img, { force: true });
      else if (btn === btnCopy) {
        const e = entries.get(img);
        const text = (e?.result?.blocks || []).map((b) => b.translation).join('\n\n');
        navigator.clipboard.writeText(text).then(
          () => toast('已复制译文'),
          () => toast('复制失败', true),
        );
      }
    });
  }

  // ---------- 右键菜单 / 快捷键 ----------
  let ctxPoint = null;
  document.addEventListener('contextmenu', (ev) => (ctxPoint = [ev.clientX, ev.clientY]), true);

  chrome.runtime.onMessage.addListener((msg) => {
    if (stale()) return;
    if (msg.type === 'hotkey') {
      if (hoverImg) toggle(hoverImg);
      else toast('把鼠标移到图片上再按 Alt+T');
    } else if (msg.type === 'ctx') {
      let img = null;
      if (ctxPoint) {
        img = document.elementsFromPoint(...ctxPoint).find((el) => el.tagName === 'IMG' && eligible(el, 1, 1));
      }
      if (!img && msg.srcUrl) img = [...document.images].find((i) => srcOf(i) === msg.srcUrl || i.src === msg.srcUrl);
      if (img) translate(img, { force: entries.get(img)?.state === 'error' });
      else toast('没找到这张图片', true);
    }
  });

  // ---------- 自动翻译 & 重新贴上缓存译文 ----------
  function isViewerImage(img) {
    if (isTwitter) return !!img.closest('[aria-modal="true"]') && srcOf(img).includes('/media/');
    // 直接在标签页里打开的图片
    return document.contentType?.startsWith('image/') && document.images.length === 1;
  }

  const io = new IntersectionObserver(
    (list) => {
      for (const it of list) {
        if (!it.isIntersecting || !opts.autoAll) continue;
        const img = it.target;
        io.unobserve(img);
        const key = keyOf(srcOf(img));
        if (autoTried.has(key) || !eligible(img, 200, 120)) continue;
        autoTried.add(key);
        translate(img, { auto: true });
      }
    },
    { threshold: 0.5 },
  );

  let scanTimer = 0;
  function scheduleScan() {
    if (!scanTimer) scanTimer = setTimeout(scan, 300);
  }
  function scan() {
    scanTimer = 0;
    if (stale()) return;
    for (const img of document.images) {
      const e = entries.get(img);
      if (e?.overlay?.isConnected && e.key === keyOf(srcOf(img))) continue;
      if (!img.complete || !img.naturalWidth) continue;
      const key = keyOf(srcOf(img));
      const r = results.get(key);
      if (r) {
        if (r.blocks.length && eligible(img, 40, 30)) applyCached(img, r);
        continue;
      }
      if (e) continue;
      if (opts.autoViewer && !autoTried.has(key) && isViewerImage(img) && eligible(img, 150, 80)) {
        autoTried.add(key);
        translate(img, { auto: true });
        continue;
      }
      if (opts.autoAll && !autoTried.has(key) && !img.__itxObserved) {
        img.__itxObserved = true;
        io.observe(img);
      }
    }
  }
  new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('load', (ev) => ev.target?.tagName === 'IMG' && scheduleScan(), true);
  scheduleScan();
})();
