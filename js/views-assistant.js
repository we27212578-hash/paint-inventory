// AI 配色助理畫面：輸入想塗的東西（文字＋參考圖）→ 從我的庫存給配色、缺色的購買建議、塗裝步驟。
import { S, be, add, patch, byId, brandName, paintName, findDuplicates, seriesOf, loadAll, shoppingReason } from './store.js';
import { FINISHES } from './constants.js';
import { esc, $, toast, fail, pickFile, resizeImage, today, confirmModal } from './ui.js';
import { actions, refresh, go } from './core.js';
import { well } from './views-library.js';
import { aiSettings, saveAiSettings, listModels, storedModels, analyzeRequest, retrieve, advise, validate, deltaE, usable } from './ai.js';
import { loadSampleData } from './sample.js';

const DEMO_KEY = 'paint-inventory-demo'; // 與 backend.js 的 localBackend 相同

const EXAMPLES = [
  '我想把一台鋼彈塗成紅白配色，帶一點金屬感。',
  '二戰德軍戰車，暗黃色底加上綠色和紅棕色迷彩，要有舊化的感覺。',
  '戰鎚 40K 星際戰士，深藍色盔甲、金色裝飾、紅色眼睛。',
];

const STAGES = [
  ['analyze', '需求解析', 'Gemini 把描述（和參考圖）拆成部位與目標顏色'],
  ['retrieve', '檢索資料', '從我的庫存與官方色表找出候選顏料'],
  ['advise', '產生建議', 'Gemini 只能從候選清單中挑選'],
  ['validate', '檢查回答', '確認 AI 引用的每個編號都真的存在'],
];

const st = {
  text: '',
  image: null, // { mime, base64, url }
  stage: null, // 進行中的步驟
  done: new Set(),
  error: '',
  offTopic: '',
  analysis: null,
  retrieval: null,
  advicePrompt: '',
  raw: [],
  result: null,
  issues: [],
  added: new Map(), // B 編號 → 新增到庫存的 paint id
  savedProject: null,
};

const reset = () => {
  Object.assign(st, { stage: null, error: '', offTopic: '', analysis: null, retrieval: null, advicePrompt: '', raw: [], result: null, issues: [], savedProject: null });
  st.done = new Set();
  st.added = new Map();
};

// ---------------------------------------------------------------- 顯示工具
const ownedLabel = (p) => [brandName(p.brand_id), p.code, paintName(p)].filter(Boolean).join(' ');
const buyLabel = (it) => `${it.brand} ${it.code} ${it.name}`;
const textLabel = (id) => {
  const c = st.retrieval?.ids[id];
  if (!c) return id;
  return c.kind === 'owned' ? ownedLabel(c.paint) : `${buyLabel(c.item)}（需購買）`;
};

function chip(id) {
  const c = st.retrieval?.ids[id];
  if (!c) return `<span class="pchip bad">${esc(id)}</span>`;
  if (c.kind === 'owned') {
    const p = c.paint;
    return `<button type="button" class="pchip ${usable(p) ? '' : 'warn'}" data-act="paint-open" data-id="${p.id}" title="${esc(ownedLabel(p))}">${well(p, 'sm')}<b>${esc(p.code || '')}</b> ${esc(paintName(p))}</button>`;
  }
  return `<span class="pchip buy" title="${esc(buyLabel(c.item))}"><span class="well none sm"></span><b>${esc(c.item.code)}</b> ${esc(c.item.name)}<i>需購買</i></span>`;
}
// 把文字裡的 [P3] 換成顏料標籤
const rich = (s) => esc(s || '').replace(/\[([PB]\d+)\]/g, (_, id) => chip(id));

