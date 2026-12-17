// ---------- 斜線指令（在下方輸入框打 /model、/compact、/goal…）：改這場會議的設定、整理紀錄或手動跑檢查 ----------
// /model、/compact、/chair、/remember、/memory、/memo、/help 所有會議都能用；/goal /check /tries /perm /run 只限實作模式
// 每個指令回傳 { code, body }；body.local = 只回給送出的人看的文字（不存）
'use strict';
const { AGENTS, displayPath, loadConfig, modelLists, pickModels, usedModels, modelLabel, modelChoices, findModel } = require('./config');
const { broadcast, sendRaw } = require('./state');
const { hasCaller } = require('./agents');
const { CHAIR_MODES, chairOn, chairDefaults, cleanChair, cleanThreshold, cleanMinRounds, pct, chairPublic } = require('./chair');
const { MEM_HOST_FILE, MEM_HOST_MAX, MEM_INJECT_MAX, MEM_REMEMBER_MAX, memRead, memWrite, memDate, memLine, memStatus } = require('./memory');
const { IMPL_PERMS, IMPL_GOAL_MAX, IMPL_CHECK_MAX, implPublic, implEnded, implSummary } = require('./impl-record');
const { saveTranscript, addEntry } = require('./transcript');
const { maybeCompress } = require('./compress');
const { memExtract } = require('./memo');
const { runCheckNow } = require('./impl');

