// 執行期狀態：目前打開的會議（一次只開一場）與 SSE 連線，以及送事件給所有網頁
'use strict';

const state = { meeting: null };   // 目前打開（或進行中）的會議；沒有就是 null
const clients = new Set();         // SSE 連線

const sseLine = ev => `data: ${JSON.stringify(ev)}\n\n`;
// 送給所有網頁，並記進這場會議的 events（重新整理頁面、重新打開紀錄時重播）
function broadcast(ev) {
  if (state.meeting) state.meeting.events.push(ev);
  sendRaw(ev);
}
// 只送給目前連著的網頁、不記進 events
function sendRaw(ev) {
  const line = sseLine(ev);
  for (const res of clients) res.write(line);
}
// 讓所有網頁清空畫面、重播目前這場會議（打開紀錄／開新會議時用）
function replayAll() {
  sendRaw({ type: 'reset', id: state.meeting?.id || null });
  if (state.meeting) for (const ev of state.meeting.events) sendRaw(ev);
}

module.exports = { state, clients, sseLine, broadcast, sendRaw, replayAll };
