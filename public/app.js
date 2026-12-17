const META = {
  claude: { name: 'Claude', color: 'var(--claude)', letter: 'C' },
  gpt:    { name: 'GPT',    color: 'var(--gpt)',    letter: 'G' },
  gemini: { name: 'Gemini', color: 'var(--gemini)', letter: '✦' },
};
let order = Object.keys(META);   // 發言順序（▲▼ 調整）
let agentOn = new Set(order);     // 勾選的與會者
let status = {};
let statusErr = '', statusSeq = 0;   // 狀態檢查失敗的原因（顯示在與會者卡片）；statusSeq：按重試後舊的那次結果不要
let running = false;
let planRevise = false;          // 等核准方案時按了「✏️ 修改方案」：下一則訊息是對方案的修改意見
let meetingSummarizer = null;    // 這場會議的總結者（修訂方案的人；start 事件帶來的）
const $ = id => document.getElementById(id);
const SERVER_DOWN = '連不上伺服器：請確認「AI 會議室伺服器」視窗還開著';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lsGet = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };   // 瀏覽器不給用 localStorage 時當作沒存過
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

// ---------- 設定欄位的預設值與驗證：預設值就寫在 HTML（value／selected／checked），存過的值不合法（舊版、選項已經不在）就用預設 ----------
function ctlDefault(el) {
  if (el.type === 'checkbox') return el.defaultChecked;
  if (el.tagName === 'SELECT') { const o = [...el.options].find(x => x.defaultSelected) || el.options[0]; return o ? o.value : ''; }
  return el.defaultValue;
}
function ctlValid(el, v) {
  if (el.type === 'checkbox') return typeof v === 'boolean';
  if (el.tagName === 'SELECT') return typeof v === 'string' && [...el.options].some(o => o.value === v && !o.disabled);
  if (typeof v !== 'string' && typeof v !== 'number') return false;
  const t = String(v);
  if (el.type === 'number') {
    const n = Number(t.trim());
    return t.trim() !== '' && Number.isFinite(n) && !(el.min !== '' && n < +el.min) && !(el.max !== '' && n > +el.max) && (el.step !== '' || Number.isInteger(n));
  }
  if (el.tagName !== 'TEXTAREA' && /[\r\n]/.test(t)) return false;
  return el.maxLength < 0 || t.length <= el.maxLength;
}
function ctlSet(el, v) { if (!ctlValid(el, v)) v = ctlDefault(el); if (el.type === 'checkbox') el.checked = v; else el.value = String(v); }
const ctlGet = el => el.type === 'checkbox' ? el.checked : el.value;
// 數字欄位清空或超出範圍：改回預設值／拉回範圍內（aside 的 capture 階段先處理，之後各自的 change 存到的就是修正後的值）
function ctlNormNumber(el) {
  if (ctlValid(el, el.value)) return;
  const t = el.value.trim(), n = Number(t);
  if (t === '' || !Number.isFinite(n)) { el.value = ctlDefault(el); return; }
  let x = el.step === '' ? Math.round(n) : n;
  if (el.min !== '') x = Math.max(x, +el.min);
  if (el.max !== '') x = Math.min(x, +el.max);
  el.value = String(x);
}
document.querySelector('aside').addEventListener('change', e => { if (e.target.matches('input[type=number]')) ctlNormNumber(e.target); }, true);

// ---------- 深淺模式：自動（跟系統）→ 淺色 → 深色；<head> 裡的小程式已經在畫面出來前套用了存的選擇 ----------
const THEMES = { auto: ['🌓', '自動（跟系統）'], light: ['☀️', '淺色'], dark: ['🌙', '深色'] };
const nextTheme = t => { const k = Object.keys(THEMES); return k[(k.indexOf(t) + 1) % k.length]; };
function applyTheme(t, save) {
  if (!Object.hasOwn(THEMES, t)) t = 'auto';
  document.documentElement.dataset.theme = t;
  const b = $('themeBtn');
  b.textContent = THEMES[t][0];
  b.title = `外觀：${THEMES[t][1]}（按一下換成${THEMES[nextTheme(t)][1]}）`; b.setAttribute('aria-label', b.title);
  if (save) try { localStorage.setItem('theme', t); } catch {}
}
$('themeBtn').onclick = () => applyTheme(nextTheme(document.documentElement.dataset.theme), true);
addEventListener('storage', e => { if (e.key === 'theme') applyTheme(e.newValue); });   // 別的分頁換了，這頁也跟著換
applyTheme(document.documentElement.dataset.theme);

// ---------- 主持人上次的設定（討論主題、參考資料以外的側欄設定）：settings 記討論設定和與會者；模型、主席、實作各自記在 models／chair／impl ----------
const SET_IDS = ['rounds', 'length', 'style', 'summarizer', 'useWeb'];
(() => {
  const s = lsGet('settings'), o = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  if (Array.isArray(o.order) && o.order.length === order.length && new Set(o.order).size === order.length && o.order.every(id => typeof id === 'string' && Object.hasOwn(META, id))) order = [...o.order];
  if (Array.isArray(o.on)) agentOn = new Set(o.on.filter(id => typeof id === 'string' && Object.hasOwn(META, id)));
  for (const id of SET_IDS) ctlSet($(id), o[id]);
})();
function saveSettings() { lsSet('settings', { ...Object.fromEntries(SET_IDS.map(id => [id, ctlGet($(id))])), order, on: order.filter(id => agentOn.has(id)) }); }
for (const id of SET_IDS) $(id).addEventListener('change', saveSettings);
// 各家模型：清單和預設來自 /api/models；主持人的選擇記在 localStorage（只影響新會議）
let models = null;
let pickedModels = (() => { try { return JSON.parse(localStorage.getItem('models')) || {}; } catch { return {}; } })();
const modelOf = id => models && models.lists[id].some(x => x.id === pickedModels[id]) ? pickedModels[id] : models?.defaults[id];
// /api/models 回來的格式要對（例如伺服器出錯回 { error }），不然整個與會者清單會畫不出來
const modelsOk = j => !!j && typeof j === 'object' && !!j.lists && !!j.defaults && Object.keys(META).every(id => Array.isArray(j.lists[id]) && j.lists[id].every(x => x && typeof x.id === 'string'));
const modelName = id => id || '預設（codex 設定）';
const modelsText = o => Object.entries(o).filter(([a]) => META[a]).map(([a, id]) => `${META[a].name} ${modelName(id)}`).join('、');
// 打開的這場會議目前用的模型（start／continue／models 事件帶來的；/model 可以中途換），顯示在與會者下方
let meetingModels = null;
let meetingChair = null;   // 這場會議的主席設定（start／continue／chairset 事件帶來的；/chair 可以中途換）
const CHAIR_MODE_NAMES = { off: '關閉', round: '每輪決定', turn: '每次發言決定' };
const chairText = c => c && c.mode !== 'off' ? `${META[c.agent]?.name || c.agent} ${modelName(c.model)}，${CHAIR_MODE_NAMES[c.mode] || c.mode}，共識門檻 ${Math.round(c.threshold * 100)}%` : '關閉';
function renderCurModels() {
  $('curModels').textContent = meetingModels ? `這場會議目前的模型：${modelsText(meetingModels)}（在下方輸入 /model 可以中途換）` +
    (meetingChair ? `；主席：${chairText(meetingChair)}（/chair 可以中途改）` : '') : '';
}

function renderAgents() {
  $('agents').innerHTML = order.map((id, i) => {
    const st = status[id] && typeof status[id] === 'object' ? status[id] : null;
    return `<div class="agent-pick">
      <input type="checkbox" value="${id}" ${agentOn.has(id) ? 'checked' : ''}>
      <span class="dot" style="background:${META[id].color}"></span>${META[id].name}
      <button class="mv" data-i="${i}" data-d="-1" title="往前">▲</button><button class="mv" data-i="${i}" data-d="1" title="往後">▼</button>
      <span class="st ${st ? (st.ok ? 'ok' : 'bad') : ''}" title="${st ? esc(st.msg) : statusErr ? esc(statusErr) : ''}">${st ? (st.ok ? '● 就緒' + (st.tag ? `（${esc(st.tag)}）` : '') : '● ' + esc(st.msg)) : statusErr ? '狀態未知' : '檢查中…'}</span>
      ${models ? `<select class="mdl" data-a="${id}" title="${META[id].name} 用的模型（只影響新會議）">${models.lists[id].map(x =>
        `<option value="${esc(x.id)}"${x.id === modelOf(id) ? ' selected' : ''}>${esc(x.label)}${x.id === models.defaults[id] ? '（預設）' : ''}</option>`).join('')}</select>` : ''}
    </div>`;
  }).join('');
}
$('agents').addEventListener('click', e => {
  const b = e.target.closest('.mv'); if (!b) return;
  const i = +b.dataset.i, j = i + +b.dataset.d;
  if (j < 0 || j >= order.length) return;
  [order[i], order[j]] = [order[j], order[i]];
  renderAgents(); saveSettings();
});
$('agents').addEventListener('change', e => {
  if (e.target.matches('input[type=checkbox]')) { agentOn[e.target.checked ? 'add' : 'delete'](e.target.value); saveSettings(); return; }
  const s = e.target.closest('select.mdl'); if (!s) return;
  pickedModels[s.dataset.a] = s.value;
  localStorage.setItem('models', JSON.stringify(pickedModels));
});

renderAgents();   // 勾選清單先畫出來（不等伺服器）

// 各家狀態和模型清單：伺服器沒開、連不上或太慢時，卡片上說清楚並給「重試」，不會一直停在「檢查中…」
async function getJson(url, ms) {
  const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { http: r.status });
  return r.json();
}
async function retry(fn, times = 2) { for (let i = 1; ; i++) { try { return await fn(); } catch (e) { if (i >= times) throw e; await sleep(2000); } } }
const fetchErrText = e => e?.name === 'TimeoutError' ? '檢查逾時：伺服器回應太慢（可能正在忙），請稍後按重試'
  : e?.http ? `伺服器回應錯誤（${e.http}），請按重試；一直這樣的話看一下「AI 會議室伺服器」視窗裡的訊息` : SERVER_DOWN;
function agentsMsg(t) { $('agentsMsg').hidden = !t; $('agentsMsgText').textContent = t || ''; }
async function loadStatus() {
  const my = ++statusSeq;
  status = {}; statusErr = ''; agentsMsg(''); $('agentsRetry').disabled = true;
  renderAgents();
  // 模型清單不用等狀態檢查（狀態檢查要跑各家 CLI，伺服器那邊最多 20 秒）
  const pm = retry(() => getJson('/api/models', 15000).then(j => { if (!modelsOk(j)) throw Object.assign(new Error('模型清單格式不對'), { http: '資料格式不對' }); return j; }))
    .then(j => { if (my === statusSeq) { models = j; renderAgents(); renderChair(); } });
  const ps = retry(() => getJson('/api/status', 30000)).then(j => { if (my === statusSeq) status = j && typeof j === 'object' ? j : {}; });
  const res = await Promise.allSettled([pm, ps]);
  if (my !== statusSeq) return;
  const errs = res.filter(r => r.status === 'rejected').map(r => r.reason);
  if (res[1].status === 'rejected') statusErr = fetchErrText(res[1].reason);
  renderAgents();
  agentsMsg(errs.length ? fetchErrText(errs.find(e => e?.name !== 'TimeoutError' && !e?.http) || errs[0]) : '');   // 連不上優先說
  $('agentsRetry').disabled = false;
}
$('agentsRetry').onclick = () => loadStatus();