// ---------------------------------------------------------------- 畫面
export function renderAssistant() {
  const { key, model } = aiSettings();
  const paintCount = S.paints.filter((p) => p.item_class === 'paint').length;
  const running = !!st.stage;

  const notices = [];
  if (!key) {
    notices.push(`<div class="notice">
      <p><b>還沒設定 Gemini API key。</b>到 Google AI Studio 免費申請一把，貼到「設定」頁就能使用。key 只會存在這個瀏覽器裡。</p>
      <a class="btn small" href="#/settings">前往設定</a>
    </div>`);
  }
  if (!paintCount) {
    notices.push(`<div class="notice">
      <p><b>庫存裡還沒有顏料。</b>AI 會根據你擁有的顏料給建議，庫存是空的就只能全部列為購買建議。</p>
      ${be.demo ? '<button class="btn small primary" data-act="sample-load">載入範例資料（31 項）</button>' : '<a class="btn small" href="#/paints">去新增顏料</a>'}
    </div>`);
  }

  return `
  <header class="view-head">
    <h1>AI 配色助理</h1>
    <span class="count">${paintCount} 種顏料</span>
  </header>
  <p class="view-note">說說你想塗什麼，或附上一張參考圖。AI 會先從<b>你自己的庫存</b>挑顏料，缺的顏色再從官方色表建議購買，最後給你完整的塗裝步驟。</p>
  ${notices.join('')}

  <section class="ai-form block">
    <label class="field"><span>想塗裝的東西</span>
      <textarea id="ai-text" rows="3" placeholder="例如：我想把一台鋼彈塗成紅白配色，帶一點金屬感。" ${running ? 'disabled' : ''}>${esc(st.text)}</textarea>
    </label>
    <div class="ai-examples"><span class="muted">試試看：</span>${EXAMPLES.map((t, i) => `<button type="button" class="link" data-act="ai-example" data-i="${i}" ${running ? 'disabled' : ''}>${esc(t)}</button>`).join('')}</div>
    <div class="ai-image">
      ${st.image ? `<img src="${st.image.url}" alt="參考圖"><button class="btn small" data-act="ai-image-clear" ${running ? 'disabled' : ''}>移除參考圖</button>` : `<button class="btn" data-act="ai-image" ${running ? 'disabled' : ''}>附上參考圖</button><span class="muted">選填，例如官方完成圖或別人的作品</span>`}
    </div>
    <div class="btn-row">
      <button class="btn primary" data-act="ai-run" ${running || !key ? 'disabled' : ''}>${running ? '產生中…' : '產生建議'}</button>
      ${st.result || st.error || st.offTopic ? `<button class="btn" data-act="ai-clear" ${running ? 'disabled' : ''}>清除結果</button>` : ''}
    </div>
    <p class="muted">模型：${esc(model)}</p>
  </section>

  ${(running || st.done.size || st.error) && !st.offTopic ? renderProgress() : ''}
  ${st.offTopic ? `<div class="notice warn"><p><b>這不像是塗裝需求，所以沒有產生建議。</b>AI 的判斷：${esc(st.offTopic)}</p><p class="muted">請描述想塗裝的模型、公仔或場景，例如「1/35 德軍虎式戰車，三色迷彩」，或附上參考圖。</p></div>` : ''}
  ${st.error ? `<div class="notice error"><p><b>發生錯誤：</b>${esc(st.error)}</p></div>` : ''}
  ${st.result ? safeResult() : ''}`;
}

function renderProgress() {
  return `<ol class="ai-stages">${STAGES.map(([k, name, desc]) => {
    const cls = st.done.has(k) ? 'done' : st.stage === k ? 'now' : '';
    return `<li class="${cls}"><b>${name}</b><span>${desc}</span></li>`;
  }).join('')}</ol>`;
}

// 結果畫面出錯時，不要讓整頁卡住，改顯示錯誤並保留原始回應供除錯
function safeResult() {
  try {
    return renderResult();
  } catch (e) {
    console.error(e);
    return `<div class="notice error"><p><b>顯示結果時發生錯誤：</b>${esc(e.message)}。請再按一次「產生建議」，或把這個畫面截圖回報。</p></div>
      <details class="ai-debug"><summary>Gemini 的原始回應</summary><pre>${esc(st.raw[1]?.text || '')}</pre></details>`;
  }
}

