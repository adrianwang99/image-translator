// 调用视觉大模型：识别图中文字的位置 + 翻译。返回归一化坐标（0~1）的文字块。

const SYSTEM_PROMPT = `You are a precise OCR + translation engine used to overlay translations on top of images.
You always answer with a single JSON object and nothing else.`;

function userPrompt({ w, h, targetLang, extraPrompt }) {
  return `The image is ${w}x${h} pixels.

Task: find every piece of readable text in the image that is NOT already written in ${targetLang}, and translate it into ${targetLang}.

Group text into blocks the way a designer laid it out: one paragraph, one title, one speech bubble, one caption, one button label = one block. Never merge text from different columns, bubbles or panels into one block. Each line of a chat screenshot / tweet screenshot that belongs to the same paragraph stays in the same block.

For each block return:
- "box_2d": [ymin, xmin, ymax, xmax] — a TIGHT bounding box around the original glyphs of the whole block, coordinates normalized to 0-1000 (0,0 = top-left, 1000,1000 = bottom-right of the image).
- "text": the original text exactly as written.
- "translation": a natural, fluent ${targetLang} translation that fits the context of the whole image. Keep @handles, #hashtags, URLs, numbers, code, product names and proper nouns unchanged when appropriate. Keep line breaks only where the original has intentional breaks (e.g. list items).
- "lines": number of text lines the original block occupies.
- "bold": true if the original is bold / a heading.
- "align": "left", "center" or "right".
- "vertical": true only if the original text is written vertically.

Skip: text already in ${targetLang}; tiny unreadable text; logos and watermarks; single characters that are part of a drawing.
${extraPrompt ? `\nAdditional instructions from the user:\n${extraPrompt}\n` : ''}
Respond with ONLY this JSON (no markdown fences):
{"blocks":[{"box_2d":[ymin,xmin,ymax,xmax],"text":"...","translation":"...","lines":1,"bold":false,"align":"left","vertical":false}]}
If there is no text that needs translation, respond {"blocks":[]}.`;
}

class ApiError extends Error {}

async function postJSON(url, headers, body) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new ApiError(`网络请求失败：${e.message}（检查 Base URL / 代理）`);
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || data?.error || text.slice(0, 300);
    const err = new ApiError(`HTTP ${res.status}：${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    err.status = res.status;
    err.raw = text;
    throw err;
  }
  if (!data) throw new ApiError('接口返回的不是 JSON：' + text.slice(0, 200));
  return data;
}

async function callOpenAI(p, img, prompt, system = SYSTEM_PROMPT) {
  const data = await postJSON(
    `${p.baseUrl}/chat/completions`,
    { authorization: `Bearer ${p.apiKey}` },
    {
      model: p.model,
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: img
            ? [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.b64}`, detail: 'high' } },
              ]
            : prompt,
        },
      ],
    },
  );
  const c = data.choices?.[0]?.message?.content;
  if (Array.isArray(c)) return c.map((x) => x.text || '').join('');
  if (typeof c !== 'string') throw new ApiError('模型没有返回内容：' + JSON.stringify(data).slice(0, 200));
  return c;
}

async function callAnthropic(p, img, prompt, system = SYSTEM_PROMPT) {
  const headers = {
    'x-api-key': p.apiKey,
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  const body = {
    model: p.model,
    max_tokens: 16000,
    system,
    // OCR + 翻译不需要深度思考：低 effort 更快更省
    output_config: { effort: 'low' },
    messages: [
      {
        role: 'user',
        content: img
          ? [
              { type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } },
              { type: 'text', text: prompt },
            ]
          : prompt,
      },
    ],
  };
  let data;
  try {
    data = await postJSON(`${p.baseUrl}/v1/messages`, headers, body);
  } catch (e) {
    // 旧模型不支持 effort：去掉后重试一次
    if (e.status === 400 && /effort|output_config/i.test(e.message)) {
      delete body.output_config;
      data = await postJSON(`${p.baseUrl}/v1/messages`, headers, body);
    } else throw e;
  }
  if (data.stop_reason === 'refusal') throw new ApiError('模型拒绝处理这张图片');
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callGemini(p, img, prompt, system = SYSTEM_PROMPT) {
  const data = await postJSON(
    `${p.baseUrl}/models/${encodeURIComponent(p.model)}:generateContent`,
    { 'x-goog-api-key': p.apiKey },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [
        {
          role: 'user',
          parts: img ? [{ inline_data: { mime_type: img.mime, data: img.b64 } }, { text: prompt }] : [{ text: prompt }],
        },
      ],
      generationConfig: { responseMimeType: 'application/json' },
    },
  );
  const cand = data.candidates?.[0];
  if (!cand) throw new ApiError('Gemini 没有返回结果：' + (data.promptFeedback?.blockReason || JSON.stringify(data).slice(0, 200)));
  return (cand.content?.parts || []).filter((x) => !x.thought && x.text).map((x) => x.text).join('');
}