function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// 迷你 Markdown：粗體、斜體、行內程式碼、標題、清單、段落
function md(src) {
  const lines = esc(src).split('\n');
  let html = '', list = null, para = [], code = null;   // code：``` 區塊裡的行（已經跳脫過，原樣放進 <pre>）
  const inline = s => s.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  const flushP = () => { if (para.length) { html += `<p>${para.map(inline).join('<br>')}</p>`; para = []; } };
  const flushL = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const line of lines) {
    let m;
    if (code) { if (/^\s*```\s*$/.test(line)) { html += `<pre><code>${code.join('\n')}</code></pre>`; code = null; } else code.push(line); continue; }
    if (/^\s*```[\w+-]*\s*$/.test(line)) { flushP(); flushL(); code = []; continue; }
    if (!line.trim()) { flushP(); flushL(); continue; }
    if ((m = line.match(/^#{1,6}\s+(.*)/))) { flushP(); flushL(); html += `<h4>${inline(m[1])}</h4>`; continue; }
    if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { flushP(); if (list !== 'ul') { flushL(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(m[1])}</li>`; continue; }
    if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)/))) { flushP(); if (list !== 'ol') { flushL(); html += `<ol start="${m[1]}">`; list = 'ol'; } html += `<li>${inline(m[2])}</li>`; continue; }
    flushL(); para.push(line);
  }
  flushP(); flushL();
  if (code) html += `<pre><code>${code.join('\n')}</code></pre>`;   // 沒有收尾的 ``` 也照樣顯示成程式碼
  return html;
}

const feed = $('feed');
function scrollDown() { feed.scrollTop = feed.scrollHeight; }
function clearThinking() { feed.querySelectorAll('.thinking').forEach(n => n.remove()); }

function addMsg({ agent, speaker, text, cls = '', note = '' }) {
  const m = agent ? META[agent] : { color: 'var(--host)', letter: '主' };
  const div = document.createElement('div');
  div.className = `msg ${agent ? 'a-' + agent : 'host'} ${cls}`;   // a-claude／a-gpt／a-gemini：每位 AI 的顏色（見 CSS 的 --ac）
  div.innerHTML = `<div class="avatar" style="background-color:${m.color}">${m.letter}</div>
    <div class="bubble">
      <div class="who" style="color:${m.color}">${esc(speaker)}<small>${note}</small></div>
      <div class="content">${cls.includes('thinking') ? esc(text) : md(text)}</div></div>`;
  feed.appendChild(div); scrollDown();
  return div;
}
function divider(t, small) { const d = document.createElement('div'); d.className = 'divider' + (small ? ' small' : ''); d.textContent = t; feed.appendChild(d); scrollDown(); return d; }
// 主席的決策：一條細的分隔列；指示和待解問題收在可展開的區塊裡（內容是 AI 寫的，一律用 textContent）
function chairBar(ev) {
  const d = document.createElement('div');
  d.className = 'chairbar' + (ev.early ? ' early' : '') + (ev.fallback ? ' fb' : '');
  // 紀錄檔可能被改壞：陣列欄位先確認是陣列、文字欄位只收字串，不讓畫面掛掉或顯示 [object Object]
  const str = x => typeof x === 'string' ? x : '';
  const arr = x => Array.isArray(x) ? x.filter(a => typeof a === 'string') : [];
  const mentions = arr(ev.mentions);
  const who = `${META[ev.agent]?.name || ''} ${modelName(str(ev.model))}`;
  const names = arr(ev.next).map(a => META[a]?.name || a).join(' → ');
  const when = ev.turn ? '下一位' : ev.cont && ev.round === 1 ? '這一輪' : '下一輪';
  const line = ev.early ? (ev.by === 'consensus' ? '🪑 主席判定已有共識，提前結束討論' : '🪑 主席判定討論已經沒有新進展，提前結束討論')
    : ev.fallback ? `🪑 主席（${who}）這次沒有給出可用的安排，${when}照固定順序：${names}`
    : `🪑 主席（${who}）：${when} ${names}`;
  const extra = [Number.isFinite(ev.consensus) ? `共識 ${Math.round(ev.consensus * 100)}%` : '', str(ev.reason), ev.replan ? '主持人插話後重新安排' : '',
    mentions.length ? `主持人點名：${mentions.map(a => META[a]?.name || a).join('、')}` : ''].filter(Boolean);
  const top = document.createElement('div');
  top.textContent = line + (extra.length ? '｜' + extra.join('｜') : '');
  if (ev.fallback && str(ev.error)) top.title = ev.error;
  d.appendChild(top);
  const dir = ev.directive && typeof ev.directive === 'object' && !Array.isArray(ev.directive) ? Object.entries(ev.directive).filter(([, x]) => typeof x === 'string' && x) : [];
  const issues = arr(ev.open_issues);
  if (dir.length || issues.length) {
    const det = document.createElement('details'), sum = document.createElement('summary'), ul = document.createElement('ul');
    sum.textContent = [dir.length ? `主席的指示（${dir.length}）` : '', issues.length ? `待解問題（${issues.length}）` : ''].filter(Boolean).join('・');
    for (const [a, x] of dir) { const li = document.createElement('li'); li.textContent = `請 ${META[a]?.name || a}：${x}`; ul.appendChild(li); }
    for (const x of issues) { const li = document.createElement('li'); li.textContent = `待解：${x}`; ul.appendChild(li); }
    det.append(sum, ul); d.appendChild(det);
  }
  feed.appendChild(d); scrollDown(); return d;
}

const fmtTok = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0);
const usageText = u => u ? `輸入 ${fmtTok(u.input)}${u.cached ? `（快取 ${fmtTok(u.cached)}）` : ''} · 輸出 ${fmtTok(u.output)}` : '';
const USAGE_NAMES = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', compress: '紀錄整理', chair: '主席', memory: '記憶整理' };
function renderUsage(totals) {
  const rows = Object.entries(totals || {});
  if (!rows.length) { $('usage').innerHTML = '<tr><td colspan="3" class="muted">開會後顯示</td></tr>'; return; }
  const sum = rows.reduce((a, [, u]) => ({ input: a.input + u.input, cached: a.cached + u.cached, output: a.output + u.output }), { input: 0, cached: 0, output: 0 });
  const cell = u => `<td>${fmtTok(u.input)}${u.cached ? `<br><small style="color:var(--muted)">快取 ${fmtTok(u.cached)}</small>` : ''}</td><td>${fmtTok(u.output)}</td>`;
  $('usage').innerHTML = '<tr><th></th><th>輸入</th><th>輸出</th></tr>' +
    rows.map(([k, u]) => `<tr><td>${USAGE_NAMES[k] || esc(k)} <small style="color:var(--muted)">×${u.calls}</small></td>${cell(u)}</tr>`).join('') +
    `<tr class="total"><td>合計</td>${cell(sum)}</tr>`;
}

// ---------- 參考資料：選資料夾／選檔案，讀成文字後隨「開始會議」送出 ----------
const ATTACH_MAX_CHARS = 200000;      // 要跟 server.js 的 ATTACH_MAX_CHARS 一致
const AUTO_CHECK_MAX = 50000;         // 單檔超過這個字數，預設不勾（例如 package-lock.json）
const MAX_FILE_BYTES = 1024 * 1024;   // 超過 1MB 的檔案直接略過
const MAX_SCAN = 1000;                // 一次最多掃這麼多個檔案
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv', '.next', '.nuxt', '.cache',
  '.pytest_cache', '.mypy_cache', '.idea', '.gradle', 'dist', 'build', 'coverage', 'target']);
const BIN_EXT = new Set(('png jpg jpeg gif webp bmp ico tif tiff psd ai heic avif pdf zip rar 7z gz tar tgz bz2 xz exe dll so dylib bin dat db sqlite ' +
  'class jar war pyc pyo o obj lib a wasm doc docx xls xlsx ppt pptx odt mp3 mp4 wav flac ogg m4a mov avi mkv webm woff woff2 ttf otf eot iso dmg msi').split(' '));
let attached = [];   // { path, content, on }
let skipped = [];

const fmtChars = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
async function readText(file) {
  const buf = await file.arrayBuffer();
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('\u0000')) return null;                       // 二進位檔
  const bad = (text.match(/�/g) || []).length;
  if (bad > 5 && bad > text.length / 200) {                        // 不是 UTF-8，試試 Big5（舊的繁中檔案）
    try { const b5 = new TextDecoder('big5').decode(buf); if ((b5.match(/�/g) || []).length < bad / 4) text = b5; } catch {}
  }
  return text;
}
async function addPicked(fileList) {
  const files = [...fileList];
  $('fileSum').className = ''; $('fileSum').textContent = `讀取中…（${files.length} 個檔案）`;
  let scanned = 0;
  for (const f of files) {
    const p = (f.webkitRelativePath || f.name).replace(/\\/g, '/');
    const parts = p.split('/');
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    if (parts.slice(0, -1).some(d => SKIP_DIRS.has(d))) continue;   // 相依套件、版本控制等資料夾不列
    if (attached.some(a => a.path === p)) continue;
    if (BIN_EXT.has(ext)) { skipped.push(`${p}（非文字檔）`); continue; }
    if (f.size > MAX_FILE_BYTES) { skipped.push(`${p}（超過 1MB）`); continue; }
    if (++scanned > MAX_SCAN) { skipped.push(`${p}（超過一次 ${MAX_SCAN} 個檔案的上限）`); continue; }
    const content = await readText(f);
    if (content === null) { skipped.push(`${p}（非文字檔）`); continue; }
    if (!content.trim()) continue;
    const used = attached.filter(a => a.on).reduce((s, a) => s + a.content.length, 0);
    attached.push({ path: p, content, on: content.length <= AUTO_CHECK_MAX && used + content.length <= ATTACH_MAX_CHARS });
  }
  attached.sort((a, b) => a.path.localeCompare(b.path));
  renderFiles();
}
function renderFiles() {
  $('fileList').innerHTML = attached.map((a, i) => `<label title="${esc(a.path)}"><input type="checkbox" data-i="${i}" ${a.on ? 'checked' : ''}>
    <span class="fp">&lrm;${esc(a.path)}&lrm;</span><span class="fs">${fmtChars(a.content.length)} 字</span></label>`).join('');
  const sel = attached.filter(a => a.on), total = sel.reduce((s, a) => s + a.content.length, 0);
  const sum = $('fileSum');
  sum.className = total > ATTACH_MAX_CHARS ? 'over' : '';
  if (!attached.length && !skipped.length) { sum.innerHTML = ''; return; }
  sum.innerHTML = (attached.length ? `已勾選 ${sel.length}/${attached.length} 個檔案，共 ${fmtChars(total)} 字元（粗估 ${fmtTok(Math.round(total / 3))} token，每次發言都會附上）` +
      (total > ATTACH_MAX_CHARS ? `<br>超過上限 ${fmtChars(ATTACH_MAX_CHARS)} 字元，請取消一些檔案` : '') +
      `<br><a href="#" id="allOn" style="color:var(--accent)">全選</a> · <a href="#" id="allOff" style="color:var(--accent)">全不選</a>` : '') +
    (skipped.length ? `<br><span title="${esc(skipped.join('\n'))}">略過 ${skipped.length} 個檔案（滑鼠移上來看清單）</span>` : '');
}
$('fileList').addEventListener('change', e => { const i = e.target.dataset.i; if (i != null) { attached[+i].on = e.target.checked; renderFiles(); } });
$('fileSum').addEventListener('click', e => {
  if (e.target.id !== 'allOn' && e.target.id !== 'allOff') return;
  e.preventDefault(); attached.forEach(a => a.on = e.target.id === 'allOn'); renderFiles();
});
$('pickDir').onclick = () => $('dirInput').click();
$('pickFiles').onclick = () => $('filesInput').click();
for (const id of ['dirInput', 'filesInput']) $(id).addEventListener('change', async e => { await addPicked(e.target.files); e.target.value = ''; });
$('clearFiles').onclick = () => { attached = []; skipped = []; renderFiles(); };

// ---------- 白板：主持人筆跡 + AI 的 SVG 圖層；每次變動後把整塊白板算成 PNG 上傳給伺服器，讓 AI 看 ----------
const BW = 1200, BH = 900;
const cv = $('board'), bctx = cv.getContext('2d');
let bstate = { key: null, version: -1, items: [] };   // key 變了 = 換了一塊白板（切換會議或伺服器重啟）
let pen = { c: '#222222', w: 4 };
let live = null, pending = [], sawPen = false;
const svgCache = new Map();   // 圖層 id → Promise<Image|null>
let renderSeq = 0, uploadedVersion = -1, lastImgs = [];

function loadSvg(it) {
  if (!svgCache.has(it.id)) svgCache.set(it.id, new Promise(res => {
    const img = new Image();   // 當成圖片算圖：SVG 裡的程式不會執行，也不會載入外部資源
    img.onload = () => res(img); img.onerror = () => res(null);
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(it.svg);
  }));
  return svgCache.get(it.id);
}
function drawStroke(g, s, from = 1) {
  g.strokeStyle = g.fillStyle = s.c; g.lineCap = g.lineJoin = 'round';
  const p = s.pts;
  if (p.length === 1) { g.beginPath(); g.arc(p[0][0], p[0][1], s.w * (0.5 + p[0][2]) / 2, 0, 7); g.fill(); return; }
  for (let i = Math.max(from, 1); i < p.length; i++) {
    g.lineWidth = s.w * (0.5 + (p[i - 1][2] + p[i][2]) / 2);
    g.beginPath(); g.moveTo(p[i - 1][0], p[i - 1][1]); g.lineTo(p[i][0], p[i][1]); g.stroke();
  }
}
function paintTo(g, st, imgs, extra) {
  g.fillStyle = '#fff'; g.fillRect(0, 0, BW, BH);
  st.items.forEach((it, i) => { if (it.kind === 'stroke') drawStroke(g, it); else if (imgs[i]) g.drawImage(imgs[i], 0, 0, BW, BH); });
  for (const s of extra) drawStroke(g, s);
}
function paint() { paintTo(bctx, bstate, lastImgs, live ? [...pending, live] : pending); }
async function renderBoard() {
  const seq = ++renderSeq, st = bstate;
  const imgs = await Promise.all(st.items.map(it => it.kind === 'svg' ? loadSvg(it) : null));
  if (seq !== renderSeq) return;   // 已經有更新的版本
  lastImgs = imgs; paint();
  if (st.version !== uploadedVersion) {
    uploadedVersion = st.version;
    const off = document.createElement('canvas'); off.width = BW; off.height = BH;
    paintTo(off.getContext('2d'), st, imgs, []);
    fetch('/api/board/snapshot', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: st.version, png: off.toDataURL('image/png') }) })
      .then(r => { if (!r.ok) throw 0; }).catch(() => { if (uploadedVersion === st.version) uploadedVersion = -1; });   // 失敗的話下次再傳
  }
}
function renderLayers() {
  const svgs = bstate.items.filter(it => it.kind === 'svg');
  const strokes = bstate.items.length - svgs.length;
  const count = {};
  $('layers').innerHTML = (strokes ? `<span>主持人手繪 ${strokes} 筆</span>` : '') + svgs.map(it => {
    const n = count[it.author] = (count[it.author] || 0) + 1, mm = META[it.author];
    return `<span style="border-color:${mm ? mm.color : 'var(--line)'}">${mm ? mm.name : esc(it.author)} 的圖 ${n}<button data-id="${esc(it.id)}" title="刪掉這張圖">✕</button></span>`;
  }).join('');
}
function applyBoard(ev) {
  const switched = ev.key !== bstate.key;
  if (switched) { svgCache.clear(); uploadedVersion = -1; }   // 不同白板的圖層 id 可能重複，快取整個丟掉
  bstate = { key: ev.key, version: ev.version, items: ev.items || [] };
  const ids = new Set(bstate.items.map(it => it.id));
  for (const id of svgCache.keys()) if (!ids.has(id)) svgCache.delete(id);
  // 白板開關：會議用自己存的設定；沒有會議時用伺服器記的最後選擇，伺服器還沒記（null）就用這台瀏覽器上次的選擇
  showBoardOn(ev.on != null ? ev.on : savedBoardOn());
  renderBoard(); renderLayers();
}
async function boardOp(body) {
  const r = await fetch('/api/board', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (!r || !r.ok) alert(r ? (await r.json().catch(() => ({}))).error || `HTTP ${r.status}` : SERVER_DOWN);
}
// 白板開關（唯一的開關）：開 = 顯示白板、AI 會看也能畫；關 = 收起白板、AI 完全不碰白板（內容保留）。新使用者預設關（省 token）
let boardOn = false;
const savedBoardOn = () => localStorage.getItem('boardOn') === '1';
function showBoardOn(on) {
  boardOn = !!on;
  $('boardPane').hidden = !boardOn;
  const b = $('boardToggle');
  b.textContent = boardOn ? '🖊️ 白板：開' : '🖊️ 白板：關';
  b.classList.toggle('off', !boardOn);
}
async function setBoardOn(on) {
  const was = boardOn;
  showBoardOn(on);
  if (!await postJson('/api/board/enable', { on })) return showBoardOn(was);
  localStorage.setItem('boardOn', on ? '1' : '0');   // 伺服器確認後才記住，當作新會議的預設
}

// 畫筆輸入（滑鼠、觸控、觸控筆；用過觸控筆後就忽略手指，避免手掌誤觸）
function bpt(e) {
  const r = cv.getBoundingClientRect();
  const p = e.pointerType === 'mouse' ? 0.5 : (e.pressure || 0.5);
  return [Math.round((e.clientX - r.left) * BW / r.width * 10) / 10, Math.round((e.clientY - r.top) * BH / r.height * 10) / 10, Math.round(p * 100) / 100];
}
cv.addEventListener('pointerdown', e => {
  if (e.pointerType === 'pen') sawPen = true;
  if ((e.pointerType === 'touch' && sawPen) || (e.pointerType === 'mouse' && e.button !== 0) || live) return;
  if (mode === 'legacy') return alert('舊紀錄只能檢視，不能在白板上畫');
  try { cv.setPointerCapture(e.pointerId); } catch {}
  live = { c: pen.c, w: pen.w, pts: [bpt(e)], pid: e.pointerId };
  drawStroke(bctx, live);
});
cv.addEventListener('pointermove', e => {
  if (!live || e.pointerId !== live.pid) return;
  const n = live.pts.length;
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  for (const ce of (evs.length ? evs : [e])) {
    const q = bpt(ce), l = live.pts[live.pts.length - 1];
    if (Math.hypot(q[0] - l[0], q[1] - l[1]) >= 1.5) live.pts.push(q);
  }
  if (live.pts.length > n) drawStroke(bctx, live, n);
});
async function endStroke(e) {
  if (!live || e.pointerId !== live.pid) return;
  const s = live; live = null;
  pending.push(s);
  await boardOp({ op: 'add', item: { c: s.c, w: s.w, pts: s.pts.slice(0, 5000) } });
  pending = pending.filter(x => x !== s); paint();
}
cv.addEventListener('pointerup', endStroke);
cv.addEventListener('pointercancel', endStroke);

$('btools').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.c) { pen.c = b.dataset.c; document.querySelectorAll('.btools .sw').forEach(x => x.classList.toggle('on', x === b)); }
  if (b.dataset.w) { pen.w = +b.dataset.w; document.querySelectorAll('.btools .wd[data-w]').forEach(x => x.classList.toggle('on', x === b)); }
});
$('bUndo').onclick = () => boardOp({ op: 'undo' });
$('bClear').onclick = () => { if (bstate.items.length && confirm('清空整塊白板（包含 AI 畫的圖）？')) boardOp({ op: 'clear' }); };
$('bSave').onclick = () => { const a = document.createElement('a'); a.href = cv.toDataURL('image/png'); a.download = '白板.png'; a.click(); };
$('boardToggle').onclick = () => setBoardOn(!boardOn);
$('layers').addEventListener('click', e => { const b = e.target.closest('button[data-id]'); if (b) boardOp({ op: 'remove', id: b.dataset.id }); });
try { localStorage.removeItem('boardOpen'); } catch {}   // 舊版只記「白板面板開著」，已由 boardOn 取代
showBoardOn(savedBoardOn());
paint();