function renderResult() {
  const r = st.result;
  const a = st.analysis;
  const ids = st.retrieval.ids;
  const usedIds = new Set();
  r.parts.forEach((p) => {
    p.use.forEach((u) => usedIds.add(u.id));
    p.buy.forEach((b) => usedIds.add(b.id));
  });
  r.steps.forEach((s) => s.ids.forEach((id) => usedIds.add(id)));
  const issueCount = st.issues.length;
  const checkBox = issueCount
    ? `<div class="notice warn"><p><b>AI 回答檢查：發現 ${issueCount} 個需要注意的地方</b></p><ul>${st.issues.map((i) => `<li>${esc(i.text)}</li>`).join('')}</ul></div>`
    : `<div class="notice ok"><p><b>AI 回答檢查通過：</b>引用的 ${usedIds.size} 個顏料全部存在於你的庫存或官方色表，沒有編造的色號。</p></div>`;

  const partCards = r.parts.map((p) => {
    const target = a.parts.find((x) => x.name === p.part);
    const useRows = p.use.map((u) => {
      const paint = ids[u.id].paint;
      const dE = target ? deltaE(target.hex, paint.swatch_hex) : null;
      return `<li>${chip(u.id)}
        <span class="ai-role">${esc(u.role)}</span>
        ${dE !== null && u.role.includes('底色') ? `<span class="muted">色差 ΔE ${dE.toFixed(0)}</span>` : ''}
        ${usable(paint) ? '' : `<span class="tag warn">${paint.owned ? '已用完' : '尚未擁有'}</span>`}
        ${u.note ? `<p>${rich(u.note)}</p>` : ''}</li>`;
    }).join('');
    const buyRows = p.buy.map((b) => {
      if (ids[b.id].kind === 'owned') {
        const paint = ids[b.id].paint;
        return `<li>${chip(b.id)}<span class="tag warn">補貨</span>
          ${shoppingReason(paint) ? '<span class="tag">已在購物清單</span>' : `<button class="btn small" data-act="ai-restock" data-id="${paint.id}">標成快用完</button>`}
          ${b.reason ? `<p>${rich(b.reason)}</p>` : ''}</li>`;
      }
      const it = ids[b.id].item;
      const addedId = st.added.get(b.id);
      return `<li>${chip(b.id)}<span class="muted">${esc(it.series)}</span>
        ${addedId ? '<span class="tag">已加入購物清單</span>' : `<button class="btn small" data-act="ai-buy" data-id="${b.id}">加入購物清單</button>`}
        ${b.reason ? `<p>${rich(b.reason)}</p>` : ''}</li>`;
    }).join('');
    return `<article class="ai-part">
      <header>
        ${target?.hex ? `<span class="well" style="--c:${target.hex}" title="目標色 ${target.hex}"></span>` : ''}
        <div><h3>${esc(p.part)}</h3><span class="muted">${esc([target?.color_zh, FINISHES[target?.finish]].filter(Boolean).join('　'))}</span></div>
      </header>
      ${useRows ? `<h4>用庫存</h4><ul class="ai-list">${useRows}</ul>` : '<p class="muted">庫存裡沒有合適的顏色。</p>'}
      ${p.mix ? `<p class="ai-mix"><b>調色：</b>${rich(p.mix)}</p>` : ''}
      ${buyRows ? `<h4>建議購買</h4><ul class="ai-list">${buyRows}</ul>` : ''}
      ${p.buy_note ? `<p class="ai-mix"><b>還需要：</b>${rich(p.buy_note)}</p>` : ''}
    </article>`;
  }).join('');

  const steps = r.steps.map((s) => `<li>
      <div class="ai-step-head"><b>${esc(s.title)}</b><span class="tag">${esc(s.part)}</span></div>
      <p>${rich(s.detail)}</p>
      ${(() => {
        const extra = s.ids.filter((id) => !(s.detail || '').includes(`[${id}]`));
        return extra.length ? `<div class="pchips">${extra.map(chip).join('')}</div>` : '';
      })()}
    </li>`).join('');

  return `
  <section class="block">
    <div class="block-head"><h2>${esc(a.subject || '塗裝建議')}</h2>
      <div class="btn-row">
        ${st.savedProject ? `<a class="btn" href="#/projects/${st.savedProject}">查看計畫</a>` : '<button class="btn primary" data-act="ai-save-project">存成計畫</button>'}
      </div>
    </div>
    ${st.raw.some((x) => x.fallback) ? `<p class="muted">設定的模型 ${esc(aiSettings().model)} 忙碌或額度用完，這次改用 ${esc([...new Set(st.raw.filter((x) => x.fallback).map((x) => x.model))].join('、'))} 產生。</p>` : ''}
    ${a.assumption ? `<p class="ai-summary"><span class="tag">AI 的假設</span> ${esc(a.assumption)}。想要不同的結果，可以把需求寫得更具體再產生一次。</p>` : ''}
    ${r.summary ? `<p class="ai-summary">${rich(r.summary)}</p>` : ''}
    ${checkBox}
  </section>

  <section class="block">
    <h2>配色</h2>
    <div class="ai-parts">${partCards}</div>
  </section>

  <section class="block">
    <h2>塗裝步驟</h2>
    <ol class="ai-steps">${steps}</ol>
  </section>

  ${r.warnings.length ? `<section class="block"><h2>注意事項</h2><ul class="plain bullets">${r.warnings.map((w) => `<li>${rich(w)}</li>`).join('')}</ul></section>` : ''}

  ${renderDebug()}`;
}

