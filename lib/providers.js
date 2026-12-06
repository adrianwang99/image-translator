// 服务商预设 + 设置读写（background / options 共用）

export const PRESETS = {
  gemini: {
    label: 'Google Gemini（推荐：文字定位最准）',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-3.5-flash-lite',
    models: ['gemini-3.5-flash-lite'],
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  openai: {
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1-mini',
    models: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-4o', 'gpt-4o-mini'],
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  anthropic: {
    label: 'Anthropic Claude',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-opus-5-5',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  deepseek: {
    label: 'DeepSeek 深度求索',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    models: ['deepseek-chat'],
    modelHint: '「本地 OCR 定位」模式下可直接用（只发文字）；「大模型视觉定位」模式需要支持图片的模型',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  openrouter: {
    label: 'OpenRouter（一个 Key 用各家模型）',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-3.5-flash-lite',
    models: ['google/gemini-3.5-flash-lite', 'openai/gpt-4.1-mini', 'anthropic/claude-sonnet-5-5', 'qwen/qwen2.5-vl-72b-instruct'],
    keyUrl: 'https://openrouter.ai/keys',
  },
  dashscope: {
    label: '阿里云百炼 · 通义千问 VL',
    kind: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-vl-max',
    models: ['qwen-vl-max', 'qwen-vl-plus', 'qwen2.5-vl-72b-instruct'],
    keyUrl: 'https://bailian.console.aliyun.com/',
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow',
    kind: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-VL-72B-Instruct',
    models: ['Qwen/Qwen2.5-VL-72B-Instruct', 'Qwen/Qwen2.5-VL-32B-Instruct'],
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  },
  ark: {
    label: '火山方舟 · 豆包视觉',
    kind: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: '',
    models: [],
    modelHint: '填写推理接入点 ID（ep-xxxx）或视觉模型名',
    keyUrl: 'https://console.volcengine.com/ark',
  },
  custom: {
    label: '自定义（OpenAI 兼容接口）',
    kind: 'openai',
    baseUrl: '',
    model: '',
    models: [],
    modelHint: '必须是支持图片输入的视觉模型',
  },
};

export const LANGS = ['简体中文', '繁體中文', 'English', '日本語', '한국어', 'Español', 'Français', 'Deutsch', 'Русский'];

export const DEFAULT_SETTINGS = {
  provider: 'gemini',
  profiles: {}, // { [provider]: { apiKey, model, baseUrl } }
  targetLang: '简体中文',
  autoViewer: true, // 推特点开大图 / 直接打开图片时自动翻译
  autoAll: false, // 页面上滚动到的大图都自动翻译（耗 token）
  extraPrompt: '',
  ocrMode: 'local', // local：本地 OCR 精确定位 + 模型只翻译文字；vision：视觉模型一步完成定位和翻译
  ocrLangs: 'eng', // 本地 OCR 识别的原文语言（Tesseract 语言代码，用 + 连接）
};

export const OCR_LANGS = [
  ['eng', '英语'], ['jpn', '日语'], ['kor', '韩语'], ['chi_sim', '简体中文'], ['chi_tra', '繁体中文'],
  ['fra', '法语'], ['deu', '德语'], ['spa', '西班牙语'], ['rus', '俄语'], ['por', '葡萄牙语'], ['ita', '意大利语'],
  ['vie', '越南语'], ['tha', '泰语'], ['ara', '阿拉伯语'],
];

// 已下线的旧默认模型：读取设置时自动换成新的默认值
const RETIRED_MODELS = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite', 'google/gemini-2.5-flash'];

export async function loadSettings() {
  const s = { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(DEFAULT_SETTINGS)) };
  for (const [id, prof] of Object.entries(s.profiles || {})) {
    if (prof && RETIRED_MODELS.includes(prof.model) && PRESETS[id]) prof.model = PRESETS[id].model;
  }
  return s;
}

/** 从服务商拉取可用模型列表 */
export async function listModels(profile) {
  if (!profile.apiKey) throw new Error('先填写 API Key');
  let url, headers = {};
  if (profile.kind === 'gemini') {
    url = `${profile.baseUrl}/models?pageSize=1000`;
    headers['x-goog-api-key'] = profile.apiKey;
  } else if (profile.kind === 'anthropic') {
    url = `${profile.baseUrl}/v1/models?limit=1000`;
    headers = { 'x-api-key': profile.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
  } else {
    url = `${profile.baseUrl}/models`;
    headers.authorization = `Bearer ${profile.apiKey}`;
  }
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}：${data?.error?.message || data?.message || ''}`);
  if (profile.kind === 'gemini') {
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, ''))
      .filter((n) => /gemini/i.test(n) && !/embedding|tts|image-generation|audio|live/i.test(n));
  }
  return (data.data || []).map((m) => m.id).filter(Boolean).sort();
}

/** 合并出当前生效的服务商配置 */
export function activeProfile(s) {
  const preset = PRESETS[s.provider] || PRESETS.custom;
  const p = (s.profiles && s.profiles[s.provider]) || {};
  return {
    provider: s.provider,
    kind: preset.kind,
    apiKey: (p.apiKey || '').trim(),
    model: (p.model || preset.model || '').trim(),
    baseUrl: (p.baseUrl || preset.baseUrl || '').trim().replace(/\/+$/, ''),
  };
}