let lastRound = 0, lastContRound = 0;
const EMPTY_HTML = feed.innerHTML;
function handle(ev) {
  switch (ev.type) {
    case 'reset':   // 連線／重連、打開紀錄、開新會議：清空畫面，接著會重播這場會議的內容
      feed.innerHTML = ev.id ? '' : EMPTY_HTML; lastRound = 0; renderUsage({}); implState = null; planRevise = false; meetingMem = null; memCurRender();
      meetingModels = null; meetingChair = null; renderCurModels(); meetingSummarizer = null;
      currentId = ev.id || null; setMode('none'); renderHistory(); break;
    case 'legacy': {   // 只有 .md 的舊紀錄：原文照登，只能看
      feed.innerHTML = ''; divider('舊紀錄（只能檢視，不能繼續）');
      const d = document.createElement('div'); d.className = 'legacy-md'; d.textContent = ev.text; feed.appendChild(d);
      feed.scrollTop = 0; setMode('legacy'); break;
    }
    case 'continue':
      clearThinking(); lastContRound = 0;
      if (ev.impl === 'revise') divider('繼續：依主持人的要求修改程式');
      else if (ev.impl === 'plan') divider('繼續：依主持人的意見修訂實作方案');
      else divider((ev.n > 1 ? `繼續討論（第 ${ev.n} 次）` : '繼續討論') + (ev.rounds > 1 ? ` · ${ev.rounds} 輪` : ''));
      planRevise = false;
      setMode('running');
      if (ev.chair) meetingChair = ev.chair;
      if (ev.models) { divider(`模型（沿用這場會議的設定）：${modelsText(ev.models)}`, true); meetingModels = ev.models; renderCurModels(); }
      if (ev.chair && ev.chair.mode !== 'off' && !ev.impl) divider(`🪑 主席：${chairText(ev.chair)}`, true);
      if (ev.memory) { meetingMem = ev.memory; memCurRender(); memStartDivider(ev.memory); }
      break;
    case 'memset':   // /memory on|off 改了這場要不要帶入主持人記憶（訊息本身由 setting 那則顯示）
      meetingMem = ev.memory; memCurRender(); break;
    case 'memoing':   // 正在整理這場會議要記住的事
      clearThinking(); divider(`🧠 正在整理這場會議要記住的事（${META[ev.agent]?.name || ''} ${modelName(typeof ev.model === 'string' ? ev.model : '')}）…`, true).classList.add('thinking'); break;
    case 'memcand':   // 整理好了（或存好了、略過了）：「🧠 要記住哪些？」卡片
      clearThinking(); memCard(ev.cand); break;
    case 'memorun':   // /memo：會議沒在進行時現在就整理，顯示為進行中（可以按停止或 Esc）
      clearThinking(); setMode('running'); break;
    case 'memchanged':   // 記憶檔被改了（/remember、存了會後記憶、別的分頁）：重抓清單；主持人記憶沒在改的話重新載入
      if (ev.kind === 'host') { if (!memHost.saving) memHostLoad(false); } else memLoadList();
      break;
    case 'chairset':   // /chair 改了主席設定（訊息本身由 setting 那則顯示）
      meetingChair = ev.chair; renderCurModels(); break;
    case 'chairing':   // 主席正在決定下一步
      clearThinking(); divider(`🪑 主席（${META[ev.agent]?.name || ''} ${modelName(ev.model)}）正在${ev.turn ? '決定下一位發言者' : '安排下一輪'}…`, true).classList.add('thinking'); break;
    case 'chair':
      clearThinking(); chairBar(ev); break;
    case 'models':   // /model 換了模型（訊息本身由 setting 那則顯示）
      meetingModels = ev.models; renderCurModels(); break;
    case 'approved':   // 主持人核准了方案：方案卡片收起來，開始實作
      closePlanCard('✅ 已核准，開始實作'); if (implState) implState = { ...implState, status: 'working' };
      planRevise = false; clearThinking(); setMode('running'); break;
    case 'compactrun':   // /compact：會議沒在進行時現在就壓縮，顯示為進行中（可以按停止或 Esc）
      clearThinking(); setMode('running'); break;
    case 'start':
      feed.innerHTML = ''; lastRound = 0; renderUsage({}); if (ev.id) currentId = ev.id; meetingSummarizer = ev.summarizer || null; setMode('running');
      if (ev.files?.length) {
        const names = ev.files.map(f => f.path);
        divider(`參考資料：${ev.files.length} 個檔案，${fmtChars(ev.files.reduce((s, f) => s + f.chars, 0))} 字元 · ` +
          names.slice(0, 5).join('、') + (names.length > 5 ? ` 等` : ''), true).title = names.join('\n');
      }
      if (ev.chair) meetingChair = ev.chair;
      if (ev.models) { divider(`模型：${modelsText(ev.models)}`, true); meetingModels = ev.models; renderCurModels(); }
      if (ev.chair && ev.chair.mode !== 'off') divider(`🪑 主席：${chairText(ev.chair)} · 最多 ${ev.rounds} 輪（有共識就提前結束）`, true);
      if (ev.web) divider('🌐 本場允許 AI 上網搜尋', true);
      meetingMem = ev.memory && typeof ev.memory === 'object' ? ev.memory : null; memCurRender(); memStartDivider(meetingMem);
      if (ev.impl) {
        implState = ev.impl; planRevise = false;
        divider(`🛠️ 實作模式：討論完由 ${META[ev.impl.implementer].name} 修改 ${ev.impl.repo}，其他人審查（最多修正 ${ev.impl.maxFixes} 次），最後由你決定採用或放棄`, true);
        if (ev.impl.approvePlan) divider('📝 實作前會先停下來，等你核准方案', true);
        if (IMPL_PERM[ev.impl.perm]) divider(`權限：${IMPL_PERM[ev.impl.perm]}` + (ev.impl.check ? ` · 檢查指令：${ev.impl.check}（沒過最多自動重修 ${ev.impl.tries} 次）` : '') + (ev.impl.goal ? ` · 目標：${ev.impl.goal}` : ''), true);
      }
      break;
    case 'phase':
      clearThinking(); divider('🛠️ ' + ev.text); break;
    case 'impl':
      clearThinking(); implState = ev.impl;
      if (ev.impl.status === 'awaiting') planCard(ev.impl);   // 等核准方案：方案卡片（核准／修改／放棄）
      else { closePlanCard(`${IMPL_STATUS[ev.impl.status] || ev.impl.status}`); planRevise = false; implCard(ev.impl); }
      loadHistory();
      if (mode === 'ended') setMode('ended');   // 更新輸入框提示（等決定時輸入的是修改要求）
      break;
    case 'usage':
      renderUsage(ev.totals); break;
    case 'board':
      applyBoard(ev); break;
    case 'compressing':
      clearThinking(); divider(ev.count ? `正在把較早的 ${ev.count} 則發言濃縮成摘要${ev.manual ? '（主持人要求）' : ''}…` : '正在依主持人的重點重新整理摘要…', true).classList.add('thinking'); break;
    case 'compressed':
      clearThinking(); divider(`已把較早的 ${ev.count} 則發言濃縮成摘要 · ${usageText(ev.usage)}`, true); break;
    case 'note': {
      // 重試提示放在「正在思考」泡泡上方，不清掉泡泡
      const d = divider(ev.text, true);
      const th = feed.querySelector('.msg.thinking');
      if (th) feed.insertBefore(d, th);
      break;
    }
    case 'thinking':
      clearThinking();
      if (ev.summary) divider(ev.plan ? '修訂實作方案' : '總結');
      else if (ev.impl) {}   // 實作／審查：分隔線由 phase 事件畫
      else if (ev.cont) {   // 只有一輪時「繼續討論」分隔線就夠了；多輪時每輪再標一次
        if (ev.cr && ev.cr !== lastContRound) { lastContRound = ev.cr; divider(`繼續討論第 ${ev.cr}/${ev.cn} 輪`); }
      }
      else if (ev.round !== lastRound) { lastRound = ev.round; divider(`第 ${ev.round} 輪`); }
      addMsg({ agent: ev.agent, speaker: ev.label || META[ev.agent].name, text: ev.impl === 'check' ? '正在執行檢查指令' : ev.impl && ev.impl !== 'review' ? '正在修改程式（可能要好幾分鐘）' : '正在思考', cls: 'thinking' }).querySelector('.content').classList.add('dots');
      break;
    case 'message':
      if (ev.setting) {   // 主持人用斜線指令改設定：一行系統訊息，放在「正在思考」泡泡上方、不清掉泡泡
        const d = divider(ev.text, true); d.classList.add('setting');
        const th = feed.querySelector('.msg.thinking'); if (th) feed.insertBefore(d, th);
        break;
      }
      clearThinking();
      if (ev.phase === 'check' && ev.check) { checkBox(ev.check); break; }
      addMsg({ agent: ev.agent, speaker: ev.speaker, text: ev.text, cls: ev.speaker.includes('總結') ? 'summary' : '',
               note: [ev.verdict === 'pass' ? '✅ 通過' : ev.verdict === 'fix' ? '⚠️ 需要修改' : '', ev.phase && ev.phase !== 'review' ? `🛠️ ${esc(ev.changed || '沒有改動')}` : '',
                      typeof ev.model === 'string' ? esc(modelName(ev.model)) + (ev.api === true ? ' · API' : '') : '', typeof ev.directive === 'string' && ev.directive ? `🪑 主席請你：${esc(ev.directive.length > 40 ? ev.directive.slice(0, 40) + '…' : ev.directive)}` : '', ev.drew ? `🖊️ 在白板上畫了 ${ev.drew} 張圖` : '', ev.ms ? `${(ev.ms / 1000).toFixed(0)} 秒` : '', usageText(ev.usage)].filter(Boolean).join(' · ') });
      break;
    case 'error':
      clearThinking();
      addMsg({ agent: ev.agent, speaker: `${META[ev.agent].name} 發生錯誤（跳過）`, text: ev.text, cls: 'err' });
      break;
    case 'implset':   // 斜線指令改了設定：更新狀態，結果卡片原地重畫（權限說明跟著變）
      implState = ev.impl; implCard(ev.impl, true); if (mode !== 'running') setMode(mode); break;
    case 'runcheck':
      clearThinking(); divider(`🧪 手動執行檢查指令：${ev.cmd}`, true); setMode('running'); break;
    case 'done':
      clearThinking();
      if (ev.run) divider(ev.stopped ? '已停止檢查指令' : '檢查指令跑完了', true);
      else if (ev.compact) divider(ev.stopped ? '已停止壓縮紀錄' : '壓縮紀錄結束', true);
      else if (ev.memo) divider(ev.stopped ? '已停止整理記憶' : '整理記憶結束', true);
      else divider(ev.stopped ? `會議已停止 · 逐字稿：${ev.file}` : `會議結束 · 逐字稿：${ev.file}`);
      if (ev.totals) renderUsage(ev.totals);
      setMode('ended'); break;
  }
}

