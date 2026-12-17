// ---------- 主席模式（設計 A）：規則與資料（純函式） ----------
// 主席在每輪結束（round）或每次發言後（turn）讀紀錄，決定下一步誰講、講什麼、是否已有共識（實際呼叫主席在 meeting.js 的 chairDecide）。
// 主席只輸出 JSON；任何失敗（逾時、格式不對、CLI 錯誤）都照固定順序繼續，會議不會因為主席壞掉而中斷。
// chairMode = 'off' 時完全照以前的流程（固定順序、每人都講、講滿輪數，prompt 也一樣）；舊紀錄沒有這個欄位就是 'off'。
'use strict';
const { AGENTS, loadConfig, modelLists, modelName } = require('./config');
const { hasCaller } = require('./agents');

const CHAIR_MODES = { off: '關閉', round: '每輪決定', turn: '每次發言決定' };
const CHAIR_CHEAP = { claude: 'haiku', gpt: null, gemini: 'gemini-4-neon-low' };   // 各家預設的主席模型（不在清單或 null 就用該家的預設模型）
const CHAIR_DIRECTIVE_MAX = 400, CHAIR_ISSUE_MAX = 200, CHAIR_ISSUES = 5, CHAIR_REASON_MAX = 300, CHAIR_NOTES_MAX = 500;
const chairOn = m => !!m && (m.chairMode === 'round' || m.chairMode === 'turn');
function chairDefaults(cfg = loadConfig()) {
  const { lists, defaults } = modelLists(cfg);
  return Object.fromEntries(Object.keys(AGENTS).map(a => [a, CHAIR_CHEAP[a] && lists[a].some(x => x.id === CHAIR_CHEAP[a]) ? CHAIR_CHEAP[a] : defaults[a]]));
}
// 驗證主席設定（網頁送來的、舊紀錄存的、每次決策前再對一次清單）：agent 一定要是能呼叫的一家；模型只收清單裡的。
// strict（/api/start）：不合法就回傳 null；否則換成預設（Claude + 最便宜的模型）
function cleanChair(c, strict = false, cfg = loadConfig()) {
  const { lists } = modelLists(cfg), defs = chairDefaults(cfg);
  const agent = c && typeof c === 'object' && typeof c.agent === 'string' && Object.hasOwn(AGENTS, c.agent) && hasCaller(c.agent) ? c.agent : null;
  if (!agent) return strict ? null : { agent: 'claude', model: defs.claude };
  if (c.model == null) return { agent, model: defs[agent] };
  if (typeof c.model === 'string' && lists[agent].some(x => x.id === c.model)) return { agent, model: c.model };
  return strict ? null : { agent, model: defs[agent] };
}
const cleanThreshold = v => { const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN; return Number.isFinite(n) && n >= 0.5 && n <= 1 ? n : 0.8; };
const cleanMinRounds = v => { const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN; return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 1; };
const cleanIssues = a => (Array.isArray(a) ? a : []).filter(x => typeof x === 'string' && x.trim()).slice(0, CHAIR_ISSUES).map(x => x.trim().slice(0, CHAIR_ISSUE_MAX));
const cleanChairNotes = a => (Array.isArray(a) ? a : []).filter(x => x && Number.isInteger(x.at) && x.at >= 0 && typeof x.text === 'string')
  .slice(-CHAIR_NOTES_MAX).map(x => ({ at: x.at, text: x.text.slice(0, 4000) }));
