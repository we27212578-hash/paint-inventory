// AI 配色助理的核心：呼叫 Gemini、從庫存與官方色表檢索候選顏料（RAG）、組提示詞、檢查 AI 的回答。
//
// 流程：
//   1. 需求解析（LLM，可附參考圖）：把「想塗什麼」拆成部位、顏色、光澤，並產生英文色名關鍵字
//   2. 檢索（本機程式）：依色票距離、色名關鍵字、光澤，從「我的庫存」挑出候選；
//      再從「官方色表」挑出可以買的候選
//   3. 生成建議（LLM）：只給它看候選清單，要求只能引用清單裡的編號
//   4. 驗證（本機程式）：AI 回答中引用的每個編號都要真的存在，否則移除並標示
//
// API key 只存在使用者自己的瀏覽器（localStorage），不會寫進程式碼或資料庫。
import { S, brandName, seriesName, paintName } from './store.js';
import { ALL_CATEGORIES, MEDIUMS, FINISHES, STATUSES } from './constants.js';
import { loadAllCatalogs } from './catalog.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';

// ---------------------------------------------------------------- 設定
const read = (k) => {
  try {
    return localStorage.getItem(k) || '';
  } catch {
    return '';
  }
};
const write = (k, v) => {
  try {
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch { /* 無法儲存 */ }
};
export const aiSettings = () => ({ key: read('pi-gemini-key'), model: read('pi-gemini-model') || 'gemini-4-hydrogen' });
export const saveAiSettings = ({ key, model }) => {
  if (key !== undefined) write('pi-gemini-key', key);
  if (model !== undefined) write('pi-gemini-model', model);
};

function friendly(status, message = '') {
  if (status === 400 && /api key/i.test(message)) return 'API key 不正確，請到「設定」重新貼上。';
  if (status === 403) return 'API key 沒有使用權限，請確認它是在 Google AI Studio 建立的。';
  if (status === 404) return `找不到模型，請到「設定」重新選擇模型。（${message}）`;
  if (status === 429) return '免費額度用完了：每分鐘的次數用完請等一分鐘；每日額度用完要等到台灣時間下午 4 點（太平洋時間午夜）重置，或到「設定」改選其他模型。';
  if (status >= 500) return `Gemini 伺服器忙碌中，請稍後再試。（${status}${message ? `：${message}` : ''}）`;
  return message || `呼叫 Gemini 失敗（${status}）。`;
}

async function request(path, { key, body } = {}) {
  let res;
  try {
    res = await fetch(`${API}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('連不上 Gemini，請檢查網路連線。');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(friendly(res.status, data?.error?.message));
    err.status = res.status;
    throw err;
  }
  return data;
}

// 列出這把 key 可以用的文字生成模型。免費額度可用、速度快的排前面：Gemini 4 Hydrogen，其次是 Flash 系列
export async function listModels(key) {
  const data = await request('models?pageSize=200', { key });
  const ok = (m) =>
    m.supportedGenerationMethods?.includes('generateContent') &&
    /^models\/gemini-/.test(m.name) &&
    !/(tts|image|audio|live|embedding|robotics|computer-use)/i.test(m.name);
  const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  return (data.models || [])
    .filter(ok)
    .map((m) => ({ id: m.name.replace('models/', ''), label: m.displayName || m.name }))
    .sort((a, b) => {
      const rank = (id) => (/hydrogen/.test(id) ? 2 : /flash/.test(id) && !/lite/.test(id) ? 1 : 0);
      return rank(b.id) - rank(a.id) || ver(b.id) - ver(a.id) || a.id.length - b.id.length;
    });
}

// 備用模型：設定頁測試時取得的清單中，其他的 Flash 模型（不含 Lite），最多 2 個
export function storedModels() {
  try {
    return JSON.parse(localStorage.getItem('pi-gemini-models')) || [];
  } catch {
    return [];
  }
}
function fallbackModels(current) {
  const list = storedModels().map((m) => m.id).filter((id) => id !== current && /flash/.test(id) && !/lite/.test(id));
  return (list.length ? list : ['gemini-3.8-flash'].filter((id) => id !== current)).slice(0, 2);
}

// 呼叫一次 Gemini，要求回傳 JSON
export async function gemini({ system, parts, temperature = 0.4 }) {
  const { key, model } = aiSettings();
  if (!key) throw new Error('還沒設定 Gemini API key，請先到「設定」貼上。');
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature, responseMimeType: 'application/json' },
  };
  // 伺服器忙碌（5xx）：同一個模型再試 1 次；額度用完（429）：不重試。兩種情況最後都改用備用的 Flash 模型。
  // 每個模型的免費額度是分開算的，所以換模型通常就能繼續用。重試次數刻意壓低，避免浪費每日額度。
  let data;
  let used = model;
  let lastErr;
  outer: for (const m of [model, ...fallbackModels(model)]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        data = await request(`models/${encodeURIComponent(m)}:generateContent`, { key, body });
        used = m;
        break outer;
      } catch (e) {
        lastErr = e;
        if (e.status === 429) break; // 換下一個模型
        if (!(e.status >= 500)) throw e;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
  if (!data) throw lastErr;
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
  if (!text) {
    const why = cand?.finishReason || data.promptFeedback?.blockReason || '沒有內容';
    throw new Error(`Gemini 沒有回傳結果（${why}），請換個說法再試一次。`);
  }
  return { text, json: parseJson(text), usage: data.usageMetadata || null, model: used, fallback: used !== model };
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch { /* 下面丟錯 */ }
    }
    throw new Error('AI 回傳的格式不正確，請再按一次「產生建議」。');
  }
}

// ---------------------------------------------------------------- 顏色工具
function hexToLab(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c) => {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [lin((n >> 16) & 255), lin((n >> 8) & 255), lin(n & 255)];
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047);
  const y = f(r * 0.2126 + g * 0.7152 + b * 0.0722);
  const z = f((r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
const isHex = (s) => /^#[0-9a-f]{6}$/i.test(s || '');
// 色差 ΔE（CIE76）：小於 10 幾乎一樣，20 左右是同色系，超過 40 就是不同顏色
export function deltaE(h1, h2) {
  if (!isHex(h1) || !isHex(h2)) return null;
  const a = hexToLab(h1);
  const b = hexToLab(h2);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}
const lightness = (hex) => (isHex(hex) ? hexToLab(hex)[0] : null);

// ---------------------------------------------------------------- 第一步：需求解析
const ANALYZE_SYSTEM = `你是專業的模型塗裝顧問。使用者會描述想塗裝的模型（可能附上參考圖）。
請把它拆解成需要分別上色的「部位」，每個部位寫出目標顏色。

規則：
- 部位 2～6 個，用繁體中文命名，例如「白色主裝甲」「紅色胸甲」「關節骨架」。
- hex 是你估計的目標顏色（#RRGGBB）。有參考圖時，以圖片中實際看到的顏色為準。
- finish 只能是 matt（消光）、satin（半光）、gloss（亮光）、metallic（金屬）其中之一。
- keywords_en 是 3～6 個英文顏色詞，用來在顏料色名中搜尋，例如 ["red","scarlet","crimson"]；金屬色要包含 silver、steel、aluminium、gunmetal 這類詞。
- 不要推薦任何品牌或色號，這一步只描述顏色。
- relevant：需求是否跟模型、公仔、微縮場景等塗裝有關。問天氣、聊天、寫程式這類無關需求請設為 false，parts 留空陣列，reason 用一句話說明為什麼無關。
- assumption：描述不夠具體時（例如只說「一台車」），寫出你做了什麼假設，例如「沒有指定車種，以紅色跑車為例」；描述具體時留空字串。
- 看參考圖時，不確定確切型號就用一般描述（例如「黑暗天使塗裝的星際戰士坦克」），不要猜特定型號名稱；以圖中實際看到的顏色為準。

只輸出 JSON，格式：
{"relevant":true,"reason":"","assumption":"","subject":"作品簡稱","parts":[{"name":"部位","color_zh":"顏色描述","hex":"#RRGGBB","finish":"matt","keywords_en":["..."]}],"notes":"風格或質感補充（可空白）"}`;

export async function analyzeRequest({ text, image }) {
  const parts = [{ text: `想塗裝的東西：${text || '（沒有文字，請依參考圖判斷）'}` }];
  if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.base64 } });
  const r = await gemini({ system: ANALYZE_SYSTEM, parts, temperature: 0.3 });
  const j = r.json || {};
  j.assumption = String(j.assumption || '').trim().replace(/[。．.\s]+$/, '');
  if (j.relevant === false) {
    // 與塗裝無關：不檢索、不產生建議
    return { analysis: { ...j, parts: [] }, raw: r, offTopic: String(j.reason || '').trim() || '這個需求看起來跟模型塗裝無關。' };
  }
  const list = Array.isArray(j.parts) ? j.parts : [];
  j.parts = list.slice(0, 6).map((p, i) => ({
    name: String(p.name || `部位 ${i + 1}`),
    color_zh: String(p.color_zh || ''),
    hex: isHex(p.hex) ? p.hex.toLowerCase() : null,
    finish: ['matt', 'satin', 'gloss', 'metallic'].includes(p.finish) ? p.finish : 'matt',
    keywords_en: (Array.isArray(p.keywords_en) ? p.keywords_en : []).map((k) => String(k).toLowerCase().trim()).filter(Boolean).slice(0, 8),
  }));
  if (!j.parts.length) throw new Error('AI 無法從描述中拆出部位，請寫得具體一點，例如「鋼彈，白色主體、紅色胸甲、灰色關節」。');
  return { analysis: j, raw: r };
}

// ---------------------------------------------------------------- 第二步：檢索
const PROCESS_CATS = new Set(['primer', 'varnish', 'wash', 'ink', 'filter', 'weathering']);
const METAL_WORDS = /(silver|steel|alumin|metal|chrome|gunmetal|gold|bronze|copper|brass|iron)/i;
const words = (s) => (s || '').toLowerCase();

const label = (p) => [brandName(p.brand_id), seriesName(p.series_id), p.code, paintName(p)].filter(Boolean).join(' ');
const stockText = (p) => (!p.owned ? '尚未擁有' : p.status === 'empty' ? '已用完' : STATUSES[p.status]);
export const usable = (p) => p.owned && p.status !== 'empty';

function scoreOwned(p, part) {
  let s = 0;
  const name = words(`${p.name} ${p.notes || ''}`);
  const metalPart = part.finish === 'metallic';
  const metalPaint = p.finish === 'metallic' || METAL_WORDS.test(p.name || '');
  const dE = deltaE(part.hex, p.swatch_hex);
  if (dE !== null && !(metalPart && !metalPaint)) s += Math.max(0, 1 - dE / 55) * 3;
  const hits = part.keywords_en.filter((k) => k.length > 2 && name.includes(k)).length;
  s += Math.min(hits, 2) * 1.5;
  if (metalPart) s += metalPaint ? 2 : -2;
  else if (metalPaint) s -= 1.5;
  return { score: s, dE };
}

function scoreCatalog(it, part, ownedSeries) {
  const name = words(it.name);
  let s = 0;
  for (const k of part.keywords_en) {
    if (k.length < 3) continue;
    if (new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(name)) s += 2;
    else if (name.includes(k)) s += 1;
  }
  if (!s) return 0;
  // 色名剛好就是關鍵字（例如 Silver）比「Silver Grey」更貼近
  if (part.keywords_en.includes(name.trim())) s += 1.5;
  if (part.finish === 'metallic' && /metal/i.test(it.series)) s += 1;
  if (/varnish|medium|primer|thinner|putty|mask/i.test(it.name)) s -= 2;
  if (part.finish === 'metallic' ? METAL_WORDS.test(it.name) : !METAL_WORDS.test(it.name)) s += 1;
  if (ownedSeries.has(`${it.brand}|${it.series}`.toLowerCase())) s += 0.5;
  return s;
}

export async function retrieve(analysis) {
  const paints = S.paints.filter((p) => p.item_class === 'paint');
  const colorPaints = paints.filter((p) => !PROCESS_CATS.has(p.category));
  const owned = new Map(); // paint id → { code, paint, reasons:Set }
  const pick = (p, why) => {
    if (!owned.has(p.id)) owned.set(p.id, { paint: p, reasons: new Set() });
    owned.get(p.id).reasons.add(why);
  };

  const perPart = analysis.parts.map((part) => {
    const ranked = colorPaints
      .map((p) => ({ p, ...scoreOwned(p, part) }))
      .filter((x) => x.score > 0.6)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);
    ranked.forEach((x) => pick(x.p, part.name));
    return { part, owned: ranked };
  });

  // 調色常用的黑、白（就算沒被檢索到也提供）
  const extremes = colorPaints
    .filter(usable)
    .filter((p) => {
      const L = lightness(p.swatch_hex);
      return L !== null && (L < 15 || L > 93);
    })
    .slice(0, 4);
  extremes.forEach((p) => pick(p, '調色用黑白'));

  // 工序用品：底漆、保護漆、漬洗、墨線、濾鏡等
  const process = paints.filter((p) => PROCESS_CATS.has(p.category));
  process.forEach((p) => pick(p, ALL_CATEGORIES[p.category]));
  const thinners = S.paints.filter((p) => p.item_class === 'auxiliary' && usable(p));
  thinners.forEach((p) => pick(p, ALL_CATEGORIES[p.category] || '輔助劑'));

  // 官方色表：找「可以買的」候選，排除已經擁有的色碼
  const catalog = await loadAllCatalogs();
  const ownedCodes = new Set(S.paints.filter((p) => p.code).map((p) => `${words(brandName(p.brand_id))}|${words(p.code)}`));
  const ownedSeries = new Set(S.paints.map((p) => `${brandName(p.brand_id)}|${seriesName(p.series_id)}`.toLowerCase()));
  const buy = new Map();
  perPart.forEach((pp) => {
    pp.buy = catalog
      .filter((it) => !ownedCodes.has(`${words(it.brand)}|${words(it.code)}`))
      .map((it) => ({ it, score: scoreCatalog(it, pp.part, ownedSeries) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    pp.buy.forEach(({ it }) => {
      const k = `${it.brand}|${it.code}`;
      if (!buy.has(k)) buy.set(k, { item: it, reasons: new Set() });
      buy.get(k).reasons.add(pp.part.name);
    });
  });

  // 編號：P = 我的庫存，B = 官方色表（可購買）
  const ids = {};
  let i = 0;
  for (const v of owned.values()) ids[`P${++i}`] = { kind: 'owned', paint: v.paint, reasons: [...v.reasons] };
  i = 0;
  for (const v of buy.values()) ids[`B${++i}`] = { kind: 'buy', item: v.item, reasons: [...v.reasons] };
  return { ids, perPart, catalogSize: catalog.length, inventorySize: paints.length };
}

export function candidateLines(ids) {
  return Object.entries(ids).map(([id, c]) => {
    if (c.kind === 'owned') {
      const p = c.paint;
      return [
        id, label(p), ALL_CATEGORIES[p.category] || '', MEDIUMS[p.medium] || '', FINISHES[p.finish] || '',
        p.swatch_hex ? `色票 ${p.swatch_hex}` : '無色票', `庫存：${stockText(p)}`, `相關：${c.reasons.join('、')}`,
      ].filter(Boolean).join(' | ');
    }
    const it = c.item;
    return [id, `${it.brand} ${it.series} ${it.code} ${it.name}`, '官方色表（尚未擁有，可購買）', `相關：${c.reasons.join('、')}`].join(' | ');
  });
}

// ---------------------------------------------------------------- 第三步：生成建議
const ADVISE_SYSTEM = `你是專業的模型塗裝顧問，要根據使用者「實際擁有的顏料」給出配色與塗裝步驟。

嚴格規則：
1. 只能使用「候選清單」中的編號。P 開頭是使用者的庫存，B 開頭是官方色表中可以購買的顏料。
2. 絕對不要自己寫出任何色號、品牌或顏料名稱；提到顏料時一律寫編號，例如 [P3]。
3. 優先使用庫存（P）。庫存狀態是「已用完」或「尚未擁有」的，不能當作手上有，需要的話放進 buy。
4. 庫存裡沒有合適顏色時，才從 B 挑選放進 buy，並說明原因；B 也沒有合適的，就在 buy_note 用文字描述需要的顏色，不要編造編號。
5. 可以建議用兩、三個庫存色調色，mix 寫出比例，例如「[P3]:[P7] = 3:1」。
6. 注意漆性：水性壓克力上面可以疊琺瑯墨線；硝基漆不要直接疊在水性漆上。
7. 步驟要依實際操作順序：清潔、底漆、大面積底色、細部、陰影／高光、墨線、水貼、保護漆。
8. 全部用繁體中文，口吻簡潔具體。

只輸出 JSON，格式：
{
 "summary": "一兩句總結",
 "parts": [
  {"part": "部位名稱（與輸入相同）",
   "use": [{"id": "P3", "role": "底色｜陰影｜高光｜細節", "note": "怎麼用"}],
   "mix": "調色建議，可空白",
   "buy": [{"id": "B2", "reason": "為什麼要買"}],
   "buy_note": "B 清單也沒有合適的時候，用文字描述需要的顏色，可空白"}
 ],
 "steps": [{"title": "步驟名稱", "part": "部位名稱，或「全部」", "ids": ["P1"], "detail": "具體作法，提到顏料用 [P1]"}],
 "warnings": ["需要注意的事，可空陣列"]
}`;

export function buildAdvicePrompt({ text, analysis, ids }) {
  const parts = analysis.parts
    .map((p) => `- ${p.name}：${p.color_zh}（目標色 ${p.hex || '未知'}，${FINISHES[p.finish] || p.finish}）`)
    .join('\n');
  return `【使用者需求】
${text || '（依參考圖）'}

【需求解析】
作品：${analysis.subject || '未命名'}
${parts}
${analysis.notes ? `補充：${analysis.notes}` : ''}

【候選清單】（只能使用這些編號）
${candidateLines(ids).join('\n')}`;
}

export async function advise({ text, analysis, ids }) {
  const prompt = buildAdvicePrompt({ text, analysis, ids });
  const r = await gemini({ system: ADVISE_SYSTEM, parts: [{ text: prompt }], temperature: 0.4 });
  return { advice: r.json || {}, raw: r, prompt };
}

// ---------------------------------------------------------------- 第四步：驗證
// 檢查 AI 回答中每一個編號都真的存在；不存在的移除並記下來，顯示給使用者看
export function validate(advice, ids, analysis) {
  const issues = [];
  const known = (id) => Object.prototype.hasOwnProperty.call(ids, id);
  const seenBad = new Set();
  const flag = (id, where) => {
    if (seenBad.has(id)) return;
    seenBad.add(id);
    issues.push({ type: 'unknown', text: `AI 引用了不存在的編號 ${id}（${where}），已移除。` });
  };
  const cleanText = (s, where) =>
    String(s || '').replace(/\[([A-Z]+\d+)\]/g, (m, id) => {
      if (known(id)) return m;
      flag(id, where);
      return '〔已移除〕';
    });

  const out = {
    summary: cleanText(advice.summary, '總結'),
    parts: [],
    steps: [],
    warnings: (Array.isArray(advice.warnings) ? advice.warnings : []).map((w) => cleanText(w, '注意事項')),
  };

  for (const part of Array.isArray(advice.parts) ? advice.parts : []) {
    const name = String(part.part || '未命名部位');
    const use = [];
    const buy = [];
    for (const u of Array.isArray(part.use) ? part.use : []) {
      const id = String(u.id || '').trim();
      if (!known(id)) {
        flag(id || '（空白）', name);
        continue;
      }
      const c = ids[id];
      if (c.kind === 'buy') {
        // 把「要買的」當成「手上有的」：改放到購買建議
        issues.push({ type: 'moved', text: `AI 把尚未擁有的 ${id} 當成庫存使用（${name}），已改列為購買建議。` });
        buy.push({ id, reason: u.note || '' });
        continue;
      }
      if (!usable(c.paint)) {
        issues.push({ type: 'stock', text: `${id} 的庫存狀態是「${stockText(c.paint)}」，用之前要先補貨（${name}）。` });
      }
      use.push({ id, role: String(u.role || ''), note: cleanText(u.note, name) });
    }
    for (const b of Array.isArray(part.buy) ? part.buy : []) {
      const id = String(b.id || '').trim();
      if (!known(id)) {
        flag(id || '（空白）', `${name}的購買建議`);
        continue;
      }
      if (buy.some((x) => x.id === id)) continue;
      if (ids[id].kind === 'owned') {
        // 庫存裡已經有的顏料被放進購買建議：快用完、用完是合理的「補貨」；存量還夠就標示出來
        const p = ids[id].paint;
        if (usable(p) && p.status !== 'low') {
          issues.push({ type: 'restock', text: `AI 建議購買 ${id}，但你的庫存還有（${STATUSES[p.status]}），已改標為「補貨」，不一定要買（${name}）。` });
        }
        buy.push({ id, reason: cleanText(b.reason, name), restock: true });
        continue;
      }
      buy.push({ id, reason: cleanText(b.reason, name) });
    }
    out.parts.push({ part: name, use, buy, mix: cleanText(part.mix, name), buy_note: cleanText(part.buy_note, name) });
  }

  for (const st of Array.isArray(advice.steps) ? advice.steps : []) {
    const stepIds = (Array.isArray(st.ids) ? st.ids : []).map((x) => String(x).trim()).filter((id) => {
      if (known(id)) return true;
      flag(id, `步驟「${st.title || ''}」`);
      return false;
    });
    out.steps.push({ title: String(st.title || '步驟'), part: String(st.part || '全部'), ids: stepIds, detail: cleanText(st.detail, `步驟「${st.title || ''}」`) });
  }

  // 有部位完全沒有著落
  for (const p of analysis.parts) {
    const r = out.parts.find((x) => x.part === p.name);
    if (!r) issues.push({ type: 'missing', text: `AI 沒有回答「${p.name}」這個部位。` });
    else if (!r.use.length && !r.buy.length && !r.buy_note) issues.push({ type: 'missing', text: `「${p.name}」沒有可用的顏料，也沒有購買建議。` });
  }
  return { result: out, issues };
}
