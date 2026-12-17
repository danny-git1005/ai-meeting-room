// ---------- 白板（執行期狀態） ----------
// items 依時間疊上去：主持人的筆跡（stroke）和 AI 畫的 SVG 圖層（svg）。
// 每場會議有自己的白板（m.wb = { items, seq }，跟著會議存在 .json）；沒打開會議時畫的是草稿（data/draft-board.json），
// 按「開始會議」時草稿會帶進新會議。board 只記「畫面上這塊白板」的版本和快照：
// snapshot 是瀏覽器把整塊白板算成 PNG 後上傳的，送給 AI 看。
'use strict';
const fs = require('fs');
const { DRAFT_FILE } = require('./config');
const { state, sendRaw } = require('./state');
const { emptyWb, cleanWb } = require('./board');
const { scheduleWbSave } = require('./transcript');

const board = { version: 0, snapshot: null, gen: 0 };
const BOOT = Date.now().toString(36);   // 伺服器重啟或換白板時 key 會變，網頁才會丟掉舊快取、重傳快照
const draft = { wb: emptyWb(), isDraft: true };   // 啟動時從 data/draft-board.json 讀回（見 server.js）
// 目前白板的主人：打開的會議；沒有會議時是草稿；只有 .md 的舊紀錄沒有白板（null）
function wbOwner() { const meeting = state.meeting; return meeting ? (meeting.legacy ? null : meeting) : draft; }
// 白板開關：會議的 m.board 跟著會議存；沒有會議（或舊紀錄）時是下一場的預設，
// draftBoard 記主持人最後一次的選擇（null = 伺服器啟動後還沒選過，網頁改用自己 localStorage 記的）
let draftBoard = null;
const setDraftBoard = on => { draftBoard = on; };
function boardOn() { const meeting = state.meeting; return meeting && !meeting.legacy ? !!meeting.board : draftBoard; }
function boardState() { return { type: 'board', key: `${BOOT}-${board.gen}`, version: board.version, items: wbOwner()?.wb.items || [], on: boardOn() }; }
function pushBoard() { sendRaw(boardState()); }
function boardChanged() { board.version++; pushBoard(); scheduleWbSave(wbOwner()); }
// 換到另一塊白板（開始會議、打開紀錄、新會議）：版本往前跳、丟掉舊快照，上一塊白板的圖才不會送給 AI
function boardSwitched() { board.version++; board.gen++; board.snapshot = null; pushBoard(); }

function loadDraft() {
  try { return cleanWb(JSON.parse(fs.readFileSync(DRAFT_FILE, 'utf8'))); }
  catch (e) { if (e.code !== 'ENOENT') console.error('讀取草稿白板失敗：', e.message); return emptyWb(); }
}
async function waitSnapshot(ms, signal) {
  const end = Date.now() + ms;
  while (Date.now() < end && !signal?.aborted) {
    if (board.snapshot?.version === board.version) return board.snapshot;
    await new Promise(r => setTimeout(r, 200));
  }
  return board.snapshot?.version === board.version ? board.snapshot : null;
}

module.exports = { board, draft, wbOwner, setDraftBoard, boardOn, boardState, pushBoard, boardChanged, boardSwitched, loadDraft, waitSnapshot };