function extractJSON(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  try { return JSON.parse(t); } catch { /* 继续尝试 */ }
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch { /* ignore */ }
  }
  const a2 = t.indexOf('[');
  const b2 = t.lastIndexOf(']');
  if (a2 >= 0 && b2 > a2) {
    try { return { blocks: JSON.parse(t.slice(a2, b2 + 1)) }; } catch { /* ignore */ }
  }
  throw new ApiError('无法解析模型输出：' + t.slice(0, 200));
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** 把模型给的坐标统一成 {x0,y0,x1,y1}（0~1） */
function normalizeBlocks(raw, w, h) {
  const list = Array.isArray(raw) ? raw : raw?.blocks || raw?.items || [];
  const boxes = list.map((b) => b.box_2d || b.box || b.bbox).filter((x) => Array.isArray(x) && x.length === 4);
  // 有的模型（如部分 Qwen）返回像素坐标：超过 1000 就按像素处理
  const maxV = Math.max(0, ...boxes.flat().map(Number).filter(Number.isFinite));
  const pixel = maxV > 1000.5;
  const out = [];
  for (const b of list) {
    const box = b.box_2d || b.box || b.bbox;
    const tr = (b.translation ?? b.translated ?? '').toString().trim();
    if (!Array.isArray(box) || box.length !== 4 || !tr) continue;
    let [ymin, xmin, ymax, xmax] = box.map(Number);
    if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) continue;
    if (pixel) { ymin /= h; ymax /= h; xmin /= w; xmax /= w; } else { ymin /= 1000; ymax /= 1000; xmin /= 1000; xmax /= 1000; }
    if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
    if (xmin > xmax) [xmin, xmax] = [xmax, xmin];
    const x0 = clamp01(xmin), y0 = clamp01(ymin), x1 = clamp01(xmax), y1 = clamp01(ymax);
    if (x1 - x0 < 0.004 || y1 - y0 < 0.004) continue;
    out.push({
      x0, y0, x1, y1,
      text: String(b.text ?? ''),
      translation: tr,
      lines: Math.max(1, Math.round(Number(b.lines) || 1)),
      bold: !!b.bold,
      align: ['left', 'center', 'right'].includes(b.align) ? b.align : 'left',
      vertical: !!b.vertical,
    });
  }
  return out;
}

function checkProfile(profile) {
  if (!profile.apiKey) throw new ApiError('还没有配置 API Key：点击扩展图标进入设置');
  if (!profile.model) throw new ApiError('还没有填写模型名称');
  if (!profile.baseUrl) throw new ApiError('还没有填写 Base URL');
}

const CALLERS = { openai: callOpenAI, anthropic: callAnthropic, gemini: callGemini };

const LINES_SYSTEM = `You translate text that OCR extracted from an image, so the translation can be drawn back on top of the original text.
You always answer with a single JSON object and nothing else.`;

/**
 * 「本地 OCR 定位」模式：只把 OCR 出来的行（文字 + 位置）发给模型，纯文本请求。
 * 模型负责：把属于同一句/同一段的行合成一组、修正明显的 OCR 错字、翻译、跳过不需要翻译的行。
 * @param {{id:number,text:string,x0,y0,x1,y1}[]} lines 归一化坐标
 * @returns {Promise<{ids:number[],translation:string,bold:boolean}[]>}
 */
export async function translateLines(profile, lines, { targetLang, extraPrompt }) {
  checkProfile(profile);
  const list = lines.map((l) => ({
    id: l.id,
    text: l.text,
    box: [l.x0, l.y0, l.x1, l.y1].map((v) => Math.round(v * 1000)),
  }));
  const prompt = `Below are text lines that OCR found in an image, in reading order. "box" is [x_min, y_min, x_max, y_max] normalized to 0-1000.

Task: translate them into ${targetLang}.
1. Group lines that belong to the same sentence / paragraph / speech bubble / list item into one group (use the boxes: lines of one paragraph are stacked with similar left edge and spacing). A sentence that wraps across lines MUST be one group. Never merge separate columns, separate chat messages, or a question with its answer.
2. The OCR may contain small errors (e.g. "rn" for "m", stray "|"): understand the intended text.
3. Skip (do not output) lines that are already in ${targetLang}, or are only line numbers, page numbers, single letters like "Q"/"A", symbols, or UI noise.
4. Translate each group naturally and fluently for the whole context. Keep @handles, #hashtags, URLs, numbers, code and proper nouns when appropriate.
5. Each id appears in at most one group; ids in a group are listed in order.
${extraPrompt ? `\nAdditional instructions from the user:\n${extraPrompt}\n` : ''}
Lines:
${JSON.stringify(list)}

Respond with ONLY this JSON (no markdown fences):
{"groups":[{"ids":[1,2],"translation":"...","bold":false}]}
If nothing needs translation, respond {"groups":[]}.`;
  const text = await CALLERS[profile.kind](profile, null, prompt, LINES_SYSTEM);
  const raw = extractJSON(text);
  const groups = Array.isArray(raw) ? raw : raw.groups || raw.blocks || [];
  const valid = new Set(lines.map((l) => l.id));
  const used = new Set();
  const out = [];
  for (const g of groups) {
    const ids = (Array.isArray(g.ids) ? g.ids : [g.id]).map(Number).filter((id) => valid.has(id) && !used.has(id));
    const tr = String(g.translation ?? '').trim();
    if (!ids.length || !tr) continue;
    ids.forEach((id) => used.add(id));
    out.push({ ids, translation: tr, bold: !!g.bold });
  }
  return out;
}

/**
 * @param {{kind,apiKey,model,baseUrl}} profile
 * @param {{b64:string,mime:string,w:number,h:number}} img
 */
export async function recognizeAndTranslate(profile, img, { targetLang, extraPrompt }) {
  checkProfile(profile);
  const prompt = userPrompt({ w: img.w, h: img.h, targetLang, extraPrompt: (extraPrompt || '').trim() });
  const text = await CALLERS[profile.kind](profile, img, prompt);
  return normalizeBlocks(extractJSON(text), img.w, img.h);
}
