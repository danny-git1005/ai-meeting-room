// ---------- HTTP 路由：網頁、SSE 事件、開會／插話／紀錄、白板、記憶、實作模式 ----------
// 所有會改變狀態的請求都只接受會議室頁面自己送來的（sameOrigin），記憶 API 連 GET 也要 Origin 和 Host 都是本機的這個埠
'use strict';
const fs = require('fs');
const path = require('path');
const { AGENTS, STYLES, TRANSCRIPTS, ATTACH_MAX_CHARS, ATTACH_MAX_FILES, loadConfig, modelLists, pickModels, usedModels } = require('./config');
const { unquotePath } = require('./util');
const { state, clients, sseLine, broadcast, replayAll } = require('./state');
const { checkStatus } = require('./agents');
const { emptyWb, cleanStroke, BOARD_MAX_ITEMS } = require('./board');
const { board, draft, wbOwner, setDraftBoard, boardState, pushBoard, boardChanged, boardSwitched } = require('./whiteboard');
const { CHAIR_MODES, chairOn, chairDefaults, cleanChair, cleanThreshold, cleanMinRounds, chairPublic } = require('./chair');
const { MEM_REFS_MAX, MEM_NAME_ERR, memName, cleanMemRefs, memExists, memStatus } = require('./memory');
const { IMPLEMENTERS, IMPL_PERMS, IMPL_GOAL_MAX, IMPL_CHECK_MAX, IMPL_DIFF_SHOW, clampTries, implPublic, implEnded } = require('./impl-record');
const { listMeetings, loadMeeting, meetingPath, addEntry, flushWb, saveWb } = require('./transcript');
const { checkRepo, verifyImpl, implDiff, implAdopt, implDiscard, pickFolder, repoInfo, initRepo } = require('./impl');
const { runMeeting } = require('./meeting');
const { memoryApi } = require('./memo');
const { SLASH_RE, slashCommand } = require('./commands');
const { sameOrigin, sameHost, readBody, json, serveStatic } = require('./http');