const SLASH_RE = /^\/(goal|check|tries|perm|run|help|model|compact|chair|remember|memory|memo)(?=\s|$)/;   // 指令後面要是空白或結尾：/goal-foo、/run.js 不算
const SLASH_IMPL_ONLY = new Set(['goal', 'check', 'tries', 'perm', 'run']);
const COMPACT_FOCUS_MAX = 500;
const SLASH_HELP_COMMON = [
  '/model — 顯示這場會議各席目前用的模型和可選的模型',
  '/model claude|gpt|gemini 模型 — 換某一家的模型（下一次呼叫起生效；/model gpt default 改回預設）',
  '/compact [重點] — 現在就把較早的紀錄濃縮成摘要（會呼叫一次便宜模型），可以附上要特別保留的重點（最多 500 字）',
  '/chair — 顯示主席設定；/chair off|round|turn 關閉主席／每輪決定／每次發言決定；/chair claude|gpt|gemini 模型 換主席（下一輪起生效）',
  `/remember 文字 — 在主持人記憶（memory/host.md）加一條（最多 ${MEM_REMEMBER_MAX} 字），這場會議下一次呼叫 AI 起就看得到`,
  '/memory — 顯示主持人記憶和這場帶入的專案記憶；/memory on|off 這場要不要帶入主持人記憶',
  '/memo — 現在整理這場會議要記住的決議／事實／待辦（會呼叫一次便宜模型），由你勾選後才存進專案記憶',
  '/help — 顯示這份說明',
];
const SLASH_HELP_IMPL = [
  '/goal 目標文字 — 設定或取代目標／完成條件（/goal off 清掉）',
  '/goal — 顯示目前的目標、檢查指令、重修次數和權限',
  '/check 指令 — 設定檢查指令（一行）；/check off 取消',
  '/tries 0～5 — 檢查沒過時最多自動重修幾次',
  '/perm check|auto|full — 改實作者的權限等級（下一次實作起生效）',
  '/run — 現在就在工作區跑一次檢查指令（不叫 AI）',
];
const SLASH_KEYS = '快捷鍵：Enter 送出、Shift+Enter 換行；Esc 停止進行中的會議（指令選單開著時 Esc 只關選單）；指令選單裡 ↑↓ 選、Tab 填入。';
const err = (code, error) => ({ code, body: { error } });
function slashHelp(m) {
  return (m.impl
    ? ['斜線指令（除了 /compact 和 /memo，都不會叫 AI、不花 token）：', ...SLASH_HELP_COMMON, ...SLASH_HELP_IMPL,
       '改設定不會讓 AI 開始改程式；之後直接輸入訊息（修改要求）時，會照新的設定跑。']
    : ['斜線指令（除了 /compact 和 /memo，都不會叫 AI、不花 token）：', ...SLASH_HELP_COMMON,
       '（/goal /check /tries /perm /run 只能在實作模式的會議用）']).concat(SLASH_KEYS).join('\n');
}
// 這場會議用到的各席（與會者 + 總結者；實作者一定是與會者）
function seatsOf(m) {
  return Object.keys(usedModels(m)).map(a => {
    const roles = [...(m.participants.includes(a) ? ['與會'] : []), ...(m.summarizer === a ? ['總結'] : []), ...(m.impl?.implementer === a ? ['實作'] : [])];
    return { a, roles };
  });
}
// 背景跑一件事（/compact、/memo；呼叫前已經把會議標成進行中，可以按停止）；跑完送 done（flag = compact／memo）
function runSide(m, flag, onlyKey, task, failText) {
  (async () => {
    try { await task(); }
    catch (e) { broadcast({ type: 'note', text: `${failText}：${e.message}` }); }
    finally {
      m.running = false; m[onlyKey] = false;
      broadcast({ type: 'done', [flag]: true, stopped: m.abort.signal.aborted, file: displayPath(m.file), totals: m.usage });
      saveTranscript(m);
    }
  })();
}
// /model：不帶參數 → 列出目前各席的模型；/model <agent> <模型> → 換模型（存在 m.models，下一次呼叫起生效）
function modelCommand(m, arg) {
  const { lists, defaults } = modelLists(loadConfig());
  const cur = pickModels(loadConfig(), m.models);
  const choices = a => modelChoices(lists, a);
  if (!arg) {
    return { code: 200, body: { ok: true, local: ['這場會議目前的模型（/model claude|gpt|gemini 模型 可以換）：',
      ...seatsOf(m).map(({ a, roles }) => `${AGENTS[a].name}（${roles.join('、')}）：${modelLabel(lists, a, cur[a])}　可選：${choices(a)}`)].join('\n') } };
  }
  const [who, ...rest] = arg.split(/\s+/);
  const a = Object.keys(AGENTS).find(k => k === who.toLowerCase());
  if (!a) return err(400, `用法：/model claude|gpt|gemini 模型（不認得「${who.slice(0, 20)}」）`);
  if (!Object.hasOwn(usedModels(m), a)) return err(400, `${AGENTS[a].name} 沒有參加這場會議（也不是總結者），不用換模型`);
  const want = rest.join(' ');
  if (!want) return err(400, `用法：/model ${a} 模型。${AGENTS[a].name} 可選：${choices(a)}`);
  const id = /^(default|預設)$/i.test(want) ? defaults[a] : findModel(lists, a, want);
  if (id === null) return err(400, `${AGENTS[a].name} 沒有「${want.slice(0, 80)}」這個模型。可選：${choices(a)}`);
  if (cur[a] === id) return { code: 200, body: { ok: true, local: `${AGENTS[a].name} 已經是 ${modelLabel(lists, a, id)}，設定沒有改變` } };
  m.models = { ...cur, [a]: id };
  addEntry(m, { agent: null, speaker: '主持人', text: `🤖 ${AGENTS[a].name} 的模型改成 ${modelLabel(lists, a, id)}` + (m.running ? '（下一次呼叫起生效）' : ''), round: null, setting: 'model' });
  broadcast({ type: 'models', models: usedModels(m), agent: a, model: id });
  saveTranscript(m);
  return { code: 200, body: { ok: true } };
}
// /chair：不帶參數 → 顯示主席設定；/chair off|round|turn → 關閉／每輪決定／每次發言決定（下一輪起生效）；
// /chair <agent> [模型] → 換主席（下一次主席決策起生效）。跟 /model 一樣只收清單裡的模型
function chairCommand(m, arg) {
  const cfg = loadConfig(), { lists } = modelLists(cfg), defs = chairDefaults(cfg);
  const cur = cleanChair(m.chair, false, cfg);
  const choices = a => modelChoices(lists, a);
  const label = c => `${AGENTS[c.agent].name} ${modelLabel(lists, c.agent, c.model)}`;
  if (!arg) {
    return { code: 200, body: { ok: true, local: [
      `主席：${chairOn(m) ? `${label(cur)}，${CHAIR_MODES[m.chairMode]}` : `關閉（設定的主席是 ${label(cur)}）`}；共識門檻 ${pct(cleanThreshold(m.consensusThreshold))}；至少討論 ${cleanMinRounds(m.minRounds)} 輪才會提前結束`,
      '/chair off|round|turn — 關閉主席／每輪決定／每次發言決定（下一輪起生效）',
      '/chair claude|gpt|gemini [模型] — 換主席（下一次主席決策起生效；不寫模型 = 該家預設的主席模型）',
      ...Object.keys(AGENTS).map(a => `${AGENTS[a].name} 可選：${choices(a)}`)].join('\n') } };
  }
  const parts = arg.split(/\s+/), w = parts[0].toLowerCase();
  if (Object.hasOwn(CHAIR_MODES, w)) {
    if (parts.length > 1) return err(400, '用法：/chair off|round|turn，或 /chair claude|gpt|gemini 模型');
    if ((chairOn(m) ? m.chairMode : 'off') === w) return { code: 200, body: { ok: true, local: `主席已經是「${CHAIR_MODES[w]}」，設定沒有改變` } };
    m.chairMode = w; m.chair = cur;
    addEntry(m, { agent: null, speaker: '主持人', round: null, setting: 'chair',
      text: (w === 'off' ? '🪑 主持人關閉了主席（改回固定順序輪流發言、講滿輪數）' : `🪑 主席改成「${CHAIR_MODES[w]}」（${label(cur)}）`) + (m.running ? '（下一輪起生效）' : '') });
    broadcast({ type: 'chairset', chair: chairPublic(m) });
    saveTranscript(m);
    return { code: 200, body: { ok: true } };
  }
  const a = Object.keys(AGENTS).find(k => k === w);
  if (!a || !hasCaller(a)) return err(400, `用法：/chair off|round|turn，或 /chair claude|gpt|gemini 模型（不認得「${parts[0].slice(0, 20)}」）`);
  const want = parts.slice(1).join(' ');
  const id = !want || /^(default|預設)$/i.test(want) ? defs[a] : findModel(lists, a, want);
  if (id === null) return err(400, `${AGENTS[a].name} 沒有「${want.slice(0, 80)}」這個模型。可選：${choices(a)}`);
  if (cur.agent === a && cur.model === id) return { code: 200, body: { ok: true, local: `主席已經是 ${label(cur)}，設定沒有改變` } };
  m.chair = { agent: a, model: id };
  addEntry(m, { agent: null, speaker: '主持人', round: null, setting: 'chair',
    text: `🪑 主席改由 ${label(m.chair)} 擔任` + (!chairOn(m) ? '（主席目前是關閉的，用 /chair round 或 /chair turn 打開）' : m.running ? '（下一次主席決策起生效）' : '') });
  broadcast({ type: 'chairset', chair: chairPublic(m) });
  saveTranscript(m);
  return { code: 200, body: { ok: true } };
}
// /compact [重點]：沒在進行中 → 現在就壓縮（會議顯示為進行中，可以按停止）；進行中 → 排到下一次呼叫 AI 之前執行（不跟正在跑的呼叫搶）
function compactCommand(m, arg) {
  const focus = arg;
  if (focus.length > COMPACT_FOCUS_MAX) return err(400, `/compact 的重點最多 ${COMPACT_FOCUS_MAX} 字`);
  if (m.running && m.abort.signal.aborted) return err(409, '會議正在結束，請等一下再送');
  if (m.implBusy) return err(409, '正在處理採用／放棄，請等一下再送');
  if (m.running && (m.checkOnly || m.compactOnly || m.memoOnly)) return err(409, m.compactOnly ? '正在壓縮紀錄，等它跑完再送' : m.memoOnly ? '正在整理記憶（/memo），跑完再送，或按停止' : '正在跑檢查指令（/run），跑完再送，或按停止');
  if (m.running) {
    const again = !!m.pendingCompact;
    m.pendingCompact = { focus };
    addEntry(m, { agent: null, speaker: '主持人', text: `🗜️ 主持人要求壓縮較早的紀錄${focus ? `（重點：${focus}）` : ''}（排在下一次呼叫 AI 之前執行）`, round: null, setting: 'compact' });
    return { code: 200, body: { ok: true, local: again ? '已更新排定的壓縮（下一次呼叫 AI 之前執行）' : '會議進行中：已排定在下一次呼叫 AI 之前壓縮' } };
  }
  if (m.transcript.length - m.cut < 1 && !(focus && m.summary)) return { code: 200, body: { ok: true, local: '目前沒有可以壓縮的較早紀錄' } };
  addEntry(m, { agent: null, speaker: '主持人', text: `🗜️ 主持人要求現在壓縮較早的紀錄${focus ? `（重點：${focus}）` : ''}`, round: null, setting: 'compact' });
  m.running = true; m.compactOnly = true; m.abort = new AbortController();
  broadcast({ type: 'compactrun' });
  runSide(m, 'compact', 'compactOnly', () => maybeCompress(m, { force: true, focus }), '壓縮紀錄失敗');
  return { code: 200, body: { ok: true, compact: true } };
}
// /remember 文字：在主持人記憶最後加一條「- 文字（日期）」；檔案每次呼叫 AI 前都會重讀，所以這場下一次呼叫起就看得到（這場有帶入主持人記憶時）
function rememberCommand(m, arg) {
  const t = memLine(arg);
  if (!t) return err(400, '用法：/remember 要記住的事，例如 /remember 我偏好簡短、直接的回答');
  if (t.length > MEM_REMEMBER_MAX) return err(400, `/remember 一次最多 ${MEM_REMEMBER_MAX} 字（目前 ${t.length} 字）`);
  const old = memRead(MEM_HOST_FILE) ?? '';
  const text = (old.trim() ? old.replace(/\s*$/, '\n') : '') + `- ${t}（${memDate(new Date())}）\n`;
  if (text.length > MEM_HOST_MAX) return err(400, `主持人記憶會超過 ${MEM_HOST_MAX} 字上限（目前 ${old.length} 字），請先在左側 🧠 記憶整理一下再加`);
  memWrite(MEM_HOST_FILE, text);
  addEntry(m, { agent: null, speaker: '主持人', round: null, setting: 'remember', text: `🧠 主持人記住了：${t}` +
    (m.memHost ? (m.running ? '（下一次呼叫 AI 起生效）' : '') : '（這場會議沒有帶入主持人記憶：打 /memory on 打開；新會議打開「帶入主持人記憶」就會帶入）') });
  sendRaw({ type: 'memchanged', kind: 'host' });
  return { code: 200, body: { ok: true } };
}
// /memory：顯示主持人記憶和這場帶入的專案記憶（只顯示在自己的畫面）；/memory on|off：這場要不要帶入主持人記憶（下一次呼叫起生效）
function memoryCommand(m, arg) {
  if (arg === 'on' || arg === 'off') {
    const on = arg === 'on';
    if (!!m.memHost === on) return { code: 200, body: { ok: true, local: `這場會議${on ? '已經有' : '本來就沒有'}帶入主持人記憶，設定沒有改變` } };
    m.memHost = on; m.memCutNoted = false;
    addEntry(m, { agent: null, speaker: '主持人', round: null, setting: 'memory',
      text: (on ? '🧠 這場會議開始帶入主持人記憶' : '🧠 這場會議不再帶入主持人記憶') + (m.running ? '（下一次呼叫 AI 起生效）' : '') });
    broadcast({ type: 'memset', memory: memStatus(m) });
    saveTranscript(m);
    return { code: 200, body: { ok: true } };
  }
  if (arg) return err(400, '用法：/memory（顯示記憶）、/memory on|off（這場要不要帶入主持人記憶）');
  const host = (memRead(MEM_HOST_FILE) ?? '').trim(), st = memStatus(m);
  return { code: 200, body: { ok: true, local: [
    `主持人記憶（memory/host.md，${host.length}／${MEM_HOST_MAX} 字）：這場會議${m.memHost ? '有' : '沒有'}帶入（/memory on|off 切換）`,
    host || '（還沒有內容：在左側 🧠 記憶編輯，或用 /remember 加一條）', '',
    `這場會議帶入的專案記憶：${st.refs.length ? st.refs.map(r => r.missing ? `${r.name}（找不到檔案，略過）` : `${r.name}（${r.chars} 字）`).join('、') : '（沒有）'}`,
    ...(st.truncated ? [`⚠️ 記憶超過上限（合計約 ${MEM_INJECT_MAX} 字），較舊的部分不會帶入`] : []),
    `會後自動整理記憶：${m.memExtract ? '開' : '關'}（打 /memo 現在整理一次）`].join('\n') } };
}
// /memo：現在整理這場會議要記住的事（一次便宜模型的呼叫）；會議顯示為進行中，可以按停止
function memoCommand(m, arg) {
  if (arg) return err(400, '用法：/memo（不用加其他文字）');
  if (m.running) return err(409, '會議進行中，等它結束（或按停止）再整理記憶');
  if (m.implBusy) return err(409, '正在處理採用／放棄，請等一下再送');
  if (!m.transcript.some(t => t.agent)) return err(409, '這場會議還沒有任何發言，沒有東西可以整理');
  m.running = true; m.memoOnly = true; m.abort = new AbortController();
  broadcast({ type: 'memorun' });
  runSide(m, 'memo', 'memoOnly', () => memExtract(m, true), '整理記憶失敗');
  return { code: 200, body: { ok: true, memo: true } };
}
async function slashCommand(m, text, b) {
  const cmd = SLASH_RE.exec(text)[1], arg = text.slice(cmd.length + 1).trim();
  if (m.legacy) return err(400, '舊紀錄只能檢視，不能用斜線指令');
  if (cmd === 'help') return { code: 200, body: { ok: true, local: slashHelp(m) } };
  if (cmd === 'model') return modelCommand(m, arg);
  if (cmd === 'compact') return compactCommand(m, arg);
  if (cmd === 'chair') return chairCommand(m, arg);
  if (cmd === 'remember') return rememberCommand(m, arg);
  if (cmd === 'memory') return memoryCommand(m, arg);
  if (cmd === 'memo') return memoCommand(m, arg);
  if (SLASH_IMPL_ONLY.has(cmd) && !m.impl) return err(400, `/${cmd} 只能在實作模式的會議用（一般討論可以用 /model、/compact、/chair、/remember、/memory、/memo、/help）`);
  const im = m.impl;
  if (cmd === 'goal' && !arg) return { code: 200, body: { ok: true, local: implSummary(im) } };
  if (m.implBusy) return err(409, '正在處理採用／放棄，請等一下再送');
  if (implEnded(im)) return err(409, '這場的實作已經結束（已採用／已放棄）');
  if (cmd === 'run') return runCheckNow(m);
  // 改設定：先驗證，再（舊會議第一次改時）補上預設值
  let set, line;
  if (cmd === 'goal') {
    const v = arg === 'off' ? '' : arg;
    if (v.length > IMPL_GOAL_MAX) return err(400, `目標／完成條件最多 ${IMPL_GOAL_MAX} 字`);
    set = { goal: v }; line = v ? `🎯 主持人把目標改成：${v}` : '🎯 主持人清掉了目標';
  } else if (cmd === 'check') {
    if (!arg) return err(400, '用法：/check 指令（例如 /check npm test），或 /check off 取消');
    const v = arg === 'off' ? '' : arg;
    if (/[\r\n\0]/.test(v)) return err(400, '檢查指令只能寫一行');
    if (v.length > IMPL_CHECK_MAX) return err(400, `檢查指令最多 ${IMPL_CHECK_MAX} 字`);
    set = { check: v }; line = v ? `🧪 檢查指令改成：\`${v}\`` : '🧪 主持人取消了檢查指令';
  } else if (cmd === 'tries') {
    if (!/^[0-5]$/.test(arg)) return err(400, '用法：/tries 0～5（檢查沒過時最多自動重修幾次）');
    set = { tries: Number(arg) }; line = `🔁 檢查沒過的自動重修次數改成 ${arg} 次`;
  } else {
    if (!Object.hasOwn(IMPL_PERMS, arg)) return err(400, '用法：/perm check|auto|full');
    if (arg === 'full' && b.confirm !== true) return err(400, '改成「完全自由」要先在頁面上確認');
    set = { perm: arg }; line = `🛡️ 權限改成 ${IMPL_PERMS[arg]}`;
  }
  const LEGACY = { perm: 'check', goal: '', check: '', tries: 3, lastCheck: null };   // 舊會議（沒有權限等級）目前的行為
  const key = Object.keys(set)[0];
  if ((im.perm ? im[key] : LEGACY[key]) === set[key]) return { code: 200, body: { ok: true, local: '設定沒有改變' } };
  if (!im.perm) Object.assign(im, LEGACY);   // 舊會議第一次改設定：補上預設值
  Object.assign(im, set);
  addEntry(m, { agent: null, speaker: '主持人', text: line + (m.running ? '（下一步起生效）' : ''), round: null, setting: cmd });
  broadcast({ type: 'implset', impl: implPublic(im) });
  saveTranscript(m);
  return { code: 200, body: { ok: true } };
}

module.exports = { SLASH_RE, slashCommand };