const pct = c => `${Math.round(c * 100)}%`;
const chairName = c => `${AGENTS[c.agent].name} ${modelName(c.model)}`;
function chairLine(m) {
  const c = cleanChair(m.chair);
  return `${chairName(c)}（${CHAIR_MODES[m.chairMode] || CHAIR_MODES.off}，共識門檻 ${pct(cleanThreshold(m.consensusThreshold))}${cleanMinRounds(m.minRounds) > 1 ? `，至少 ${cleanMinRounds(m.minRounds)} 輪` : ''}）`;
}
// 給網頁的主席設定（start／continue／chairset 事件）
const chairPublic = m => ({ ...cleanChair(m.chair), mode: chairOn(m) ? m.chairMode : 'off', threshold: cleanThreshold(m.consensusThreshold), minRounds: cleanMinRounds(m.minRounds) });
// 逐字稿（.md）裡的主席決策：記在 m.chairNotes（at = 當時 transcript 的長度），存檔時插在那一則之前
function chairNote(m, text) {
  (m.chairNotes || (m.chairNotes = [])).push({ at: m.transcript.length, text });
  if (m.chairNotes.length > CHAIR_NOTES_MAX) m.chairNotes.splice(0, m.chairNotes.length - CHAIR_NOTES_MAX);
}
function chairMd(m, i) {
  const ns = (m.chairNotes || []).filter(n => n.at === i);
  return ns.map(n => `> ${n.text.replace(/\n/g, '\n> ')}\n\n`).join('');
}
// 主持人訊息裡的 @Claude／@GPT／@Gemini（只算這場的與會者，照出現順序、不重複）
const MENTION_RE = /@(claude|gpt|gemini)(?![A-Za-z0-9_])/gi;
function mentionsIn(m, texts) {
  const out = [];
  for (const t of texts) for (const x of String(t).matchAll(MENTION_RE)) {
    const id = x[1].toLowerCase();
    if (m.participants.includes(id) && !out.includes(id)) out.push(id);
  }
  return out;
}
const withMentions = (order, mentions) => mentions.length ? [...mentions, ...order.filter(a => !mentions.includes(a))] : order;
// 固定輪替：從 last 的下一位開始，last 排最後（沒有 last 就是原本的順序）
const rotation = (m, last) => { const i = m.participants.indexOf(last); return i < 0 ? [...m.participants] : [...m.participants.slice(i + 1), ...m.participants.slice(0, i + 1)]; };
// 每次發言決定（turn）：第一位就是下一位發言者；不排剛講完的人（除非主持人點名他）
function turnOrder(m, order, last, mentions) {
  const ok = a => a !== last || mentions.includes(a);
  const first = order.find(ok) ?? rotation(m, last).find(ok) ?? order[0];
  return [first, ...order.filter(a => a !== first)];
}
// 主席回覆 → 乾淨的決策：next 只留這場的與會者（不重複）；directive 只留與會者、每則 ≤ 400 字；open_issues ≤ 5 條 × 200 字；consensus 夾在 0～1
function cleanDecision(m, j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('主席沒有回傳 JSON 物件');
  const ids = m.participants, norm = v => typeof v === 'string' ? v.trim().toLowerCase() : '';
  const next = [];
  for (const v of Array.isArray(j.next) ? j.next : []) { const id = norm(v); if (ids.includes(id) && !next.includes(id)) next.push(id); }
  const directive = {};
  if (j.directive && typeof j.directive === 'object' && !Array.isArray(j.directive)) {
    for (const [k, v] of Object.entries(j.directive)) {
      const id = norm(k);
      if (ids.includes(id) && typeof v === 'string' && v.trim()) directive[id] = v.trim().slice(0, CHAIR_DIRECTIVE_MAX);
    }
  }
  let c = typeof j.consensus === 'number' ? j.consensus : typeof j.consensus === 'string' && j.consensus.trim() ? parseFloat(j.consensus) : NaN;
  if (typeof j.consensus === 'string' && /%\s*$/.test(j.consensus)) c /= 100;
  else if (c > 1 && c <= 100) c /= 100;   // 寫成百分比（70）也接受
  const consensus = Number.isFinite(c) ? Math.min(Math.max(c, 0), 1) : null;
  return { next, directive, consensus, open_issues: cleanIssues(j.open_issues), stop: j.stop === true || j.stop === 'true',
           reason: typeof j.reason === 'string' ? j.reason.trim().slice(0, CHAIR_REASON_MAX) : '' };
}

module.exports = {
  CHAIR_MODES, CHAIR_ISSUES, chairOn, chairDefaults, cleanChair, cleanThreshold, cleanMinRounds, cleanIssues, cleanChairNotes, pct, chairName, chairLine,
  chairPublic, chairNote, chairMd, mentionsIn, withMentions, rotation, turnOrder, cleanDecision,
};