// 畫面狀態：none 沒有會議／running 進行中／ended 已結束（可以繼續討論）／legacy 舊紀錄（只能看）
let mode = 'none';
const SAY_HINT = {
  none: '先開始一場會議，或從左側紀錄打開一場',
  running: '以主持人身分插話…（Enter 送出，Shift+Enter 換行）',
  ended: '會議已結束，輸入訊息讓大家繼續討論（右邊選幾輪）…（Enter 送出，Shift+Enter 換行）',
  legacy: '舊紀錄只能檢視，不能繼續',
};
const BOARD_NOTE = { none: '草稿白板：可以先畫好，按「開始會議」會帶進新會議', legacy: '舊紀錄沒有存白板，只能檢視、不能畫' };
function setMode(m) {
  const was = mode;
  mode = m; running = m === 'running';
  $('bNote').textContent = BOARD_NOTE[m] || '';
  const b = $('startBtn');
  b.textContent = running ? '停止會議' : '開始會議';
  b.classList.toggle('stop', running);
  const revise = m === 'ended' && implState?.status === 'pending';   // 實作模式等決定時：輸入的是給實作者的修改要求
  const awaiting = m === 'ended' && implState?.status === 'awaiting';   // 等核准方案
  if (!awaiting) planRevise = false;
  const planNote = awaiting && planRevise;   // 按了「修改方案」：輸入的是對方案的修改意見
  const reviser = META[meetingSummarizer]?.name || META[implState?.implementer]?.name || '總結者';
  $('say').placeholder = (revise ? `輸入修改要求，${META[implState.implementer]?.name || '實作者'} 會照著改、再送審查…（Enter 送出，Shift+Enter 換行）`
    : planNote ? `輸入對實作方案的修改意見，${reviser} 會修訂方案再給你核准…（Enter 送出，Shift+Enter 換行）`
    : awaiting ? '方案等你核准：按上方卡片的按鈕；或輸入訊息讓大家繼續討論（討論完會重新整理方案）…（Enter 送出）'
    : SAY_HINT[m]) + (m === 'running' || m === 'ended' ? ' · 打 / 看指令' : '');
  if (!(m === 'running' || m === 'ended')) slashPop.hide();
  $('say').disabled = $('sayBtn').disabled = !(m === 'running' || m === 'ended');
  $('sayBtn').textContent = revise ? '修改' : planNote ? '送出意見' : m === 'ended' ? '繼續' : '插話';
  $('contRounds').hidden = m !== 'ended' || revise || planNote;   // 只有會議結束後的「繼續」才需要選輪數
  $('memoBtn').hidden = m !== 'ended';   // 會議結束後才能手動整理記憶（/memo）
  document.querySelectorAll('.plan-card.open button.revise').forEach(x => { x.classList.toggle('on', planNote); x.textContent = planNote ? '取消修改' : '✏️ 修改方案'; });
  if ((was === 'running') !== running) loadHistory();   // 會議開始或結束時更新左側列表
}