// 給報告與除錯用：檢索結果、送出的提示詞、AI 原始回應
function renderDebug() {
  const ret = st.retrieval;
  const parts = ret.perPart.map((pp) => `<tr>
      <td>${esc(pp.part.name)}<br><span class="muted">${esc(pp.part.keywords_en.join(', '))}</span></td>
      <td>${pp.owned.map((x) => `${esc(ownedLabel(x.p))} <span class="muted">(${x.score.toFixed(1)}${x.dE !== null ? `, ΔE ${x.dE.toFixed(0)}` : ''})</span>`).join('<br>') || '<span class="muted">無</span>'}</td>
      <td>${pp.buy.map((x) => `${esc(buyLabel(x.it))} <span class="muted">(${x.score.toFixed(1)})</span>`).join('<br>') || '<span class="muted">無</span>'}</td>
    </tr>`).join('');
  const usage = st.raw.map((r, i) => `${i ? '產生建議' : '需求解析'}：輸入 ${r.usage?.promptTokenCount ?? '?'} tokens，輸出 ${r.usage?.candidatesTokenCount ?? '?'} tokens`).join('；');
  return `
  <section class="block ai-debug">
    <h2>AI 怎麼得出這個結果</h2>
    <details><summary>檢索結果（RAG）：從 ${ret.inventorySize} 項庫存、${ret.catalogSize} 色官方色表中挑出 ${Object.keys(ret.ids).length} 個候選</summary>
      <div class="table-wrap"><table class="ai-table"><thead><tr><th>部位與搜尋關鍵字</th><th>庫存候選（分數、色差）</th><th>官方色表候選</th></tr></thead><tbody>${parts}</tbody></table></div>
    </details>
    <details><summary>第一步：需求解析的結果（JSON）</summary><pre>${esc(JSON.stringify(st.analysis, null, 2))}</pre></details>
    <details><summary>第二步：送給 Gemini 的提示詞</summary><pre>${esc(st.advicePrompt)}</pre></details>
    <details><summary>第二步：Gemini 的原始回應</summary><pre>${esc(st.raw[1]?.text || '')}</pre></details>
    <p class="muted">模型 ${esc(st.raw[1]?.model || '')}。${esc(usage)}</p>
  </section>`;
}

export function mountAssistant() {
  const ta = $('#ai-text');
  ta?.addEventListener('input', () => (st.text = ta.value));
}

// ---------------------------------------------------------------- 動作
actions['ai-example'] = (el) => {
  st.text = EXAMPLES[Number(el.dataset.i)];
  refresh();
};

actions['ai-image'] = async () => {
  const file = await pickFile('image/*');
  if (!file) return;
  const blob = await resizeImage(file, 1024, 0.85);
  const url = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('圖片讀取失敗。'));
    fr.readAsDataURL(blob);
  });
  st.image = { mime: 'image/jpeg', base64: url.split(',')[1], url };
  refresh();
};
actions['ai-image-clear'] = () => {
  st.image = null;
  refresh();
};
actions['ai-clear'] = () => {
  reset();
  refresh();
};

actions['ai-run'] = async () => {
  st.text = $('#ai-text')?.value.trim() ?? st.text;
  if (!st.text && !st.image) {
    toast('請先輸入想塗裝的東西，或附上參考圖。', 'error');
    return;
  }
  reset();
  const step = (k) => {
    if (st.stage) st.done.add(st.stage);
    st.stage = k;
    refresh();
  };
  try {
    step('analyze');
    const { analysis, raw: raw1, offTopic } = await analyzeRequest({ text: st.text, image: st.image });
    st.analysis = analysis;
    st.raw.push(raw1);
    if (offTopic) {
      st.offTopic = offTopic;
      st.done.add('analyze');
      st.stage = null;
      refresh();
      return;
    }

    step('retrieve');
    st.retrieval = await retrieve(analysis);

    step('advise');
    const { advice, raw: raw2, prompt } = await advise({ text: st.text, analysis, ids: st.retrieval.ids });
    st.advicePrompt = prompt;
    st.raw.push(raw2);

    step('validate');
    const { result, issues } = validate(advice, st.retrieval.ids, analysis);
    st.result = result;
    st.issues = issues;
    st.done.add('validate');
    st.stage = null;
  } catch (e) {
    console.error(e);
    st.error = e.message || String(e);
    st.stage = null;
  }
  refresh();
};