// POST /api/start：檢查設定、建立新會議、開始跑
async function startMeeting(req, res) {
  if (state.meeting?.running) return json(res, 409, { error: '已有會議進行中，請先停止' });
  if (state.meeting?.implBusy) return json(res, 409, { error: '正在處理採用／放棄，請稍等' });
  const b = await readBody(req);
  const topic = String(b.topic || '').trim();
  const participants = (b.participants || []).filter(p => AGENTS[p]);
  if (!topic) return json(res, 400, { error: '請輸入主題' });
  // 主席模式：chairMode 沒送 = 每輪決定（round）；chair 沒送 = Claude + 最便宜的模型；共識門檻 0.5～1（預設 0.8）；最少輪數 1～10（預設 1）
  const chairMode = b.chairMode == null || b.chairMode === '' ? 'round' : b.chairMode;
  if (typeof chairMode !== 'string' || !Object.hasOwn(CHAIR_MODES, chairMode)) return json(res, 400, { error: '主席節奏只能是 off、round 或 turn' });
  const chair = b.chair == null ? cleanChair(null) : cleanChair(b.chair, true);
  if (!chair) return json(res, 400, { error: '主席只能選 Claude、GPT 或 Gemini，模型要是清單裡的' });
  const numOk = v => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v));
  if (b.consensusThreshold != null && b.consensusThreshold !== '' && !(numOk(b.consensusThreshold) && Number(b.consensusThreshold) >= 0.5 && Number(b.consensusThreshold) <= 1))
    return json(res, 400, { error: '共識門檻要在 0.5～1 之間' });
  if (b.minRounds != null && b.minRounds !== '' && !(numOk(b.minRounds) && Number.isInteger(Number(b.minRounds)) && Number(b.minRounds) >= 1 && Number(b.minRounds) <= 10))
    return json(res, 400, { error: '最少輪數要是 1～10 的整數' });
  // 實作模式：檢查專案資料夾；實作者沒勾選為與會者就自動加入（排在最後），它要先參與討論才知道要做什麼
  let impl = null, implAdded = false;
  if (b.impl && typeof b.impl === 'object') {
    if (!IMPLEMENTERS.includes(b.impl.implementer)) return json(res, 400, { error: '實作者只能選 Claude 或 GPT' });
    let repo;
    try { repo = await checkRepo(b.impl.repo); } catch (e) { return json(res, 400, { error: e.message }); }
    if (state.meeting?.running) return json(res, 409, { error: '已有會議進行中，請先停止' });
    if (!participants.includes(b.impl.implementer)) { participants.push(b.impl.implementer); implAdded = true; }
    // 權限等級（預設 auto）、目標（≤ 4000 字）、檢查指令（一行、≤ 500 字）、檢查沒過最多自動重修幾次（0～5，預設 3）
    const perm = b.impl.perm == null || b.impl.perm === '' ? 'auto' : String(b.impl.perm);
    if (!Object.hasOwn(IMPL_PERMS, perm)) return json(res, 400, { error: '權限等級只能是 check、auto 或 full' });
    const goal = String(b.impl.goal ?? '').trim(), check = String(b.impl.check ?? '').trim();
    if (goal.length > IMPL_GOAL_MAX) return json(res, 400, { error: `目標／完成條件最多 ${IMPL_GOAL_MAX} 字` });
    if (/[\r\n\0]/.test(check)) return json(res, 400, { error: '檢查指令只能寫一行' });
    if (check.length > IMPL_CHECK_MAX) return json(res, 400, { error: `檢查指令最多 ${IMPL_CHECK_MAX} 字` });
    // 實作前核准方案：只接受 true／false（沒送 = 關）
    if (b.impl.approvePlan != null && typeof b.impl.approvePlan !== 'boolean') return json(res, 400, { error: '「實作前先讓我核准方案」只能是開或關' });
    const n = parseInt(b.impl.maxFixes);
    impl = { repo, implementer: b.impl.implementer, maxFixes: Number.isFinite(n) ? Math.min(Math.max(n, 0), 3) : 1, status: 'planned',
             base: '', baseBranch: '', branch: '', worktree: '', stat: null, commits: [], merged: null,
             perm, goal, check, tries: clampTries(b.impl.tries), lastCheck: null, approvePlan: b.impl.approvePlan === true, proposed: null };
  }
  if (participants.length < 2) return json(res, 400, { error: '至少要選兩位與會者' });
  // 長期記憶：memory 沒送 = 帶入主持人記憶、會後整理（預設開）、不帶專案記憶；refs 名稱不合規則就拒絕，檔案已經不在的就略過
  let memHost = true, memExtract = true, memoryRefs = [];
  if (b.memory != null) {
    const mem = b.memory;
    if (typeof mem !== 'object' || Array.isArray(mem)) return json(res, 400, { error: '記憶設定的格式不正確' });
    if ((mem.host != null && typeof mem.host !== 'boolean') || (mem.extract != null && typeof mem.extract !== 'boolean')) return json(res, 400, { error: '「帶入主持人記憶」和「會後整理記憶」只能是開或關' });
    if (mem.refs != null && (!Array.isArray(mem.refs) || mem.refs.length > MEM_REFS_MAX)) return json(res, 400, { error: `專案記憶最多帶入 ${MEM_REFS_MAX} 份` });
    if ((mem.refs || []).some(n => !memName(n))) return json(res, 400, { error: MEM_NAME_ERR });
    memHost = mem.host !== false; memExtract = mem.extract !== false;
    memoryRefs = cleanMemRefs(mem.refs).filter(memExists);
  }
  const models = pickModels(loadConfig(), b.models);   // 不在清單裡的模型一律換成預設，不會直接接到 CLI 參數
  const files = (Array.isArray(b.files) ? b.files : [])
    .filter(x => x && typeof x.path === 'string' && typeof x.content === 'string' && x.content.trim())
    .map(x => ({ path: x.path.replace(/\\/g, '/').slice(0, 300), content: x.content }));
  const totalChars = files.reduce((a, x) => a + x.content.length, 0);
  if (files.length > ATTACH_MAX_FILES) return json(res, 400, { error: `參考資料最多 ${ATTACH_MAX_FILES} 個檔案` });
  if (totalChars > ATTACH_MAX_CHARS) return json(res, 400, { error: `參考資料總共 ${totalChars} 字元，超過上限 ${ATTACH_MAX_CHARS}，請少勾幾個檔案` });
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
  const slug = topic.split('\n')[0].replace(/[\\/:*?"<>|\s]+/g, '_').replace(/\.{2,}/g, '…').slice(0, 30);
  let id = `${stamp}_${slug}`;
  for (let n = 2; fs.existsSync(path.join(TRANSCRIPTS, id + '.md')); n++) id = `${stamp}_${slug}_${n}`;   // 同一分鐘同主題不要互相覆蓋
  flushWb();
  // 畫面上是草稿白板（沒打開會議）：新會議接手草稿，草稿清空；從過去的紀錄按開始則用空白白板，草稿不動
  let wb = emptyWb();
  // 白板關著（board: false）時 AI 不會看白板，草稿留著不帶入
  if (!state.meeting && b.board !== false) { wb = draft.wb; draft.wb = emptyWb(); saveWb(draft); }
  const meeting = state.meeting = {
    wb,
    id, createdAt: startedAt.toISOString(), conts: 0,
    topic, participants, files, board: b.board !== false, web: b.web === true,
    rounds: Math.min(Math.max(parseInt(b.rounds) || 3, 1), 10),
    style: STYLES[b.style] ? b.style : 'discuss',
    length: Math.min(Math.max(parseInt(b.length) || 250, 50), 1500),
    lang: b.lang || '繁體中文',
    summarizer: AGENTS[b.summarizer] ? b.summarizer : null, models,
    transcript: [], events: [], running: true, abort: new AbortController(),
    summary: '', cut: 1, usage: {},   // cut：transcript[1..cut) 已併入 summary
    chair, chairMode, consensusThreshold: cleanThreshold(b.consensusThreshold), minRounds: cleanMinRounds(b.minRounds), agenda: [], chairNotes: [],
    memHost, memoryRefs, memExtract, memCandidates: null,
    startedAt: startedAt.toLocaleString('zh-TW'),
    file: path.join(TRANSCRIPTS, `${id}.md`),
    ...(impl ? { impl } : {}),
  };
  boardSwitched();
  broadcast({ type: 'start', id, topic, participants, rounds: meeting.rounds, style: meeting.style, summarizer: meeting.summarizer,
    files: files.map(x => ({ path: x.path, chars: x.content.length })), board: meeting.board, web: meeting.web, models: usedModels(meeting), chair: chairPublic(meeting),
    ...(impl ? { impl: implPublic(impl) } : {}), memory: memStatus(meeting) });
  if (implAdded) broadcast({ type: 'note', text: `實作者 ${AGENTS[impl.implementer].name} 沒有勾選為與會者，已自動加入討論（排在最後）` });
  addEntry(meeting, { agent: null, speaker: '主持人', text: topic, round: null });
  runMeeting(meeting).catch(e => console.error('會議執行錯誤：', e));
  return json(res, 200, { ok: true });
}

// POST /api/interject：進行中 = 插話；結束後 = 接續討論（或實作模式的修改要求／方案修改意見）；斜線指令交給 commands.js
async function interject(req, res) {
  const b = await readBody(req);
  const text = String(b.text || '').trim();
  const meeting = state.meeting;
  if (!meeting) return json(res, 409, { error: '目前沒有會議，請先開始一場會議，或從左側紀錄打開一場' });
  if (SLASH_RE.test(text)) { const r = await slashCommand(meeting, text, b); return json(res, r.code, r.body); }   // 斜線指令：不當成插話
  if (meeting.legacy) return json(res, 409, { error: '舊紀錄只能檢視，不能繼續' });
  if (!text) return json(res, 400, { error: '內容是空的' });
  if (meeting.running && meeting.abort.signal.aborted) return json(res, 409, { error: '會議正在結束，請等一下再送' });
  if (meeting.implBusy) return json(res, 409, { error: '正在處理採用／放棄，請等一下再送' });
  if (meeting.running && meeting.checkOnly) return json(res, 409, { error: '正在跑檢查指令（/run），跑完再送，或按停止' });
  if (meeting.running && meeting.compactOnly) return json(res, 409, { error: '正在壓縮紀錄（/compact），跑完再送，或按停止' });
  if (meeting.running && meeting.memoOnly) return json(res, 409, { error: '正在整理記憶（/memo），跑完再送，或按停止' });
  if (meeting.running) {
    addEntry(meeting, { agent: null, speaker: '主持人', text, round: null });
    if (chairOn(meeting)) meeting.chairReplan = true;   // 主席在下一個段落（這一輪講完／這位講完）重新安排，@點名的人排前面
    return json(res, 200, { ok: true });
  }
  // 會議已結束：主持人追加訊息，所有人照原本順序再講 n 輪（1～5，預設 1）
  const n = Math.min(Math.max(parseInt(b.rounds) || 1, 1), 5);
  const m = meeting;
  const revise = m.impl?.status === 'pending';   // 實作模式、改動等主持人決定時：訊息當成修改要求，由實作者修改後再審查
  // 等核准方案、主持人按了「修改方案」：訊息當成對方案的修改意見，由總結者修訂方案後再等核准（沒按的話照常繼續討論，討論完重新總結方案）
  const planNote = m.impl?.status === 'awaiting' && b.planRevise === true;
  m.running = true; m.abort = new AbortController(); m.conts = (m.conts || 0) + 1;
  m.models = pickModels(loadConfig(), m.models);   // 用這場會議存的模型（側欄選單只影響新會議；/model 可以中途換）
  m.memCutNoted = false;
  broadcast({ type: 'continue', n: m.conts, rounds: n, models: usedModels(m), chair: chairPublic(m), ...(revise ? { impl: 'revise' } : planNote ? { impl: 'plan' } : {}),
    ...(m.memHost || m.memoryRefs?.length ? { memory: memStatus(m) } : {}) });
  addEntry(m, { agent: null, speaker: '主持人', text, round: null, cont: m.conts, ...(planNote ? { planNote: true } : {}) });
  runMeeting(m, m.conts, n, revise ? text : null, { planNote }).catch(e => console.error('會議執行錯誤：', e));
  return json(res, 200, { ok: true, continued: true });
}

// POST /api/board：add（主持人一筆）、undo（收回主持人最後一筆）、remove（刪一個圖層）、clear（清空）
// 作用在目前這塊白板：打開（或進行中）的會議的白板，沒有會議時是草稿
async function boardOp(req, res) {
  const b = await readBody(req);
  const o = wbOwner();
  if (!o) return json(res, 409, { error: '舊紀錄只能檢視，不能在白板上畫' });
  const wb = o.wb;
  if (b.op === 'add') {
    if (wb.items.length >= BOARD_MAX_ITEMS) return json(res, 400, { error: '白板上的東西太多了，請先清掉一些' });
    const it = cleanStroke(b.item, wb);
    if (!it) return json(res, 400, { error: '筆跡格式不正確' });
    wb.items.push(it);
  } else if (b.op === 'undo') {
    const i = wb.items.map(it => it.author).lastIndexOf('host');
    if (i < 0) return json(res, 200, { ok: true });
    wb.items.splice(i, 1);
  } else if (b.op === 'remove') {
    const n = wb.items.length;
    wb.items = wb.items.filter(it => it.id !== b.id);
    if (wb.items.length === n) return json(res, 200, { ok: true });
  } else if (b.op === 'clear') {
    wb.items = [];
  } else return json(res, 400, { error: '未知的白板操作' });
  boardChanged();
  return json(res, 200, { ok: true, version: board.version });
}

// POST /api/impl/approve：方案定案（存進 im.plan），接著開分支開始實作。只能對目前打開、沒在進行中、正在等核准的會議
async function approvePlan(req, res) {
  const b = await readBody(req);
  const m = state.meeting;
  if (!m || m.legacy || !m.impl || m.id !== String(b.id || '')) return json(res, 409, { error: '請先打開這場會議' });
  if (m.running) return json(res, 409, { error: '會議還在進行中，請等它結束（或按停止）再核准' });
  if (m.implBusy) return json(res, 409, { error: '正在處理，請稍等' });
  const im = m.impl;
  if (im.status !== 'awaiting') return json(res, 409, { error: implEnded(im) ? '這場的實作已經結束（已採用／已放棄）' : '目前沒有等待核准的方案' });
  im.plan = im.proposed ? { ...im.proposed, approved: true } : null;   // 沒有方案（沒有總結）：照整段討論實作
  im.proposed = null;
  m.running = true; m.abort = new AbortController();
  m.models = pickModels(loadConfig(), m.models);
  broadcast({ type: 'approved', by: im.plan?.by || '' });
  addEntry(m, { agent: null, speaker: '主持人', text: `✅ 主持人核准了實作方案${im.plan ? `（${im.plan.by}）` : '（沒有總結，照整段討論實作）'}，${AGENTS[im.implementer].name} 開始實作`, round: null, setting: 'approve' });
  runMeeting(m, 0, 1, null, { approved: true }).catch(e => console.error('會議執行錯誤：', e));
  return json(res, 200, { ok: true });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const M = req.method, p = url.pathname;
  try {
    // 所有會改變狀態的請求都只接受會議室頁面自己送來的（擋掉其他網站偷偷對 localhost 開會、跑指令）
    if (M !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: '只接受從會議室頁面送來的請求' });
    if (M === 'GET' && p === '/api/status') return json(res, 200, await checkStatus());
    if (M === 'GET' && p === '/api/models') { const cfg = loadConfig(); return json(res, 200, { ...modelLists(cfg), chairDefaults: chairDefaults(cfg) }); }

    if (M === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      res.write(sseLine({ type: 'reset', id: state.meeting?.id || null }));   // 斷線重連時先清空，避免內容重複
      if (state.meeting) for (const ev of state.meeting.events) res.write(sseLine(ev));  // 重新整理頁面可以補回內容
      res.write(sseLine(boardState()));
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }

    if (M === 'POST' && p === '/api/start') return await startMeeting(req, res);
    if (M === 'POST' && p === '/api/interject') return await interject(req, res);

    // 長期記憶：連 GET 也只接受會議室頁面自己（Origin 與 Host 都要是本機的這個埠），別的網站讀不到記憶內容
    if (p === '/api/memory' || p.startsWith('/api/memory/')) {
      if (!sameOrigin(req) || !sameHost(req)) return json(res, 403, { error: '只接受從會議室頁面送來的請求' });
      const r = await memoryApi(req, url);
      return json(res, r.code, r.body);
    }

    if (M === 'GET' && p === '/api/meetings') return json(res, 200, listMeetings());

    // 打開一場過去的會議（不會開始跑，只是載入畫面；有 JSON 的可以繼續討論）
    if (M === 'POST' && p === '/api/meetings/open') {
      const b = await readBody(req);
      if (state.meeting?.running) return json(res, 409, { error: '目前有會議進行中，請先停止再打開其他紀錄' });
      if (state.meeting?.implBusy) return json(res, 409, { error: '正在處理採用／放棄，請稍等' });
      if (!meetingPath(b.id, '.md')) return json(res, 400, { error: '紀錄名稱不正確' });
      flushWb();   // 先存好目前白板，打開的若是同一場也會讀到最新內容
      const m = loadMeeting(String(b.id));
      if (!m) return json(res, 404, { error: '找不到這場紀錄' });
      // 等決定的實作：打開時先檢查紀錄裡的 repo／分支／工作區，不對就提示（之後按採用／放棄也會再檢查、拒絕）
      if (m.impl?.status === 'pending') {
        try { await verifyImpl(m); } catch (e) { m.events.push({ type: 'note', text: `這場的實作紀錄檢查沒通過：${e.message}` }); }
      }
      state.meeting = m;
      replayAll();
      boardSwitched();   // 換成這場會議自己的白板（舊紀錄是空白、不能畫）
      return json(res, 200, { ok: true, legacy: !!m.legacy });
    }

    // 回到空白的開始畫面
    if (M === 'POST' && p === '/api/meetings/new') {
      if (state.meeting?.running) return json(res, 409, { error: '目前有會議進行中，請先停止' });
      if (state.meeting?.implBusy) return json(res, 409, { error: '正在處理採用／放棄，請稍等' });
      flushWb();
      state.meeting = null;
      replayAll();
      boardSwitched();   // 回到草稿白板
      return json(res, 200, { ok: true });
    }

    if (M === 'GET' && p === '/api/board') return json(res, 200, boardState());
    if (M === 'POST' && p === '/api/board') return await boardOp(req, res);

    // 白板開關：隨時都能切。有打開的會議（進行中／已結束）就改這場的設定並存檔，下一位發言起生效；
    // 同時記成下一場的預設。所有網頁從 board 事件的 on 同步
    if (M === 'POST' && p === '/api/board/enable') {
      const b = await readBody(req);
      const on = b.on === true;
      if (state.meeting?.legacy) return json(res, 409, { error: '舊紀錄只能檢視，不能切換白板' });
      setDraftBoard(on);
      const m = state.meeting;
      if (m && !!m.board !== on) {
        m.board = on;
        if (m.running) broadcast({ type: 'note', text: on ? '主持人打開了白板（下一位發言起生效）' : '主持人關閉了白板（下一位發言起不看白板、不畫圖）' });
        saveWb(m);   // 跟白板一樣直接寫 .json（不動 updatedAt，左側列表順序不變）
      }
      pushBoard();
      return json(res, 200, { ok: true, on });
    }

    // 瀏覽器把白板算成 PNG 後上傳；只收「目前版本」的圖
    if (M === 'POST' && p === '/api/board/snapshot') {
      const b = await readBody(req);
      const m64 = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.png || ''));
      if (!m64) return json(res, 400, { error: '圖片格式不正確' });
      const png = Buffer.from(m64[1], 'base64');
      if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) return json(res, 400, { error: '不是 PNG' });
      if (Number(b.version) !== board.version) return json(res, 200, { ok: false, stale: true });
      board.snapshot = { version: board.version, png };
      return json(res, 200, { ok: true });
    }

    // 實作模式：採用（合併）／放棄，只能對目前打開、沒在進行中的會議；重複按不會出錯
    if (M === 'POST' && (p === '/api/impl/adopt' || p === '/api/impl/discard')) {
      const b = await readBody(req);
      const m = state.meeting;
      if (!m || m.legacy || !m.impl || m.id !== String(b.id || '')) return json(res, 409, { error: '請先打開這場會議' });
      if (m.running) return json(res, 409, { error: '會議還在進行中，請等它結束（或按停止）再決定' });
      if (m.implBusy) return json(res, 409, { error: '正在處理，請稍等' });
      m.implBusy = true;
      try {
        const r = await (p.endsWith('adopt') ? implAdopt(m) : implDiscard(m));
        return json(res, r.code || 200, r);
      } catch (e) { return json(res, 409, { error: e.message }); }   // 檢查沒通過或 git 失敗：什麼都沒刪
      finally { m.implBusy = false; }
    }
    if (M === 'POST' && p === '/api/impl/approve') return await approvePlan(req, res);
    if (M === 'POST' && (p === '/api/pick-folder' || p === '/api/impl/init-repo')) {
      const b = await readBody(req);
      try {
        if (p === '/api/impl/init-repo') return json(res, 200, { path: unquotePath(b.path), ...(await initRepo(b.path)) });
        const f = await pickFolder(b.init);
        if (!f) return json(res, 200, { cancelled: true });
        return json(res, 200, { path: f, ...(await repoInfo(f)) });
      } catch (e) { return json(res, e.code === 409 || e.code === 501 ? e.code : 400, { error: e.message }); }
    }
    // 完整 diff（網頁卡片展開時才抓；分支刪掉後也能從 commit 算出來）
    if (M === 'GET' && p === '/api/impl/diff') {
      const m = state.meeting;
      if (!m?.impl || m.id !== url.searchParams.get('id')) return json(res, 409, { error: '請先打開這場會議' });
      try { return json(res, 200, await implDiff(m.impl, IMPL_DIFF_SHOW)); }
      catch (e) { return json(res, 200, { error: `取不到 diff（repo 可能搬走了，或 commit 已被清掉）：${e.message}` }); }
    }

    if (M === 'POST' && p === '/api/stop') {
      if (state.meeting?.running) state.meeting.abort.abort();
      return json(res, 200, { ok: true });
    }

    // 網頁本身（/ = index.html、app.css、app.js）
    if (M === 'GET' && serveStatic(req, res)) return;

    res.writeHead(404); res.end('Not found');
  } catch (e) {
    console.error(e);
    json(res, 500, { error: e.message });
  }
}

module.exports = { handle };