// ---------- 左側會議紀錄 ----------
let hist = [], currentId = null, historyTimer = null;
function loadHistory() {   // 重播時狀態會連續切換好幾次，稍微等一下再抓
  clearTimeout(historyTimer);
  historyTimer = setTimeout(async () => {
    try { hist = await (await fetch('/api/meetings')).json(); } catch { return; }
    renderHistory();
  }, 250);
}
function renderHistory() {
  $('hList').innerHTML = hist.length ? hist.map(h => `<div class="hitem${h.id === currentId ? ' on' : ''}" data-id="${esc(h.id)}" title="${esc(h.topic)}">
      <div class="ht">${esc(h.topic)}</div>
      <div class="hm">${esc(h.time)} · ${h.count} 則${h.running ? '<span class="badge">進行中</span>' : ''}${h.legacy ? '<span class="badge old">舊紀錄</span>' : ''}${h.impl === 'pending' && !h.running ? '<span class="badge impl">待決定</span>' : ''}${h.impl === 'awaiting' && !h.running ? '<span class="badge impl">待核准</span>' : ''}</div></div>`).join('')
    : '<div class="hint" style="padding:0 8px">還沒有紀錄</div>';
}
async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).catch(() => null);
  if (!r) { alert(SERVER_DOWN); return false; }
  if (!r.ok) { alert((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`); return false; }
  return true;
}
$('hList').addEventListener('click', async e => {
  const it = e.target.closest('.hitem'); if (!it || it.dataset.id === currentId) return;
  if (await postJson('/api/meetings/open', { id: it.dataset.id })) loadHistory();
});
$('newBtn').onclick = async () => { if (await postJson('/api/meetings/new')) { loadHistory(); $('topic').focus(); } };
function collapseHistory(on) { $('history').classList.toggle('collapsed', on); localStorage.setItem('historyCollapsed', on ? '1' : ''); }
$('hToggle').onclick = () => collapseHistory(!$('history').classList.contains('collapsed'));
collapseHistory(!!localStorage.getItem('historyCollapsed'));

// 停止進行中的會議（「停止會議」按鈕和 Esc 共用）
async function stopMeeting() {
  if (!running || $('startBtn').disabled) return;
  $('startBtn').disabled = true;
  try { await fetch('/api/stop', { method: 'POST' }); } catch {}
  $('startBtn').disabled = false;
}
$('startBtn').onclick = async () => {
  if (running) return stopMeeting();
  const participants = order.filter(id => document.querySelector(`#agents input[value="${id}"]`).checked);
  const files = attached.filter(a => a.on).map(({ path, content }) => ({ path, content }));
  if (files.reduce((s, f) => s + f.content.length, 0) > ATTACH_MAX_CHARS) return alert('參考資料超過上限，請在左側取消一些檔案');
  const body = { topic: $('topic').value, participants, files, board: boardOn, web: $('useWeb').checked, rounds: $('rounds').value, length: $('length').value, style: $('style').value, summarizer: $('summarizer').value,
    chairMode: $('chairWho').value ? $('chairMode').value : 'off', consensusThreshold: $('chairTh').value,
    chair: $('chairWho').value ? { agent: $('chairWho').value, ...(models && $('chairModel').options.length ? { model: $('chairModel').value } : {}) } : undefined,
    models: models ? Object.fromEntries(Object.keys(META).map(id => [id, modelOf(id)])) : undefined,
    memory: { host: $('memHostOn').checked, extract: $('memExtract').checked, refs: memListLoaded ? memRefs.filter(n => memList.some(x => x.name === n)) : memRefs },
    impl: $('implOn').checked ? { repo: $('implRepo').value, implementer: $('implWho').value, maxFixes: $('implFixes').value,
      perm: $('implPerm').value, goal: $('implGoal').value, check: $('implCheck').value, tries: $('implTries').value, approvePlan: $('implApprove').checked } : undefined };
  if (body.impl && body.impl.perm === 'full' && !confirm(`權限是「🔓 完全自由」：${META[body.impl.implementer].name} 可以不經把關執行任何指令、上網、讀寫這台電腦上的任何檔案（不只專案資料夾）。\n\n確定要這樣開始嗎？`)) return;
  const res = await fetch('/api/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) return alert(SERVER_DOWN);
  if (!res.ok) alert((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
};

const FULL_CONFIRM = who => `權限是「🔓 完全自由」：${who} 可以不經把關執行任何指令、上網、讀寫這台電腦上的任何檔案（不只專案資料夾）。\n\n確定要這樣開始嗎？`;
const SLASH = /^\/(goal|check|tries|perm|run|help|model|compact|chair|remember|memory|memo)(?=\s|$)/;
async function interject() {
  const text = $('say').value.trim(); if (!text) return;
  const rounds = $('contRounds').hidden ? undefined : +$('contRounds').value;
  const body = { text, rounds };
  // 等核准方案時按了「修改方案」：這則訊息是對方案的修改意見（斜線指令不算）
  if (planRevise && mode === 'ended' && implState?.status === 'awaiting' && !SLASH.test(text)) body.planRevise = true;
  // 打錯的指令（例如 /he、/modle）不送出，免得被當成插話或修改意見、叫 AI 花 token；/src/app.js 這種路徑不算
  if (/^\/[A-Za-z]*(\s|$)/.test(text) && !SLASH.test(text)) {
    const d = divider(`不認得的指令「${text.split(/\s/)[0]}」，輸入 /help 看可用的指令（訊息沒有送出）`, true); d.classList.add('local'); return;
  }
  // 斜線指令「/perm full」：跟開始會議時一樣先確認
  if (SLASH.test(text) && /^\/perm\s+full\s*$/.test(text)) {
    if (!confirm(FULL_CONFIRM(META[implState?.implementer]?.name || '實作者').replace('開始嗎', '切換嗎'))) return;
    body.confirm = true;
  }
  const res = await fetch('/api/interject', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) return alert(SERVER_DOWN);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) return alert(j.error || `HTTP ${res.status}`);
  $('say').value = ''; growSay(); slashPop.hide();
  if (body.planRevise) { planRevise = false; setMode(mode); }
  if (j.local) { const d = divider(j.local, true); d.classList.add('local'); }   // /goal、/help：只顯示在自己的畫面，不存
}
$('sayBtn').onclick = interject;
try { ctlSet($('contRounds'), localStorage.getItem('contRounds')); } catch {}   // 記住上次選的輪數（不合法就用預設 1 輪）
$('contRounds').onchange = () => { try { localStorage.setItem('contRounds', $('contRounds').value); } catch {} };
// 輸入框：跟著內容長高（最多約 40% 視窗高，再多就捲動）
function growSay() {
  const s = $('say'), max = Math.round(innerHeight * 0.4);
  if (!s.value) { s.style.height = ''; s.style.overflowY = 'hidden'; return; }   // 空的：回到 2 行（不讓提示文字撐高）
  s.style.height = 'auto';
  const h = s.scrollHeight + 2;
  s.style.height = Math.min(h, max) + 'px';
  s.style.overflowY = h > max ? 'auto' : 'hidden';
}
// 斜線指令提示：輸入「/」開頭時在輸入框上方列出指令；↑↓ 選、Tab 或點一下填入、Esc 關掉
// /model /compact /chair /remember /memory /memo /help 所有會議都能用；第 4 欄 true = 只限實作模式
const slashPop = (() => {
  const ALL = [['/model', '換模型：/model claude|gpt|gemini 模型（只打 /model 看目前模型）', ' '], ['/compact', '現在就把較早的紀錄濃縮成摘要（可附要保留的重點）', ''],
    ['/chair', '主席：/chair off|round|turn 或 /chair claude|gpt|gemini 模型（只打 /chair 看目前設定）', ' '],
    ['/remember', '記住一件事：加進主持人記憶（這場下一次呼叫 AI 起生效）', ' '], ['/memory', '看主持人記憶和這場帶入的專案記憶；/memory on|off 切換', ''],
    ['/memo', '現在整理這場會議要記住的決議／事實／待辦（你勾選後才存）', ''],
    ['/goal', '設定目標／完成條件（只打 /goal 顯示目前設定）', ' ', true], ['/check', '設定檢查指令；/check off 取消', ' ', true], ['/tries', '檢查沒過最多自動重修幾次（0～5）', ' ', true],
    ['/perm', '權限等級：check／auto／full', ' ', true], ['/run', '現在在工作區跑一次檢查指令（不叫 AI）', '', true], ['/help', '列出所有指令和快捷鍵', '']];
  const box = $('slashPop');
  let list = [], sel = 0;
  const hide = () => { box.hidden = true; list = []; };
  const render = () => { box.innerHTML = list.map(([c, d], i) => `<div class="${i === sel ? 'on' : ''}" data-i="${i}"><b>${esc(c)}</b><span>${esc(d)}</span></div>`).join(''); box.hidden = !list.length; };
  const update = () => {
    const v = $('say').value;
    if (!(mode === 'running' || mode === 'ended') || !/^\/\S*$/.test(v)) return hide();   // 只在還在打指令名稱時顯示
    list = ALL.filter(([c, , , implOnly]) => (!implOnly || implState) && c.startsWith(v.toLowerCase()));
    if (list.length === 1 && list[0][0] === v) list = [];   // 已經打完整了
    sel = Math.min(sel, Math.max(list.length - 1, 0)); render();
  };
  const fill = i => { const [c, , tail] = list[i]; $('say').value = c + tail; hide(); growSay(); $('say').focus(); };
  box.addEventListener('mousedown', e => { const d = e.target.closest('div[data-i]'); if (!d) return; e.preventDefault(); fill(+d.dataset.i); });
  return { hide, update, key(e) {
    if (box.hidden || !list.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { sel = (sel + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length; render(); return true; }
    if (e.key === 'Tab') { fill(sel); return true; }
    if (e.key === 'Escape') { hide(); return true; }
    return false;
  } };
})();
$('say').addEventListener('input', () => { growSay(); slashPop.update(); });
$('say').addEventListener('blur', () => setTimeout(slashPop.hide, 150));
$('say').addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;   // 中文輸入法選字中：Enter／方向鍵交給輸入法
  if (slashPop.key(e)) { e.preventDefault(); return; }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); interject(); }   // Shift+Enter 換行
});
// Esc：停止進行中的會議（跟「停止會議」按鈕一樣）；指令選單開著時只關選單，輸入法選字中不處理
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.repeat) return;   // 輸入框裡的 Esc 已經關掉選單（defaultPrevented）就不再停止
  if ($('memDlg').open) return;   // 專案記憶的編輯視窗開著：Esc 交給視窗（關掉視窗），不停止會議
  if (e.isComposing || e.keyCode === 229) return;
  if (!$('slashPop').hidden) { e.preventDefault(); slashPop.hide(); return; }
  if (running) { e.preventDefault(); stopMeeting(); }
});
addEventListener('resize', growSay);

// ---------- 主席：側欄設定（記在 localStorage，只影響新會議） ----------
let chairPick = (() => { try { return JSON.parse(localStorage.getItem('chair')) || {}; } catch { return {}; } })();
function renderChair() {
  const who = $('chairWho').value, on = !!who, sel = $('chairModel');
  sel.disabled = !on; $('chairOpts').style.display = on ? '' : 'none';
  if (on && models) {
    const def = models.chairDefaults?.[who] ?? models.defaults[who], want = chairPick.models?.[who];
    const cur = models.lists[who].some(x => x.id === want) ? want : def;
    sel.innerHTML = models.lists[who].map(x => `<option value="${esc(x.id)}"${x.id === cur ? ' selected' : ''}>${esc(x.label)}${x.id === def ? '（預設）' : ''}</option>`).join('');
    sel.value = cur;
  } else sel.innerHTML = on ? '<option value="" selected>（預設）</option>' : '<option value="">—</option>';   // 模型清單還沒載入：送出時不帶模型 = 伺服器用主席預設（便宜的模型）
  $('roundsLabel').textContent = on ? '最多輪數' : '輪數';
  $('chairHint').textContent = on
    ? `主席（${META[who].name}，最好不是與會者）${$('chairMode').value === 'turn' ? '在每次發言後' : '在每輪結束時'}讀紀錄，安排接下來誰講、要回應什麼，並判斷共識；共識達到門檻就提前結束、進入總結。每次決策多一次主席模型的呼叫；主席出錯時照固定順序繼續。插話裡用 @GPT 這類點名，主席會先排他。`
    : '主席關閉：大家照順序輪流發言，講滿輪數（跟以前一樣）。';
}
function saveChair() {
  const who = $('chairWho').value;
  chairPick = { ...chairPick, who: who || 'off', mode: $('chairMode').value, th: $('chairTh').value };
  if (who && models && $('chairModel').options.length) chairPick.models = { ...(chairPick.models || {}), [who]: $('chairModel').value };
  localStorage.setItem('chair', JSON.stringify(chairPick));
}
if (!chairPick || typeof chairPick !== 'object' || Array.isArray(chairPick)) chairPick = {};
ctlSet($('chairWho'), chairPick.who === 'off' ? '' : chairPick.who);   // 新會議預設：Claude 當主席（便宜的模型）、每輪決定、共識門檻 0.8
ctlSet($('chairMode'), chairPick.mode);
ctlSet($('chairTh'), chairPick.th);
$('chairWho').addEventListener('change', () => { renderChair(); saveChair(); });
$('chairMode').addEventListener('change', () => { renderChair(); saveChair(); });
for (const id of ['chairModel', 'chairTh']) $(id).addEventListener('change', saveChair);
renderChair();

