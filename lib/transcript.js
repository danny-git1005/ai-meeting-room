// ---------- 會議紀錄：逐字稿（.md）、繼續討論用的 JSON、左側歷史列表、重新打開，以及白板的存檔 ----------
// 跟逐字稿同名的 .json：重播畫面用的 events，加上繼續討論需要的狀態（不存 AbortController 等執行期物件）
'use strict';
const fs = require('fs');
const path = require('path');
const { AGENTS, STYLES, TRANSCRIPTS, DRAFT_FILE, displayPath, loadConfig, pickModels, modelsLine, modelName } = require('./config');
const { writeAtomic, usageLine, fmtTime } = require('./util');
const { state, broadcast, sendRaw } = require('./state');
const { cleanWb } = require('./board');
const { CHAIR_MODES, chairOn, chairLine, chairMd, chairNote, cleanChair, cleanThreshold, cleanMinRounds, cleanIssues, cleanChairNotes } = require('./chair');
const { cleanMemRefs, cleanMemCand } = require('./memory');
const { IMPL_PERMS, IMPL_PHASES, implMd, cleanImpl, implPublic } = require('./impl-record');

const USAGE_KEYS = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', compress: '紀錄整理', chair: '主席', memory: '記憶整理' };
function addUsage(m, key, u) {
  const t = m.usage[key] || (m.usage[key] = { input: 0, cached: 0, output: 0, calls: 0 });
  t.input += u.input || 0; t.cached += u.cached || 0; t.output += u.output || 0; t.calls += 1;
  broadcast({ type: 'usage', totals: m.usage });
}

function saveTranscript(m) {
  const totals = Object.entries(m.usage).map(([k, u]) => `| ${USAGE_KEYS[k] || k} | ${u.calls} | ${u.input} | ${u.cached} | ${u.output} |`);
  const md = [`# ${m.topic.split('\n')[0].slice(0, 80)}`, '',
    `- 時間：${m.startedAt}`, `- 與會：${m.participants.map(p => AGENTS[p].name).join('、')}`,
    `- 模式：${m.style}，${chairOn(m) ? '最多 ' : ''}${m.rounds} 輪`, `- 模型：${modelsLine(m)}`, ...(chairOn(m) ? [`- 主席：${chairLine(m)}`] : []), ...(m.web ? ['- 上網搜尋：開'] : []),
    ...(m.impl ? [`- 實作模式：${AGENTS[m.impl.implementer].name} 實作，專案 ${m.impl.repo}，最多修正 ${m.impl.maxFixes} 次`] : []),
    ...(m.impl?.perm ? [`- 權限：${IMPL_PERMS[m.impl.perm]}${m.impl.check ? `；檢查指令：\`${m.impl.check}\`（沒過最多自動重修 ${m.impl.tries} 次）` : ''}`] : []),
    ...(m.impl?.goal ? [`- 目標：${m.impl.goal.replace(/\n/g, ' ')}`] : []),
    ...(m.memHost || m.memoryRefs?.length ? [`- 記憶：${[...(m.memHost ? ['主持人記憶'] : []), ...(m.memoryRefs || []).map(n => `專案記憶「${n}」`)].join('、')}`] : []),
    ...(m.files.length ? [`- 參考資料：${m.files.length} 個檔案，${m.files.reduce((a, x) => a + x.content.length, 0)} 字元`, ...m.files.map(x => `  - ${x.path}`)] : []), '',
    ...m.transcript.map((t, i) => chairMd(m, i) + (t.setting ? `> ${t.text.replace(/\n/g, '\n> ')}\n` : (t.cont && !t.agent ? `---\n\n## ${t.planNote ? '主持人對實作方案的修改意見' : `繼續討論${t.cont > 1 ? `（第 ${t.cont} 次）` : ''}`}\n\n` : '') +
      (t.phase && (t.phase !== m.transcript[i - 1]?.phase || t.pass !== m.transcript[i - 1]?.pass) ? `---\n\n## ${IMPL_PHASES[t.phase] || t.phase}${t.pass ? `（第 ${t.pass} 次）` : ''}\n\n` : '') +
      `## ${t.speaker}${t.round ? `（第 ${t.round} 輪）` : t.cont && t.agent ? (t.cr ? `（繼續討論第 ${t.cr} 輪）` : '（繼續討論）') : ''}\n\n${typeof t.directive === 'string' && t.directive ? `> 🪑 主席請${AGENTS[t.agent]?.name || ''}：${t.directive.replace(/\n/g, ' ')}\n\n` : ''}${t.text}\n` +
      (t.phase && t.phase !== 'review' && t.phase !== 'check' ? `\n> ${t.changed ? `改動：${t.changed}` : '沒有改動'}\n` : '') +
      (t.check ? `\n<details><summary>輸出（最後一段）</summary>\n\n~~~~\n${t.check.out.replace(/~~~~/g, '~ ~ ~ ~') || '（沒有輸出）'}\n~~~~\n\n</details>\n` : '') +
      (t.drew ? `\n> 在白板上畫了 ${t.drew} 張圖\n` : '') + (t.usage ? `\n> ${typeof t.model === 'string' ? `模型：${modelName(t.model)}${t.api === true ? ' · API' : ''}；` : ''}token：${usageLine(t.usage)}\n` : ''))),
    ...(chairMd(m, m.transcript.length) ? [chairMd(m, m.transcript.length)] : []),
    ...(m.impl ? implMd(m.impl) : []),
    ...(m.boardPng ? ['## 白板（會議結束時）', '', `![白板](${encodeURI(path.basename(m.boardPng))})`, ''] : []),
    ...(totals.length ? ['## Token 用量統計', '', '| 項目 | 呼叫次數 | 輸入 | 其中快取 | 輸出 |', '|---|---|---|---|---|', ...totals, ''] : []),
  ].join('\n');
  m.updatedAt = new Date().toISOString();
  // 存檔失敗（檔案被鎖、唯讀、磁碟滿）不能讓會議卡住或整個伺服器掛掉：記下來、提示一次就好
  let err = null;
  try { fs.writeFileSync(m.file, md, 'utf8'); } catch (e) { err = e; }
  try {
    writeAtomic(m.file.replace(/\.md$/, '.json'), JSON.stringify(meetingData(m)));
    if (wbPending === m) { clearTimeout(wbTimer); wbPending = null; }   // 白板已經跟著存進去了
  } catch (e) { err = err || e; }
  if (!err) { m.saveFailed = false; return; }
  console.error('存逐字稿失敗：', err.message);
  // 只即時通知畫面，不寫進 events（不然重新打開紀錄時會看到過期的錯誤）
  if (!m.saveFailed) { m.saveFailed = true; sendRaw({ type: 'note', text: `逐字稿存檔失敗（${err.message}），會議照常進行，下次發言會再試著存` }); }
}