// 把官方色表的一項加入庫存（標成尚未擁有 → 自動出現在購物清單）
async function addCatalogItem(id) {
  if (st.added.has(id)) return byId('paints', st.added.get(id));
  const it = st.retrieval.ids[id].item;
  let brand = S.brands.find((b) => b.name.toLowerCase() === it.brand.toLowerCase());
  if (!brand) brand = await add('brands', { name: it.brand, sort: S.brands.length });
  let series = seriesOf(brand.id).find((s) => s.name.toLowerCase() === it.series.toLowerCase());
  if (!series) series = await add('series', { brand_id: brand.id, name: it.series, default_medium: 'acrylic', sort: seriesOf(brand.id).length });
  const dup = findDuplicates({ brand_id: brand.id, series_id: series.id, code: it.code, name: it.name })[0];
  if (dup) {
    st.added.set(id, dup.id);
    return dup;
  }
  const metal = /(silver|steel|alumin|metal|chrome|gunmetal|gold|bronze|copper|brass)/i.test(it.name);
  const paint = await add('paints', {
    item_class: 'paint', brand_id: brand.id, series_id: series.id, code: it.code, name: it.name, category: 'general',
    medium: series.default_medium || 'acrylic', finish: metal ? 'metallic' : null, quantity: 0, status: 'full', owned: false,
    notes: 'AI 配色助理建議購買',
  });
  st.added.set(id, paint.id);
  return paint;
}

actions['ai-restock'] = async (el) => {
  const p = await patch('paints', el.dataset.id, { status: 'low' });
  toast(`已標成快用完，會出現在購物清單：${[p.code, paintName(p)].filter(Boolean).join(' ')}`);
  refresh();
};

actions['ai-buy'] = async (el) => {
  const p = await addCatalogItem(el.dataset.id);
  toast(`已加入購物清單：${[p.code, p.name].filter(Boolean).join(' ')}`);
  refresh();
};

// 存成計畫：部位 → 子項目，步驟 → 塗層，顏料 → 塗層顏料
actions['ai-save-project'] = async () => {
  const r = st.result;
  const a = st.analysis;
  const buyIds = [...new Set(r.parts.flatMap((p) => p.buy.map((b) => b.id)))].filter((id) => st.retrieval.ids[id].kind === 'buy');
  const ok = await confirmModal({
    title: `存成計畫「${a.subject || '新計畫'}」？`,
    body: `會建立 ${r.parts.length} 個部位、${r.steps.length} 個塗層。${buyIds.length ? `建議購買的 ${buyIds.length} 種顏料會一起加入購物清單。` : ''}`,
    ok: '建立計畫',
  });
  if (!ok) return;
  try {
    const paintOf = {};
    for (const [id, c] of Object.entries(st.retrieval.ids)) if (c.kind === 'owned') paintOf[id] = c.paint.id;
    for (const id of buyIds) paintOf[id] = (await addCatalogItem(id)).id;
    const plain = (s) => String(s || '').replace(/\[([PB]\d+)\]/g, (_, id) => textLabel(id));

    const project = await add('projects', {
      name: a.subject || st.text.slice(0, 20) || 'AI 塗裝計畫', status: 'planning', start_date: today(),
      notes: `由 AI 配色助理產生（${today()}）\n需求：${st.text}\n\n${plain(r.summary)}`,
    });
    const used = new Set();
    const link = async (paintId) => {
      if (!paintId || used.has(paintId)) return;
      used.add(paintId);
      await add('project_paints', { project_id: project.id, paint_id: paintId });
    };

    const partNames = r.parts.map((p) => p.part);
    const groups = [...partNames.map((n) => ({ name: n, steps: r.steps.filter((s) => s.part === n) }))];
    const general = r.steps.filter((s) => !partNames.includes(s.part));
    if (general.length) groups.unshift({ name: '整體工序', steps: general });

    let si = 0;
    for (const g of groups) {
      const part = r.parts.find((p) => p.part === g.name);
      const notes = part ? [part.mix && `調色：${plain(part.mix)}`, part.buy_note && `還需要：${plain(part.buy_note)}`].filter(Boolean).join('\n') : '';
      const section = await add('project_sections', { project_id: project.id, name: g.name, notes: notes || null, sort: si++ });
      const layers = g.steps.length
        ? g.steps.map((s) => ({ name: s.title, notes: plain(s.detail), ids: s.ids }))
        : [{ name: '上色', notes: part.use.map((u) => `${textLabel(u.id)}：${u.role}${u.note ? `，${plain(u.note)}` : ''}`).join('\n'), ids: [...part.use.map((u) => u.id), ...part.buy.map((b) => b.id)] }];
      let li = 0;
      for (const l of layers) {
        const layer = await add('section_layers', { section_id: section.id, name: l.name, notes: l.notes || null, sort: li++ });
        let pi = 0;
        for (const id of [...new Set(l.ids)]) {
          const pid = paintOf[id];
          if (!pid) continue;
          await add('layer_paints', { layer_id: layer.id, paint_id: pid, sort: pi++ });
          await link(pid);
        }
      }
    }
    for (const p of r.parts) for (const u of [...p.use, ...p.buy]) await link(paintOf[u.id]);
    await loadAll();
    st.savedProject = project.id;
    toast('已建立計畫');
    go(`#/projects/${project.id}`);
  } catch (e) {
    fail(e);
    await loadAll();
    refresh();
  }
};