// ---------- 實作模式：側欄設定（記在 localStorage）＋ 結果卡片（採用／放棄、完整 diff） ----------
// 權限說明隨等級和實作者變（完全自由用紅字）
const IMPL_HINT = {
  check: { claude: 'Claude 只能讀寫專案裡的檔案，不能執行任何指令；檢查指令由 AI 會議室在工作區執行。', gpt: 'GPT（codex）在沙盒裡工作：只能寫工作區、不能上網（codex 讀檔也靠沙盒裡的指令）；檢查指令由 AI 會議室在工作區執行。' },
  auto: { claude: 'Claude 可以執行指令（建置、測試、裝套件），每個動作先經過 Claude 的自動模式分類器把關、擋掉危險的；這是 AI 判斷，不是沙盒。', gpt: 'GPT（codex）可以執行指令，但仍在沙盒裡：只能寫工作區，可以上網（裝套件用）。' },
  full: { claude: '⚠️ Claude 跳過所有權限檢查：可以執行任何指令、上網、讀寫這台電腦上的任何檔案。只在你信任這個任務時使用。', gpt: '⚠️ GPT（codex）不用沙盒：可以執行任何指令、上網、讀寫這台電腦上的任何檔案。只在你信任這個任務時使用。' },
};
let implState = null;   // 目前這場會議的實作狀態（start／impl 事件帶來的）
const IMPL_IDS = ['implOn', 'implRepo', 'implWho', 'implFixes', 'implPerm', 'implGoal', 'implCheck', 'implTries', 'implApprove'];
let implCheckAuto = false;   // 檢查指令是依專案自動偵測填的（主持人一動手改就算他自己的，之後選別的資料夾也不會蓋掉）
function implHint() {
  const p = $('implPerm').value, h = $('implPermHint');
  h.textContent = (IMPL_HINT[p] || IMPL_HINT.auto)[$('implWho').value === 'gpt' ? 'gpt' : 'claude'] + ($('implCheck').value.trim() && p !== 'full' ? ' 注意：檢查指令不在沙盒裡跑，會直接執行 AI 改過的程式。' : '');
  h.className = 'hint' + (p === 'full' ? ' warn' : '');
}
function implSave() {
  $('implBox').hidden = !$('implOn').checked; implHint();
  lsSet('impl', { on: $('implOn').checked, repo: $('implRepo').value.trim(), who: $('implWho').value, fixes: $('implFixes').value,
    perm: $('implPerm').value, goal: $('implGoal').value, check: $('implCheck').value.trim(), checkAuto: implCheckAuto, tries: $('implTries').value, approve: $('implApprove').checked });
}
function implRestore(s) {   // 存過的值逐欄驗證，不合法（或沒存）就用 HTML 寫的預設
  if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
  ctlSet($('implOn'), s.on); ctlSet($('implRepo'), s.repo); ctlSet($('implWho'), s.who); ctlSet($('implFixes'), s.fixes);
  ctlSet($('implPerm'), s.perm); ctlSet($('implGoal'), s.goal); ctlSet($('implCheck'), s.check); ctlSet($('implTries'), s.tries);
  ctlSet($('implApprove'), s.approve);   // 預設關
  implCheckAuto = s.checkAuto === true && !!$('implCheck').value.trim();
  $('implCheckHint').hidden = !implCheckAuto;
  $('implBox').hidden = !$('implOn').checked; implHint();
}
// 選好資料夾後伺服器建議的檢查指令：只在欄位空著（或上次也是自動填的）時填入
function applySuggestedCheck(cmd) {
  const el = $('implCheck');
  if (el.value.trim() && !implCheckAuto) return;
  const v = typeof cmd === 'string' && ctlValid(el, cmd) ? cmd : '';
  el.value = v; implCheckAuto = !!v; $('implCheckHint').hidden = !v;
  implSave();
}
implRestore(lsGet('impl'));
for (const id of IMPL_IDS) $(id).addEventListener('change', implSave);
$('implCheck').addEventListener('input', () => { implCheckAuto = false; $('implCheckHint').hidden = true; });
// 檢查指令的結果（✅／❌、指令、花多久、可展開的輸出）
const checkHead = c => `${c.ok ? '✅ 檢查通過' : c.timedOut ? '❌ 檢查逾時' : '❌ 檢查沒通過'} · <code>${esc(c.cmd)}</code> · 結束代碼 ${c.code == null ? '—' : esc(c.code)} · ${(Number(c.ms) / 1000 || 0).toFixed(1)} 秒`;
function checkBox(c) {
  const d = document.createElement('div');
  d.className = 'check-res' + (c.ok ? '' : ' fail');
  d.innerHTML = `${checkHead(c)}<details${c.ok ? '' : ' open'}><summary>輸出（最後一段）</summary><pre>${esc(c.out || '（沒有輸出）')}</pre></details>`;
  feed.appendChild(d); scrollDown();
}
// 「📂 選資料夾」：由伺服器跳出 Windows 的選資料夾視窗（瀏覽器拿不到完整路徑），選到還不是 git repo 的資料夾就問要不要自動建立
(() => {
  const msg = (t, cls = '') => { $('implRepoMsg').textContent = t; $('implRepoMsg').className = cls; };
  const post = async (u, body) => { const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status)); return d; };
  const setRepo = p => { $('implRepo').value = p; $('implRepo').dispatchEvent(new Event('change')); };
  const describe = d => {
    if (d.self) return msg('這是 AI 會議室自己的資料夾（或它的上層），不能拿來實作，請換一個', 'err');
    if (d.isRepo && d.hasCommit) {
      const norm = x => String(x).replace(/[\\/]+/g, '\\').replace(/\\$/, '').toLowerCase();
      if (d.top && norm(d.top) !== norm(d.path)) return msg('✓ 可以用。這個資料夾在 git repo「' + d.top + '」裡面，AI 會以整個 repo 為範圍修改', 'ok');
      return msg(d.empty ? '✓ 可以用（目前是空的，AI 會從零開始寫）' : '✓ 可以用', 'ok');
    }
    return false;
  };
  let pickSeq = 0;   // 視窗沒出現時可以再按一次：伺服器會關掉舊的視窗重開，舊那次的回應直接忽略
  $('implPick').onclick = async () => {
    const btn = $('implPick'), my = ++pickSeq; btn.textContent = '🔄 沒看到？再開一次';
    msg('「瀏覽資料夾」視窗開啟中，通常幾秒內會出現在螢幕中間；沒看到的話看一下工作列，或再按一次按鈕');
    try {
      const d = await post('/api/pick-folder', { init: $('implRepo').value });
      if (my !== pickSeq) return;
      if (d.cancelled) return msg('');
      setRepo(d.path);
      applySuggestedCheck(d.suggestedCheck);
      if (describe(d) !== false) return;
      const what = d.isRepo ? '這個 git repo 還沒有任何 commit' : '這個資料夾還不是 git repo';
      const how = d.empty ? '會建立一個空的起始版本，AI 從零開始寫。' : '資料夾裡現有的檔案會一起提交成第一個版本，AI 才看得到它們（.gitignore 排除的除外）。';
      if (!confirm(what + '：\n' + d.path + '\n\n要幫你自動建立嗎？' + how + '\n只在你的電腦上建立，不會上傳到任何地方。')) return msg(what + '，要先建立才能開始實作', 'err');
      msg('建立中…');
      const r = await post('/api/impl/init-repo', { path: d.path });
      applySuggestedCheck(r.suggestedCheck);
      describe(r) === false ? msg('建立好了', 'ok') : null;
    } catch (e) { if (my === pickSeq) msg(e.message, 'err'); }
    finally { if (my === pickSeq) btn.textContent = '📂 選資料夾'; }
  };
  $('implRepo').addEventListener('input', () => msg(''));
})();
const IMPL_STATUS = { pending: '等你決定', adopted: '已採用（已合併）', discarded: '已放棄', planned: '還沒開始實作', working: '實作中', awaiting: '等你核准方案' };
const IMPL_PERM = { check: '🔒 只跑檢查', auto: '🛡️ 自動把關', full: '🔓 完全自由' };
const q = s => `"${s}"`;
// 實作前核准方案：方案卡片（核准開始實作／修改方案／放棄實作）。一次只留一張「等核准」的卡片；核准或結束後收起來（保留當紀錄）
function closePlanCard(label) {
  feed.querySelectorAll('.plan-card.open').forEach(c => {
    c.classList.remove('open'); c.classList.add('closed');
    c.querySelectorAll('.ibtns, .hint').forEach(n => n.remove());
    const h = c.querySelector('.ih'); if (h) h.textContent = `📝 實作方案 · ${label}`;
  });
}
function planCard(im) {
  feed.querySelectorAll('.plan-card.open').forEach(n => n.remove());   // 舊的等核准卡片換成最新的
  const who = META[im.implementer]?.name || '實作者', p = im.proposed && typeof im.proposed.text === 'string' ? im.proposed : null;
  const reviser = META[meetingSummarizer]?.name || who;
  const div = document.createElement('div');
  div.className = 'impl-card plan-card open';
  div.innerHTML = `<div class="ih">📝 實作方案 · 等你核准</div>
    <div class="im">${p ? `由 ${esc(p.by || '總結者')} 整理` : '沒有總結（沒有指定總結者，或總結沒有成功）'} · 實作者 ${esc(who)} · 專案 <code>${esc(im.repo)}</code>` +
      (IMPL_PERM[im.perm] ? ` · 權限 ${IMPL_PERM[im.perm]}` : '') + (im.goal ? `<br>目標：${esc(im.goal)}` : '') + '</div>' +
    (p ? `<div class="content plan-text">${md(p.text)}</div>` : `<div class="im" style="margin:8px 0">核准後 ${esc(who)} 會依整段討論實作；也可以按「修改方案」請 ${esc(reviser)} 先整理一份方案。</div>`) +
    `<div class="ibtns"><button class="approve">✅ 核准開始實作</button><button class="revise">✏️ 修改方案</button><button class="discard">放棄實作</button></div>
    <div class="hint">核准後 ${esc(who)} 才會開分支、開始改程式（原本的程式在你按「採用」之前都不會動）。按「修改方案」後在下方輸入意見，${esc(reviser)} 會修訂方案再給你核准；直接在下方輸入訊息則是讓大家繼續討論，討論完會重新整理方案。</div>`;
  div.addEventListener('click', async e => {
    const b = e.target.closest('.ibtns button'); if (!b) return;
    if (b.classList.contains('revise')) {
      planRevise = !planRevise; setMode(mode);
      if (planRevise) $('say').focus();
      return;
    }
    if (b.classList.contains('discard') && !confirm('放棄這場的實作？（還沒建立分支，原本的程式不受影響；之後不能再核准）')) return;
    div.querySelectorAll('.ibtns button').forEach(x => x.disabled = true);
    const ok = await postJson(b.classList.contains('approve') ? '/api/impl/approve' : '/api/impl/discard', { id: currentId });
    if (!ok) div.querySelectorAll('.ibtns button').forEach(x => x.disabled = false);
  });
  feed.appendChild(div); scrollDown();
  if (mode === 'ended') setMode('ended');
}
function implCard(im, inPlace = false) {   // inPlace：斜線指令改設定時，原地重畫現有的卡片（沒有卡片就不畫）
  const old = feed.querySelector('.impl-card:not(.plan-card):not(.mem-card)');
  if (inPlace && (!old || !im.branch)) return;
  if (!inPlace) feed.querySelectorAll('.impl-card:not(.plan-card):not(.mem-card)').forEach(n => n.remove());   // 只留最新的一張
  if (!im.branch) return;
  const st = im.stat && Array.isArray(im.stat.files) ? im.stat : null, pending = im.status === 'pending';
  const n = v => Number.isFinite(Number(v)) ? Number(v) : 0;   // 紀錄檔來的數字一律轉成數字再顯示
  const who = META[im.implementer]?.name || '';
  const div = document.createElement('div');
  div.className = 'impl-card' + (pending ? '' : ' done');
  const files = st && n(st.count) ? `<table>${st.files.slice(0, 60).map(f => `<tr><td>${esc(f.path)}</td>` +
      (f.add == null ? '<td colspan="2">二進位檔</td>' : `<td class="a">+${n(f.add)}</td><td class="d">−${n(f.del)}</td>`) + '</tr>').join('')}</table>` +
      (n(st.count) > 60 ? `<div class="im">…還有 ${n(st.count) - 60} 個檔案</div>` : '') + `<div class="im">共 ${n(st.count)} 個檔案，+${n(st.add)} −${n(st.del)}</div>`
    : '<div class="im" style="margin:8px 0">沒有改動</div>';
  div.innerHTML = `<div class="ih">🛠️ 實作結果 · ${IMPL_STATUS[im.status] || esc(im.status)}</div>
    <div class="im">實作者 ${who} · 分支 <code>${esc(im.branch)}</code>（從 <code>${esc(String(im.base || '').slice(0, 7))}</code>${im.baseBranch ? ` ${esc(im.baseBranch)}` : ''} 開始，提交 ${n(im.commits)} 次）<br>專案 <code>${esc(im.repo)}</code>` +
      (im.merged ? `<br>已合併進 <code>${esc(im.merged.into)}</code>（${esc(String(im.merged.sha || '').slice(0, 7))}）` : '') +
      (IMPL_PERM[im.perm] ? `<br>權限 ${IMPL_PERM[im.perm]}<span class="${im.perm === 'full' ? 'pw' : ''}">：${esc(IMPL_HINT[im.perm][im.implementer === 'gpt' ? 'gpt' : 'claude'])}</span>` : '') + (im.goal ? `<br>目標：${esc(im.goal)}` : '') + `</div>${files}` +
      (im.lastCheck && typeof im.lastCheck.cmd === 'string' ? `<div class="ck">最後一次檢查：${checkHead(im.lastCheck)}<details><summary>輸出（最後一段）</summary><pre>${esc(im.lastCheck.out || '（沒有輸出）')}</pre></details></div>`
        : im.check ? `<div class="ck im">檢查指令 <code>${esc(im.check)}</code>：還沒執行</div>` : '') +
    (n(im.commits) ? `<details class="idiff"><summary>完整 diff</summary><pre>載入中…</pre></details>` : '') +
    (pending ? `<div class="ibtns"><button class="adopt">採用（合併）</button><button class="discard">放棄</button></div>
      <details><summary>手動操作的指令</summary><pre>${esc([`cd /d ${q(im.repo)}`, `git merge --no-ff ${im.branch}`,
        `git worktree remove --force ${q(im.worktree)}`, `git branch -d ${im.branch}`, '', `放棄：git worktree remove --force ${q(im.worktree)}`, `      git branch -D ${im.branch}`].join('\n'))}</pre></details>
      <div class="hint">採用 = 把這個分支合併進原本資料夾目前所在的分支（原本的資料夾要先沒有未 commit 的改動）；放棄 = 刪掉分支和工作區。也可以在下方輸入修改要求，${who} 會照著改，再送審查；打 <code>/</code> 可以改目標、檢查指令、權限，或用 <code>/run</code> 手動跑檢查。</div>` : '');
  const d = div.querySelector('.idiff');
  if (d) d.addEventListener('toggle', async () => {
    if (!d.open || d.dataset.loaded) return;
    d.dataset.loaded = '1';
    const pre = d.querySelector('pre');
    let j; try { j = await (await fetch('/api/impl/diff?id=' + encodeURIComponent(currentId))).json(); } catch { j = { error: '連不到伺服器' }; }
    if (j.error || typeof j.text !== 'string') { pre.textContent = j.error || '取不到 diff'; delete d.dataset.loaded; return; }
    pre.innerHTML = j.text.split('\n').map(l => `<span class="${/^\+(?!\+\+)/.test(l) ? 'da' : /^-(?!--)/.test(l) ? 'dd' : l.startsWith('@@') ? 'dh' : ''}">${esc(l)}</span>`).join('\n') +
      (j.truncated ? `\n\n（太長，只顯示前 ${fmtChars(j.text.length)} 字元，共 ${fmtChars(j.size)}；完整內容請用 git diff 看）` : '');
  });
  div.addEventListener('click', async e => {
    const b = e.target.closest('.ibtns button'); if (!b) return;
    const adopt = b.classList.contains('adopt');
    if (!confirm(adopt ? `把 ${im.branch} 合併進原本的資料夾？` : '放棄這次的改動？（刪掉分支和工作區，原本的程式不受影響）')) return;
    div.querySelectorAll('.ibtns button').forEach(x => x.disabled = true);
    const ok = await postJson(adopt ? '/api/impl/adopt' : '/api/impl/discard', { id: currentId });
    if (!ok) div.querySelectorAll('.ibtns button').forEach(x => x.disabled = false);
  });
  if (inPlace) old.replaceWith(div); else { feed.appendChild(div); scrollDown(); }
}

