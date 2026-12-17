// AI 會議室：讓 Claude（claude CLI）、GPT（codex CLI）、Gemini（agy CLI 或 API）在本機網頁上一起開會。
// 這個檔案只負責啟動；程式都在 lib/ 底下：
//   config.js        設定檔、路徑、與會者、模型清單
//   agents/          呼叫各家 AI（claude.js、gpt.js、gemini.js；index.js 是統一入口 callAgent／implementWith）
//   prompts.js       送給 AI 的所有提示詞
//   meeting.js       會議流程（發言、主席安排、總結）；chair.js 主席的規則；compress.js 壓縮舊紀錄
//   impl.js          實作模式（git worktree、實作、審查、檢查、採用／放棄）；impl-record.js 它的資料格式
//   memory.js        長期記憶的檔案與注入；memo.js 會後整理和記憶 API
//   transcript.js    逐字稿（.md）與紀錄（.json）；board.js／whiteboard.js 白板
//   commands.js      斜線指令；routes.js HTTP 路由；http.js 小工具和靜態檔案；state.js 目前的會議與 SSE 連線
'use strict';
const http = require('http');
const { PORT, ensureDirs } = require('./lib/config');

ensureDirs();                       // workspace、transcripts、data、暫存資料夾
require('./lib/agents').init();     // CLI 要讀的系統提示檔、agy 的自訂 agent
require('./lib/impl').init();       // 實作模式的 git 不跑 hooks 用的空資料夾

const { draft, loadDraft } = require('./lib/whiteboard');
const { flushWb } = require('./lib/transcript');
const { handle } = require('./lib/routes');

draft.wb = loadDraft();
// 關閉伺服器（Ctrl+C、關掉視窗）前把還沒存的白板寫進去
process.on('exit', () => flushWb());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => process.exit(0));

http.createServer(handle).listen(PORT, '127.0.0.1', () => {
  console.log(`AI 會議室已啟動： http://localhost:${PORT}`);
});
