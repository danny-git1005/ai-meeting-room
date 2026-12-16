// AI 會議室的啟動器（start.bat 會用它）：執行 server.js，輸出同時顯示在視窗、也寫進 logs\server.log（UTF-8，每行加時間）；
// 伺服器意外結束（結束代碼不是 0）時顯示代碼、等 3 秒自動重啟，連續最多 5 次（正常跑超過 1 分鐘才結束的話重新計算）。
// Ctrl+C 或關掉視窗：照常停止，不會重啟。不會再開瀏覽器分頁（開分頁是 start.bat 在最一開始做的）。
// 用法：node launcher.js [要執行的程式，預設 server.js]
'use strict';
const { spawn } = require('child_process'), fs = require('fs'), path = require('path'), { StringDecoder } = require('string_decoder');
const ROOT = __dirname, SCRIPT = path.resolve(ROOT, process.argv[2] || 'server.js');
const LOG_DIR = path.join(ROOT, 'logs'), LOG = path.join(LOG_DIR, 'server.log'), LOG_MAX = 5 * 1024 * 1024;   // 超過 5MB 換成 server.log.1
const MAX_RESTARTS = 5, WAIT_MS = 3000, STABLE_MS = 60000;
const CTRL_C_EXIT = 3221225786;   // 0xC000013A：被 Ctrl+C／關視窗結束
try { process.title = 'AI 會議室伺服器'; } catch {}

let logFd = null;
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  try { if (fs.statSync(LOG).size > LOG_MAX) fs.renameSync(LOG, LOG + '.1'); } catch {}
  logFd = fs.openSync(LOG, 'a');
} catch (e) { console.error(`（沒辦法寫入 ${LOG}：${e.message}，訊息只會顯示在這個視窗）`); }
const pad = n => String(n).padStart(2, '0');
const stamp = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const logLine = t => { if (logFd !== null) try { fs.writeSync(logFd, `[${stamp()}] ${t}\n`); } catch {} };
const say = t => { console.log(`[啟動器] ${t}`); logLine(`[啟動器] ${t}`); };
// 子程序的輸出：原樣顯示在視窗，完整的一行才寫進記錄檔（中文字被切在兩段之間也不會變亂碼）
function tee(stream, out) {
  const dec = new StringDecoder('utf8'); let rest = '';
  const text = t => {
    if (!t) return;
    out.write(t); rest += t;
    const lines = rest.split(/\r?\n/); rest = lines.pop();
    if (rest.length > 65536) { lines.push(rest); rest = ''; }
    for (const l of lines) logLine(l);
  };
  stream.on('data', d => text(dec.write(d)));
  stream.on('end', () => { text(dec.end()); if (rest) { logLine(rest); rest = ''; } });
}

let child = null, stopping = false, restarts = 0;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => {
  stopping = true;   // 伺服器自己也收到 Ctrl+C，會自己存檔結束；5 秒還沒結束才強制關掉
  if (child) setTimeout(() => { try { child.kill(); } catch {} }, 5000).unref();
  else finish(0);
});
function finish(code) { if (logFd !== null) { try { fs.closeSync(logFd); } catch {} logFd = null; } process.exitCode = code; if (!child) process.exit(code); }
function run() {
  say(restarts ? `重新啟動伺服器（第 ${restarts}/${MAX_RESTARTS} 次）` : `啟動伺服器：${path.relative(ROOT, SCRIPT) || SCRIPT}（輸出也記在 logs\\server.log）`);
  const t0 = Date.now();
  child = spawn(process.execPath, [SCRIPT], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  tee(child.stdout, process.stdout); tee(child.stderr, process.stderr);
  child.on('error', e => say(`沒辦法啟動：${e.message}`));
  child.on('close', (code, signal) => {
    child = null;
    if (stopping || code === 0 || code === CTRL_C_EXIT) { say(`伺服器已停止${code ? `（結束代碼 ${code}）` : ''}`); return finish(0); }
    say(`⚠️ 伺服器意外結束（結束代碼 ${code ?? signal}）`);
    if (Date.now() - t0 >= STABLE_MS) restarts = 0;   // 正常跑了一陣子才掛：重新計算次數
    if (restarts >= MAX_RESTARTS) { say(`已經連續自動重啟 ${MAX_RESTARTS} 次還是結束，不再重啟。請看上面的錯誤訊息（也記在 logs\\server.log）`); return finish(1); }
    restarts++;
    say(`${WAIT_MS / 1000} 秒後自動重啟…（按 Ctrl+C 取消）`);
    setTimeout(() => { if (stopping) return finish(0); run(); }, WAIT_MS);
  });
}
run();