// ---------- 長期記憶：側欄（帶入哪些記憶、主持人記憶編輯、專案記憶清單／編輯／刪除）＋ 會後「🧠 要記住哪些？」卡片 ----------
// 記憶內容和紀錄檔裡的卡片都當成不可信的資料：一律用 textContent／value 放進畫面（或先 esc），名稱送出前先檢查，伺服器會再驗證一次
const MEM_NAME_RE = /^[\p{L}\p{N} _-]{1,40}$/u, MEM_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|__proto__|prototype|constructor)$/i;
const memNameOk = s => typeof s === 'string' && MEM_NAME_RE.test(s) && !MEM_RESERVED.test(s);
const MEM_NAME_HINT = '名稱要 1～40 字，只能有文字、數字、空白、- 和 _（不能是 CON、NUL 這類保留名稱）';
const MEM_GROUPS = { decisions: '決議', facts: '事實', todos: '待辦' };
const MEM_REFS_MAX = 10;
let memList = [], memListLoaded = false, memMax = { host: 8000, project: 20000, inject: 30000 };
let memPick = (() => { const s = lsGet('memory'); return s && typeof s === 'object' && !Array.isArray(s) ? s : {}; })();
let memRefs = Array.isArray(memPick.refs) ? [...new Set(memPick.refs.filter(memNameOk))].slice(0, MEM_REFS_MAX) : [];
ctlSet($('memHostOn'), memPick.host); ctlSet($('memExtract'), memPick.extract);   // 預設都開
function memSave() { lsSet('memory', { host: $('memHostOn').checked, extract: $('memExtract').checked, refs: memRefs }); }
for (const id of ['memHostOn', 'memExtract']) $(id).addEventListener('change', () => { memSave(); memWarnUpdate(); });
async function memApi(method, url, body) {
  const r = await fetch(url, { method, cache: 'no-store', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) }).catch(() => null);
  if (!r) throw new Error(SERVER_DOWN);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(typeof j.error === 'string' ? j.error : `HTTP ${r.status}`), { status: r.status });
  return j;
}
const memUrl = n => '/api/memory/projects/' + encodeURIComponent(n);
// 主持人記憶（memory\host.md）：base 是伺服器的檔案版本，存檔時帶回去；被 /remember 或別的分頁改過時伺服器會拒絕覆蓋
let memHost = { base: null, saved: '', loaded: false, saving: false }, memHostErr = '';
function memHostRender() {
  const t = $('memHostText'), dirty = memHost.loaded && t.value !== memHost.saved;
  $('memHostSize').textContent = memHost.loaded ? `${fmtChars(t.value.length)}／${fmtChars(memMax.host)} 字${dirty ? '・還沒儲存' : ''}` : '載入中…';
  const st = $('memHostState');
  st.textContent = memHostErr || (!memHost.loaded ? '' : dirty ? '● 還沒儲存' : '✓ 已儲存');
  st.className = 'hint' + (memHostErr ? ' err' : dirty ? ' dirty' : '');
  $('memHostSave').disabled = !memHost.loaded || !dirty || memHost.saving;
  memWarnUpdate();
}
const memHostMsg = t => { memHostErr = t; memHostRender(); };
async function memHostLoad(force) {
  if (!force && memHost.loaded && $('memHostText').value !== memHost.saved) return memHostMsg('主持人記憶在別處被改過了（例如 /remember）；按「重新載入」會放棄你還沒儲存的修改');
  try {
    const j = await memApi('GET', '/api/memory/host');
    const text = typeof j.text === 'string' ? j.text : '';
    if (Number(j.max) > 0) memMax.host = Number(j.max);
    memHost = { base: typeof j.mtime === 'string' ? j.mtime : null, saved: text, loaded: true, saving: false };
    $('memHostText').value = text; memHostErr = '';
  } catch (e) { memHostErr = `讀不到主持人記憶：${e.message}`; }
  memHostRender();
}
$('memHostText').addEventListener('input', () => { memHostErr = ''; memHostRender(); });
$('memHostReload').onclick = () => { if ($('memHostText').value !== memHost.saved && !confirm('放棄還沒儲存的修改，重新載入主持人記憶？')) return; memHostLoad(true); };
$('memHostSave').onclick = async () => {
  const text = $('memHostText').value;
  if (text.length > memMax.host) return memHostMsg(`主持人記憶最多 ${memMax.host} 字（目前 ${text.length} 字）`);
  memHost.saving = true; memHostRender();
  try { const j = await memApi('PUT', '/api/memory/host', { text, base: memHost.base }); memHost = { ...memHost, base: typeof j.mtime === 'string' ? j.mtime : null, saved: text }; memHostErr = ''; }
  catch (e) { memHostErr = e.message; }
  memHost.saving = false; memHostRender();
};
// 專案記憶清單：勾選 = 帶進新會議（記在 localStorage；已經不在的名稱自動拿掉）
async function memLoadList() {
  let j;
  try { j = await memApi('GET', '/api/memory/projects'); } catch { return; }
  memList = Array.isArray(j.items) ? j.items.filter(x => x && memNameOk(x.name)).map(x => ({ name: x.name, chars: Number(x.chars) || 0 })) : [];
  if (Number(j.max) > 0) memMax.project = Number(j.max);
  if (Number(j.injectMax) > 0) memMax.inject = Number(j.injectMax);
  memListLoaded = true;
  const names = new Set(memList.map(x => x.name)), keep = memRefs.filter(n => names.has(n));
  if (keep.length !== memRefs.length) { memRefs = keep; memSave(); }
  memRenderList(); memRefreshCards();
}
function memRenderList() {
  $('memProjects').innerHTML = memList.map((x, i) => `<div class="mp"><label title="${esc(x.name)}"><input type="checkbox" data-i="${i}"${memRefs.includes(x.name) ? ' checked' : ''}><span class="nm">${esc(x.name)}</span></label>` +
    `<span class="sz">${fmtChars(x.chars)} 字</span><button type="button" data-edit="${i}">檢視／編輯</button><button type="button" class="del" data-del="${i}" title="移到 memory\\.trash 資料夾（需要的話可以從那裡找回）">刪除</button></div>`).join('');
  $('memEmpty').hidden = memList.length > 0;
  memWarnUpdate();
}
function memWarnUpdate() {
  const host = $('memHostOn').checked && memHost.loaded ? memHost.saved.trim().length : 0;
  const sel = memList.filter(x => memRefs.includes(x.name));
  const total = host + sel.reduce((a, x) => a + x.chars, 0), over = total > memMax.inject;
  const w = $('memWarn');
  w.className = 'hint' + (over ? ' over' : '');
  w.textContent = over ? `⚠️ 勾選的記憶共 ${fmtChars(total)} 字，超過上限 ${fmtChars(memMax.inject)} 字：每份記憶較舊的部分不會帶入`
    : host || sel.length ? `新會議會帶入：${[host ? '主持人記憶' : '', ...sel.map(x => x.name)].filter(Boolean).join('、')}（約 ${fmtChars(total)} 字，每次呼叫 AI 都會附上）` : '';
}
$('memProjects').addEventListener('change', e => {
  const c = e.target.closest('input[type=checkbox][data-i]'); if (!c) return;
  const n = memList[+c.dataset.i]?.name; if (!n) return;
  if (c.checked && !memRefs.includes(n) && memRefs.length >= MEM_REFS_MAX) { c.checked = false; return alert(`專案記憶最多帶入 ${MEM_REFS_MAX} 份`); }
  memRefs = c.checked ? [...new Set([...memRefs, n])] : memRefs.filter(x => x !== n);
  memSave(); memWarnUpdate();
});
$('memProjects').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const x = memList[+(b.dataset.edit ?? b.dataset.del)]; if (!x) return;
  if (b.dataset.edit != null) memOpen(x.name); else memDelete(x.name);
});
$('memNew').onclick = () => memOpen(null);
async function memDelete(name) {
  if (!confirm(`刪除專案記憶「${name}」？\n檔案會移到 memory\\.trash 資料夾（需要的話可以從那裡找回），之後的新會議不會再帶入。`)) return;
  try { await memApi('DELETE', memUrl(name)); } catch (e) { return alert(e.message); }
  memRefs = memRefs.filter(x => x !== name); memSave(); memLoadList();
}
// 專案記憶的檢視／編輯視窗（新增時可以填名稱）
let memDlgState = null;   // { name（null = 新增）, base, saved }
const memDlgMsg = (t, bad) => { $('memDlgMsg').textContent = t || ''; $('memDlgMsg').className = 'hint' + (bad ? ' err' : ''); };
const memDlgSize = () => { $('memDlgSize').textContent = `${fmtChars($('memDlgText').value.length)}／${fmtChars(memMax.project)} 字`; };
const memDlgDirty = () => !!memDlgState && ($('memDlgText').value !== memDlgState.saved || (!memDlgState.name && !!$('memDlgName').value.trim()));
async function memOpen(name) {
  let st = { name: null, base: null, saved: '' };
  if (name) {
    let j;
    try { j = await memApi('GET', memUrl(name)); } catch (e) { return alert(e.message); }
    st = { name, base: typeof j.mtime === 'string' ? j.mtime : null, saved: typeof j.text === 'string' ? j.text : '' };
  }
  memDlgState = st;
  $('memDlgTitle').textContent = name ? `專案記憶：${name}` : '新增專案記憶';
  $('memDlgName').value = name || ''; $('memDlgName').disabled = !!name;
  $('memDlgText').value = st.saved;
  memDlgMsg(name ? '改完按「儲存」；之後勾選這份記憶的新會議會看到新的內容' : '存好之後會自動勾選，帶進下一場新會議'); memDlgSize();
  $('memDlg').showModal();
  (name ? $('memDlgText') : $('memDlgName')).focus();
}
function memDlgClose() {
  if (memDlgDirty() && !confirm('放棄還沒儲存的修改？')) return;
  memDlgState = null; $('memDlg').close();
}
$('memDlg').addEventListener('cancel', e => { e.preventDefault(); memDlgClose(); });   // Esc：有改過先問
$('memDlgCancel').onclick = memDlgClose;
$('memDlgText').addEventListener('input', memDlgSize);
$('memDlgSave').onclick = async () => {
  const st = memDlgState; if (!st) return;
  const name = st.name || $('memDlgName').value.normalize('NFC').trim(), text = $('memDlgText').value;
  if (!memNameOk(name)) return memDlgMsg(MEM_NAME_HINT, true);
  if (text.length > memMax.project) return memDlgMsg(`專案記憶最多 ${memMax.project} 字（目前 ${text.length} 字）`, true);
  $('memDlgSave').disabled = true;
  try {
    await memApi('PUT', memUrl(name), st.name ? { text, base: st.base } : { text, create: true });
    memDlgState = null; $('memDlg').close();
    if (!st.name && !memRefs.includes(name) && memRefs.length < MEM_REFS_MAX) { memRefs.push(name); memSave(); }
    memLoadList();
  } catch (e) { memDlgMsg(e.message, true); }
  finally { $('memDlgSave').disabled = false; }
};
// 打開的這場會議帶入了哪些記憶（start／continue／memset 事件帶來的）
let meetingMem = null;
function memStatusText(s) {
  const refs = Array.isArray(s?.refs) ? s.refs.filter(r => r && typeof r.name === 'string') : [];
  const parts = [...(s?.host ? [Number(s.hostChars) > 0 ? `主持人記憶（${fmtChars(Number(s.hostChars))} 字）` : '主持人記憶（目前是空的）'] : []),
    ...refs.map(r => r.missing === true ? `${r.name}（找不到，略過）` : `${r.name}（${fmtChars(Number(r.chars) || 0)} 字）`)];
  return parts.join('、');
}
function memCurRender() {
  const s = meetingMem, t = s && typeof s === 'object' ? memStatusText(s) : '';
  $('memCur').textContent = s && typeof s === 'object' ? `這場會議帶入：${t || '沒有記憶'}${s.extract === true ? '；會後整理記憶：開' : ''}（在下方輸入 /memory 看內容）` : '';
}
function memStartDivider(s) {   // 開會／繼續討論時，畫面上標一行這場帶入了哪些記憶
  if (!s || typeof s !== 'object') return;
  const t = memStatusText(s);
  if (t) divider(`🧠 帶入記憶：${t}`, true);
  if (s.truncated === true) divider(`⚠️ 記憶超過上限（約 ${fmtChars(Number(s.max) || memMax.inject)} 字），每份記憶較舊的部分不會帶入`, true);
}
$('memoBtn').onclick = async () => {
  $('memoBtn').disabled = true;
  try { await memApi('POST', '/api/interject', { text: '/memo' }); } catch (e) { alert(e.message); }
  finally { $('memoBtn').disabled = false; }
};
// 「🧠 要記住哪些？」卡片：一張卡片對應一份整理結果（id）；同一個 id 的新事件（存好了、略過）原地換掉，重播時就是最後的狀態
const memItemsOf = x => Object.fromEntries(Object.keys(MEM_GROUPS).map(k => [k, x && typeof x === 'object' && Array.isArray(x[k]) ? x[k].filter(s => typeof s === 'string' && s).slice(0, 10).map(s => s.slice(0, 300)) : []]));
const memEl = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
function memCloseCard(card, label) {
  card.classList.remove('open'); card.classList.add('closed');
  card.querySelectorAll('.ibtns, .mt, .hint, .merr').forEach(n => n.remove());
  card.querySelectorAll('textarea, input').forEach(n => n.disabled = true);
  const h = card.querySelector('.ih'); if (h) h.textContent = `🧠 要記住哪些？ · ${label}`;
}
function memFillTargets(card, want) {   // 存到哪裡：現有的專案記憶，或「新的：」+ 名稱
  const sel = card.querySelector('.mt select'), inp = card.querySelector('.mt input');
  if (!sel || !inp) return;
  sel.textContent = '';
  for (const x of memList) { const o = memEl('option', '', x.name); o.value = x.name; sel.appendChild(o); }
  const o = memEl('option', '', '新的：'); o.value = ''; sel.appendChild(o);
  if (memList.some(x => x.name === want)) { sel.value = want; } else { sel.value = ''; if (typeof want === 'string') inp.value = want; }
  inp.hidden = sel.value !== '';
}
function memRefreshCards() {   // 清單更新後，等決定的卡片重新列出可以存的地方（保留目前的選擇）
  feed.querySelectorAll('.mem-card.open').forEach(card => {
    const sel = card.querySelector('.mt select'), inp = card.querySelector('.mt input');
    if (sel && inp) memFillTargets(card, sel.value || inp.value);
  });
}
function memCard(c) {
  if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !/^[a-z0-9]{1,24}$/.test(c.id)) return;
  const status = ['pending', 'saved', 'skipped'].includes(c.status) ? c.status : 'skipped';
  const old = [...feed.querySelectorAll('.mem-card')].find(n => n.dataset.cid === c.id);
  if (!old) feed.querySelectorAll('.mem-card.open').forEach(n => memCloseCard(n, '已有新的整理結果（見下方）'));
  const items = memItemsOf(c.items), by = typeof c.by === 'string' && c.by ? c.by : '便宜模型';
  const div = memEl('div', 'impl-card mem-card' + (status === 'pending' ? ' open' : ' closed'));
  div.dataset.cid = c.id;
  if (status === 'pending') {
    div.append(memEl('div', 'ih', '🧠 要記住哪些？ · 等你決定'), memEl('div', 'im', `由 ${by} 整理 · 勾選要存的項目，文字可以直接改（每條最多 300 字）`));
    for (const [k, label] of Object.entries(MEM_GROUPS)) {
      if (!items[k].length) continue;
      const g = memEl('div', 'mg'); g.appendChild(memEl('div', 'mg-h', label));
      for (const s of items[k]) {
        const row = memEl('label', 'mi'); row.dataset.g = k;
        const cb = memEl('input'); cb.type = 'checkbox'; cb.checked = true;
        const ta = memEl('textarea'); ta.rows = 2; ta.maxLength = 300; ta.value = s;
        row.append(cb, ta); g.appendChild(row);
      }
      div.appendChild(g);
    }
    const mt = memEl('div', 'mt'), sel = memEl('select'), inp = memEl('input');
    inp.type = 'text'; inp.maxLength = 40; inp.placeholder = '新的專案記憶名稱';
    mt.append(memEl('span', 'lbl', '存到：'), sel, inp);
    sel.addEventListener('change', () => { inp.hidden = sel.value !== ''; if (!inp.hidden) inp.focus(); });
    const merr = memEl('div', 'merr'), btns = memEl('div', 'ibtns'), save = memEl('button', 'save', '💾 存進記憶'), skip = memEl('button', 'discard', '略過');
    btns.append(save, skip);
    div.append(mt, merr, btns, memEl('div', 'hint', '會加在那份專案記憶的最後面（標題是「## 日期 會議主題」）。之後開新會議時在左側「🧠 記憶」勾選它，AI 就會看到。'));
    memFillTargets(div, memName0(c.suggest));
    const busy = on => btns.querySelectorAll('button').forEach(x => x.disabled = on);
    save.onclick = async () => {
      const out = {};
      for (const k of Object.keys(MEM_GROUPS)) out[k] = [...div.querySelectorAll('.mi')].filter(r => r.dataset.g === k && r.querySelector('input').checked)
        .map(r => r.querySelector('textarea').value.replace(/\s+/g, ' ').trim()).filter(Boolean);
      const target = sel.value || inp.value.normalize('NFC').trim();
      if (!Object.values(out).some(a => a.length)) { merr.textContent = '沒有勾選任何項目（不想存的話按「略過」）'; return; }
      if (Object.values(out).some(a => a.some(s => s.length > 300))) { merr.textContent = '每條最多 300 字'; return; }
      if (!memNameOk(target)) { merr.textContent = MEM_NAME_HINT; return; }
      merr.textContent = ''; busy(true);
      try { await memApi('POST', '/api/memory/save-candidates', { meetingId: currentId, candId: c.id, target, items: out }); }   // 成功後伺服器送來的事件會把卡片換成「已存進記憶」
      catch (e) { merr.textContent = e.message; busy(false); }
    };
    skip.onclick = async () => {
      busy(true);
      try { await memApi('POST', '/api/memory/skip-candidates', { meetingId: currentId, candId: c.id }); }
      catch (e) { merr.textContent = e.message; busy(false); }
    };
  } else {
    const saved = status === 'saved' ? memItemsOf(c.saved && typeof c.saved === 'object' ? c.saved : c.items) : items;
    const n = Object.values(saved).reduce((a, x) => a + x.length, 0);
    div.append(memEl('div', 'ih', status === 'saved' ? `🧠 已存進專案記憶「${typeof c.target === 'string' ? c.target : ''}」` : '🧠 這次沒有存進記憶（已略過）'),
      memEl('div', 'im', `${status === 'saved' ? `${n} 項` : `整理出 ${n} 項`} · 由 ${by} 整理`));
    const box = status === 'saved' ? div : memEl('details');
    if (status !== 'saved') { box.appendChild(memEl('summary', '', '整理出來的內容')); div.appendChild(box); }
    for (const [k, label] of Object.entries(MEM_GROUPS)) {
      if (!saved[k].length) continue;
      const g = memEl('div', 'mg'); g.appendChild(memEl('div', 'mg-h', label));
      const ul = memEl('ul'); for (const s of saved[k]) ul.appendChild(memEl('li', '', s));
      g.appendChild(ul); box.appendChild(g);
    }
  }
  if (old) old.replaceWith(div); else { feed.appendChild(div); scrollDown(); }
}
const memName0 = s => typeof s === 'string' && memNameOk(s) ? s : '會議記憶';
memHostLoad(true);
memLoadList();