function meetingData(m) {
  return {
    version: 1, id: m.id, topic: m.topic, participants: m.participants, rounds: m.rounds, length: m.length,
    style: m.style, lang: m.lang, summarizer: m.summarizer, models: m.models, files: m.files, board: m.board, web: !!m.web,
    transcript: m.transcript, summary: m.summary, cut: m.cut, usage: m.usage, conts: m.conts || 0,
    chair: m.chair, chairMode: m.chairMode, consensusThreshold: m.consensusThreshold, minRounds: m.minRounds, agenda: m.agenda || [], chairNotes: m.chairNotes || [],
    startedAt: m.startedAt, createdAt: m.createdAt, updatedAt: m.updatedAt, ended: !m.running,
    boardPng: m.boardPng ? path.basename(m.boardPng) : null,
    wb: { items: m.wb.items, seq: m.wb.seq },   // 這場會議的白板內容（快照 PNG 不存）
    ...(m.impl ? { impl: m.impl } : {}),         // 實作模式的狀態（重啟後還能從紀錄採用／放棄）
    memHost: !!m.memHost, memoryRefs: m.memoryRefs || [], memExtract: !!m.memExtract,   // 長期記憶：帶入哪些記憶、會後要不要整理
    ...(m.memCandidates ? { memCandidates: m.memCandidates } : {}),                       // 會後整理出來、等主持人決定要不要存的記憶
    events: m.events.filter(ev => ev.type !== 'board'),
  };
}
// 紀錄 id = 檔名（不含副檔名）；不接受路徑字元與 ..，只能指到 transcripts/ 裡的檔案
function meetingPath(id, ext) {
  id = String(id ?? '');
  if (!id || id.length > 200 || /[\\/:*?"<>|\x00-\x1f]|\.\./.test(id)) return null;
  const p = path.join(TRANSCRIPTS, id + ext);
  return path.dirname(p) === TRANSCRIPTS ? p : null;
}
const mdTopic = (md, id) => (/^# (.+)$/m.exec(md)?.[1] || id.replace(/^\d{8}-\d{4}_/, '')).trim();
const listCache = new Map();   // 檔案 → { mtimeMs, size, info }，沒變就不重讀
function meetingInfo(id, file, isJson) {
  const st = fs.statSync(file);
  const c = listCache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.info;
  const s = fs.readFileSync(file, 'utf8');
  let info;
  if (isJson) {
    const d = JSON.parse(s);
    info = { topic: String(d.topic || id).split('\n')[0], ts: Date.parse(d.updatedAt) || st.mtimeMs,
             count: (Array.isArray(d.transcript) ? d.transcript : []).filter(t => t && t.agent).length, legacy: false,
             impl: typeof d.impl?.status === 'string' ? d.impl.status : null };
  } else info = { topic: mdTopic(s, id), ts: st.mtimeMs, count: (s.match(/^## (Claude|GPT|Gemini)/gm) || []).length, legacy: true };
  listCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
  return info;
}
function listMeetings() {
  const meeting = state.meeting;
  const names = new Set(fs.readdirSync(TRANSCRIPTS));
  const ids = new Set([...names].filter(n => /\.(md|json)$/i.test(n)).map(n => n.replace(/\.(md|json)$/i, '')));
  const out = [];
  for (const id of ids) {
    const jp = meetingPath(id, '.json'), mp = meetingPath(id, '.md');
    if (!jp) continue;
    let info = null;
    if (names.has(id + '.json')) { try { info = meetingInfo(id, jp, true); } catch {} }
    if (!info && names.has(id + '.md')) { try { info = meetingInfo(id, mp, false); } catch {} }   // 沒有 JSON（或壞掉）就當舊紀錄
    if (!info) continue;
    out.push({ id, topic: info.topic, time: fmtTime(new Date(info.ts)), ts: info.ts, count: info.count,
               running: !!(meeting?.running && meeting.id === id), legacy: info.legacy,
               impl: meeting?.id === id && meeting.impl ? meeting.impl.status : info.impl || null });
  }
  return out.sort((a, b) => b.ts - a.ts);
}
// 從檔案載入一場會議；有 JSON 就能繼續討論，只有 .md 的舊紀錄只能檢視
function loadMeeting(id) {
  const jp = meetingPath(id, '.json'), mp = meetingPath(id, '.md');
  if (fs.existsSync(jp)) {
    try { return fromData(id, JSON.parse(fs.readFileSync(jp, 'utf8'))); }
    catch (e) { if (!fs.existsSync(mp)) throw new Error('紀錄檔損壞：' + e.message); }
  }
  if (!fs.existsSync(mp)) return null;
  const text = fs.readFileSync(mp, 'utf8'), topic = mdTopic(text, id);
  return { id, legacy: true, topic, running: false, file: mp, events: [{ type: 'legacy', topic, text }] };
}
function fromData(id, d) {
  const file = path.join(TRANSCRIPTS, id + '.md');
  const png = d.boardPng ? path.join(TRANSCRIPTS, path.basename(String(d.boardPng))) : null;
  const m = {
    id, topic: String(d.topic || ''), participants: (Array.isArray(d.participants) ? d.participants : []).filter(p => AGENTS[p]),
    files: (Array.isArray(d.files) ? d.files : []).filter(x => x && typeof x.path === 'string' && typeof x.content === 'string'),
    board: d.board !== false, web: d.web === true, rounds: parseInt(d.rounds) || 3, style: STYLES[d.style] ? d.style : 'discuss',
    length: parseInt(d.length) || 250, lang: d.lang || '繁體中文', summarizer: AGENTS[d.summarizer] ? d.summarizer : null,
    models: pickModels(loadConfig(), d.models),   // 舊紀錄沒有存模型 → 用目前設定的預設
    transcript: Array.isArray(d.transcript) ? d.transcript : [],
    events: (Array.isArray(d.events) ? d.events : []).filter(ev => ev && ev.type && ev.type !== 'board'),
    running: false, abort: new AbortController(), summary: String(d.summary || ''), cut: parseInt(d.cut) || 1,
    usage: d.usage && typeof d.usage === 'object' ? d.usage : {}, conts: parseInt(d.conts) || 0,
    startedAt: d.startedAt || '', createdAt: d.createdAt || null, updatedAt: d.updatedAt || null, file,
    boardPng: png && fs.existsSync(png) ? png : null, wb: cleanWb(d.wb),
    // 主席模式：舊紀錄沒有這些欄位 → 關閉（行為跟以前完全一樣）；主席模型不在目前清單就換成預設
    chair: cleanChair(d.chair), chairMode: typeof d.chairMode === 'string' && Object.hasOwn(CHAIR_MODES, d.chairMode) ? d.chairMode : 'off',
    consensusThreshold: cleanThreshold(d.consensusThreshold), minRounds: cleanMinRounds(d.minRounds),
    agenda: cleanIssues(d.agenda), chairNotes: cleanChairNotes(d.chairNotes),
    // 長期記憶：舊紀錄沒有這些欄位 → 不帶入任何記憶、會後不自動整理（行為跟以前一樣；/memory on 可以打開主持人記憶，/memo 手動整理）
    memHost: d.memHost === true, memoryRefs: cleanMemRefs(d.memoryRefs), memExtract: d.memExtract === true,
    memCandidates: cleanMemCand(d.memCandidates),
  };
  if (!m.transcript.length || m.participants.length < 2) throw new Error('紀錄內容不完整');
  // 記憶候選卡片：events 裡最後一張跟存下來的狀態不一樣（例如存到一半伺服器被關掉）就補一張，重播時才會是正確的狀態
  if (m.memCandidates) {
    const last = [...m.events].reverse().find(ev => ev.type === 'memcand');
    if (!last || last.cand?.id !== m.memCandidates.id || last.cand?.status !== m.memCandidates.status) m.events.push({ type: 'memcand', cand: m.memCandidates });
  }
  const im = cleanImpl(d.impl, id);
  if (im) {
    m.impl = im;
    // 實作到一半伺服器被關掉：狀態改成「等主持人決定」（有工作區時）或「還沒開始實作」，畫面也補一張卡片
    // 等核准方案時伺服器被關掉（例如修訂方案到一半）：方案卡片再補一張在最後面
    if (d.impl.status !== im.status || (im.status === 'awaiting' && !d.ended)) m.events.push({ type: 'impl', impl: implPublic(im) });
  }
  // 上次沒有正常結束（例如開會中伺服器被關掉）：補一個「已停止」，畫面才不會一直顯示正在思考
  if (!d.ended) m.events.push({ type: 'done', stopped: true, file: displayPath(file), totals: m.usage });
  return m;
}

// 官方 API 失敗改走 CLI（或沒設定模型）時的提示：每場會議每家每種只提示一次（畫面＋逐字稿一行）。prefix：主席／記憶整理等的前綴
function apiNoter(m, prefix = '') {
  return (agent, kind, text) => {
    const seen = m.apiNoted || (m.apiNoted = new Set()), k = `${agent}:${kind}`;
    if (seen.has(k)) return;
    seen.add(k);
    broadcast({ type: 'note', text: prefix + text });
    chairNote(m, `⚠️ ${prefix}${text}`);   // 逐字稿（.md）記一行，下次存檔時寫入
  };
}

function addEntry(m, entry) {
  m.transcript.push(entry);
  broadcast({ type: 'message', ...entry });
  saveTranscript(m);   // 先 broadcast 再存，JSON 裡的 events 才會包含這則
}

// ---------- 白板存檔 ----------
// 變動後等 1 秒再存（連畫很多筆只寫一次）；切換會議、會議結束、關閉伺服器前會先存。
// o = 白板的主人：會議（存進它的 .json），或草稿（o.isDraft，存進 data/draft-board.json）
let wbPending = null, wbTimer = null;
function scheduleWbSave(o) {
  if (!o) return;
  if (wbPending && wbPending !== o) flushWb();
  wbPending = o; clearTimeout(wbTimer); wbTimer = setTimeout(flushWb, 1000);
}
function flushWb() {
  clearTimeout(wbTimer);
  const o = wbPending; wbPending = null;
  if (o) saveWb(o);
}
// 存檔失敗跟逐字稿一樣：不讓伺服器掛掉，記下來、提示一次
function saveWb(o) {
  try {
    if (o.isDraft) writeAtomic(DRAFT_FILE, JSON.stringify({ version: 1, items: o.wb.items, seq: o.wb.seq }));
    else writeAtomic(o.file.replace(/\.md$/, '.json'), JSON.stringify(meetingData(o)));
    o.wbSaveFailed = false;
  } catch (e) {
    console.error('存白板失敗：', e.message);
    if (!o.wbSaveFailed) { o.wbSaveFailed = true; sendRaw({ type: 'note', text: `白板存檔失敗（${e.message}），白板照常能用，下次變動會再試著存` }); }
  }
}

module.exports = { USAGE_KEYS, addUsage, saveTranscript, meetingData, meetingPath, listMeetings, loadMeeting, fromData, addEntry, apiNoter, scheduleWbSave, flushWb, saveWb };
