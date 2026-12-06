import { PRESETS, LANGS, OCR_LANGS, DEFAULT_SETTINGS, loadSettings, activeProfile, listModels } from './lib/providers.js';

const $ = (id) => document.getElementById(id);
let settings = { ...DEFAULT_SETTINGS };

for (const [id, p] of Object.entries(PRESETS)) $('provider').add(new Option(p.label, id));
for (const l of LANGS) $('langList').append(new Option(l));
for (const [code, name] of OCR_LANGS) {
  const lab = document.createElement('label');
  lab.innerHTML = `<input type="checkbox" value="${code}" /> ${name}`;
  $('ocrLangs').append(lab);
}
const ocrModeInputs = [...document.querySelectorAll('input[name=ocrMode]')];
const syncOcrBox = () => ($('ocrLangBox').style.display = ocrModeInputs.find((i) => i.checked)?.value === 'vision' ? 'none' : '');
ocrModeInputs.forEach((i) => i.addEventListener('change', syncOcrBox));

function fillProvider() {
  const id = $('provider').value;
  const preset = PRESETS[id];
  const prof = settings.profiles?.[id] || {};
  $('apiKey').value = prof.apiKey || '';
  $('model').value = prof.model || preset.model || '';
  $('model').placeholder = preset.modelHint || preset.model || '';
  $('baseUrl').value = prof.baseUrl || preset.baseUrl || '';
  $('baseUrl').placeholder = preset.baseUrl || 'https://your-endpoint/v1';
  $('modelList').replaceChildren(...preset.models.map((m) => new Option(m)));
  $('modelHint').textContent = preset.modelHint || '可直接输入其它模型名。';
  $('keyHint').innerHTML = preset.keyUrl ? `在这里获取：<a href="${preset.keyUrl}" target="_blank" rel="noopener">${preset.keyUrl}</a>` : '';
}

function collect() {
  const id = $('provider').value;
  const profiles = { ...(settings.profiles || {}) };
  profiles[id] = {
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    baseUrl: $('baseUrl').value.trim(),
  };
  return {
    provider: id,
    profiles,
    targetLang: $('targetLang').value.trim() || '简体中文',
    extraPrompt: $('extraPrompt').value,
    autoViewer: $('autoViewer').checked,
    autoAll: $('autoAll').checked,
    ocrMode: ocrModeInputs.find((i) => i.checked)?.value || 'local',
    ocrLangs: [...$('ocrLangs').querySelectorAll('input:checked')].map((i) => i.value).join('+') || 'eng',
  };
}

function status(text, cls = '') {
  $('status').textContent = text;
  $('status').className = 'status ' + cls;
}

async function save() {
  settings = collect();
  await chrome.storage.local.set(settings);
  status('已保存', 'ok');
  setTimeout(() => $('status').textContent === '已保存' && status(''), 1500);
}

/** 画一张带英文的测试图，跑一遍完整流程，并把识别框画出来 */
async function test() {
  await save();
  const c = $('testCanvas');
  c.width = 640;
  c.height = 300;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, 640, 300);
  g.fillStyle = '#1d9bf0';
  g.fillRect(0, 0, 640, 70);
  g.fillStyle = '#fff';
  g.font = 'bold 30px Helvetica, Arial';
  g.fillText('Breaking News', 24, 46);
  g.fillStyle = '#0f1419';
  g.font = '22px Helvetica, Arial';
  g.fillText('The quick brown fox jumps over', 24, 125);
  g.fillText('the lazy dog near the river bank.', 24, 155);
  g.fillStyle = '#fde68a';
  g.fillRect(380, 210, 230, 60);
  g.fillStyle = '#7c2d12';
  g.font = 'bold 22px Helvetica, Arial';
  g.fillText('Sign up today!', 410, 248);

  $('preview').style.display = 'block';
  $('testOut').textContent = '';
  document.querySelectorAll('#preview .box').forEach((b) => b.remove());
  $('test').disabled = true;
  status('正在调用模型…');
  const t0 = performance.now();
  try {
    const r = await chrome.runtime.sendMessage({ type: 'itx-test', dataUrl: c.toDataURL('image/png') });
    if (!r?.ok) throw new Error(r?.error || '后台无响应');
    const blocks = r.blocks;
    const wrap = c.parentElement;
    for (const b of blocks) {
      const d = document.createElement('div');
      d.className = 'box';
      Object.assign(d.style, {
        left: b.x0 * 100 + '%',
        top: b.y0 * 100 + '%',
        width: (b.x1 - b.x0) * 100 + '%',
        height: (b.y1 - b.y0) * 100 + '%',
      });
      wrap.append(d);
    }
    $('testOut').textContent = blocks.map((b) => `${b.text}\n→ ${b.translation}`).join('\n\n') || '（没有识别到文字）';
    status(`成功：${blocks.length} 个文字块，用时 ${((performance.now() - t0) / 1000).toFixed(1)}s。红框是定位结果，越贴合文字效果越好。`, 'ok');
  } catch (e) {
    status('失败：' + e.message, 'err');
  } finally {
    $('test').disabled = false;
  }
}

$('provider').addEventListener('change', () => {
  // 切换前先暂存当前服务商填写的内容
  const prev = settings.provider;
  const p = settings.profiles || {};
  if (prev && prev !== $('provider').value) {
    p[prev] = { apiKey: $('apiKey').value.trim(), model: $('model').value.trim(), baseUrl: $('baseUrl').value.trim() };
    settings.profiles = p;
  }
  settings.provider = $('provider').value;
  fillProvider();
});
$('toggleKey').addEventListener('click', () => {
  const show = $('apiKey').type === 'password';
  $('apiKey').type = show ? 'text' : 'password';
  $('toggleKey').textContent = show ? '隐藏' : '显示';
});
$('save').addEventListener('click', save);
$('fetchModels').addEventListener('click', async () => {
  const btn = $('fetchModels');
  btn.disabled = true;
  btn.textContent = '获取中…';
  try {
    const models = await listModels(activeProfile(collect()));
    $('modelList').replaceChildren(...models.map((m) => new Option(m)));
    $('modelHint').textContent = models.length
      ? `共 ${models.length} 个可用模型：点输入框可下拉选择（清空输入框能看到全部）。需选支持图片输入的模型。`
      : '没有拿到模型列表，请手动填写。';
    if (models.length) {
      $('model').value = '';
      $('model').focus();
    }
  } catch (e) {
    $('modelHint').textContent = '获取失败：' + e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '获取模型列表';
  }
});
$('test').addEventListener('click', test);

settings = await loadSettings();
$('provider').value = PRESETS[settings.provider] ? settings.provider : 'gemini';
$('targetLang').value = settings.targetLang;
$('extraPrompt').value = settings.extraPrompt;
$('autoViewer').checked = settings.autoViewer;
$('autoAll').checked = settings.autoAll;
ocrModeInputs.forEach((i) => (i.checked = i.value === (settings.ocrMode || 'local')));
const langSet = new Set((settings.ocrLangs || 'eng').split('+'));
$('ocrLangs').querySelectorAll('input').forEach((i) => (i.checked = langSet.has(i.value)));
syncOcrBox();
fillProvider();