// 「↺ 恢復預設」：側欄設定全部回到 HTML 寫的預設值，並清掉記住的設定（討論主題、參考資料、深淺模式、白板開關不動；記憶的內容也不動，只有勾選和開關回到預設）
$('resetBtn').onclick = () => {
  if (!confirm('把側欄的設定全部恢復成預設值？\n（討論主題、參考資料、深淺模式和記憶的內容不會變）')) return;
  for (const k of ['settings', 'models', 'chair', 'impl', 'contRounds', 'memory']) try { localStorage.removeItem(k); } catch {}
  order = Object.keys(META); agentOn = new Set(order); pickedModels = {}; chairPick = {}; memRefs = [];
  for (const id of [...SET_IDS, 'chairWho', 'chairMode', 'chairTh', 'contRounds', 'memHostOn', 'memExtract']) ctlSet($(id));
  implRestore({}); $('implRepoMsg').textContent = ''; $('implRepoMsg').className = '';
  renderAgents(); renderChair(); memRenderList();
};

// 主持人插話時，若有人正在思考，把插話顯示在思考泡泡之前
const _addMsg = addMsg;
function onEvent(e) {
  const ev = JSON.parse(e.data);
  if (ev.type === 'message' && !ev.agent && !ev.phase && !ev.setting) {
    const th = feed.querySelector('.thinking');
    if (th && feed.children.length) {
      const div = _addMsg({ agent: null, speaker: ev.speaker, text: ev.text });
      feed.insertBefore(div, th); return;
    }
  }
  handle(ev);
}
// 即時事件連線：斷線時上方顯示橫幅（瀏覽器會自己重連），連回來就收起來，順便重抓紀錄列表和剛才失敗的狀態檢查
let es = null, connLost = false, connTimer = null;
function connectEvents() {
  const src = es = new EventSource('/api/events');
  src.onmessage = onEvent;
  src.onopen = () => {
    clearTimeout(connTimer); connTimer = null;
    if (!connLost) return;
    connLost = false; $('connBanner').hidden = true;
    loadHistory(); memLoadList(); if (!memHost.saving) memHostLoad(false);
    if (!models || statusErr || !$('agentsMsg').hidden) loadStatus();
  };
  src.onerror = () => {
    if (!connLost && !connTimer) connTimer = setTimeout(() => { connTimer = null; connLost = true; $('connBanner').hidden = false; agentsMsg(SERVER_DOWN); }, 1500);   // 一閃而過的斷線不提示
    if (src.readyState === EventSource.CLOSED) { src.close(); setTimeout(connectEvents, 3000); }   // 伺服器回了錯誤：瀏覽器不會自己重連，我們來
  };
}
connectEvents();
loadStatus();
loadHistory();