actions['demo-reset'] = async () => {
  const ok = await confirmModal({
    title: '清除試用資料？',
    body: '這個瀏覽器裡的試用資料（顏料、計畫、購物清單）會全部刪除，回到第一次打開的狀態。Gemini API key 會保留。',
    ok: '全部清除',
    danger: true,
  });
  if (!ok) return;
  try {
    localStorage.removeItem(DEMO_KEY);
  } catch { /* 無法存取 */ }
  location.reload();
};

actions['sample-load'] = async () => {
  const n = await loadSampleData();
  toast(n ? `已載入 ${n} 項範例資料` : '範例資料已經載入過了');
  refresh();
};

// ---------------------------------------------------------------- 設定頁的區塊

export function renderAiSettings() {
  const { key, model } = aiSettings();
  const models = storedModels();
  const options = models.length ? models : [{ id: model, label: model }];
  if (!options.some((m) => m.id === model)) options.unshift({ id: model, label: model });
  return `
  <section class="block" id="ai-settings">
    <h2>AI 配色助理（Gemini）</h2>
    <p class="muted">到 <a class="link" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a> 免費申請 API key，貼在下面。key 只存在這個瀏覽器，不會上傳到資料庫，也不會出現在程式碼裡。換一台電腦或手機要重新貼一次。</p>
    <div class="fields ai-key-fields">
      <label class="field"><span>API key</span>
        <input id="ai-key" type="password" autocomplete="off" spellcheck="false" placeholder="${key ? `已設定（結尾 ${esc(key.slice(-4))}），要更換再貼上新的` : '貼上 AIza 開頭的 key'}">
      </label>
      <label class="field"><span>模型</span>
        <select id="ai-model">${options.map((m) => `<option value="${esc(m.id)}" ${m.id === model ? 'selected' : ''}>${esc(m.id)}</option>`).join('')}</select>
        <small>按「儲存並測試」後會列出這把 key 可以用的模型，建議選 gemini-4-hydrogen（免費額度可用）；遇到額度用完，可以改選 Flash 系列。</small>
      </label>
    </div>
    <div class="btn-row">
      <button class="btn primary" data-act="ai-key-save">儲存並測試</button>
      ${key ? '<button class="btn danger-text" data-act="ai-key-clear">清除 key</button>' : ''}
    </div>
  </section>`;
}

actions['ai-key-save'] = async (el) => {
  const typed = $('#ai-key').value.trim();
  const key = typed || aiSettings().key;
  if (!key) {
    toast('請先貼上 API key。', 'error');
    return;
  }
  el.disabled = true;
  el.textContent = '測試中…';
  try {
    const models = await listModels(key);
    if (!models.length) throw new Error('這把 key 沒有可以用的 Gemini 模型。');
    try {
      localStorage.setItem('pi-gemini-models', JSON.stringify(models));
    } catch { /* 無法儲存清單 */ }
    const chosen = $('#ai-model').value;
    const model = models.some((m) => m.id === chosen) ? chosen : models[0].id;
    saveAiSettings({ key, model });
    toast(`連線成功，使用 ${model}`);
  } catch (e) {
    fail(e);
  }
  refresh();
};

actions['ai-key-clear'] = () => {
  saveAiSettings({ key: '' });
  toast('已清除 API key');
  refresh();
};

document.addEventListener('change', (e) => {
  if (e.target.id === 'ai-model' && aiSettings().key) {
    saveAiSettings({ model: e.target.value });
    toast(`已改用 ${e.target.value}`);
  }
});

