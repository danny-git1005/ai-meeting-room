// 在隨機埠啟動一個測試用的伺服器（絕不用 3456），設定、紀錄、記憶、工作區全部在暫存資料夾裡。
//   - 重構後：直接跑專案的 server.js，用 AI_MEETING_DATA_DIR 指到暫存資料夾
//   - 原始程式（沒有 lib/，或設了 AIMR_ORIGINAL）：把 server.js 和 public/ 複製到暫存資料夾再跑（__dirname 就是暫存資料夾）
'use strict';
const fs = require('fs'), path = require('path'), net = require('net'), http = require('http');
const { spawn } = require('child_process');
const { REPO, stubEnv } = require('./env');
const { moduleMode, originalFile } = require('./subject');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => port === 3456 ? resolve(freePort()) : resolve(port)); });
  });
}

async function startServer(base) {
  const port = await freePort();
  let script;
  if (moduleMode()) script = path.join(REPO, 'server.js');
  else {
    script = path.join(base.app, 'server.js');
    fs.copyFileSync(originalFile() || path.join(REPO, 'server.js'), script);
    fs.mkdirSync(path.join(base.app, 'public'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'public', 'index.html'), path.join(base.app, 'public', 'index.html'));
  }
  const env = stubEnv(base, { PORT: String(port), AI_MEETING_DATA_DIR: base.app });
  const proc = spawn(process.execPath, [script], { cwd: base.B, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  proc.stdout.on('data', d => output += d);
  proc.stderr.on('data', d => output += d);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('伺服器沒有啟動：\n' + output)), 20000);
    const check = () => { if (output.includes('AI 會議室已啟動')) { clearTimeout(t); resolve(); } };
    proc.stdout.on('data', check);
    proc.on('exit', code => { clearTimeout(t); reject(new Error(`伺服器結束了（${code}）：\n${output}`)); });
    check();
  });
  const stop = () => new Promise(resolve => { if (proc.exitCode !== null) return resolve(); proc.once('exit', resolve); proc.kill(); });
  return { port, proc, stop, output: () => output };
}

// 最小的 HTTP 用戶端：可以自訂 Host／Origin（fetch 不能改 Host）
// rawPath：路徑原樣送出（不做 encodeURI），測試 ..、%2e%2e、反斜線這類路徑用
function request(port, method, p, { body, headers = {}, raw = false, rawPath = false } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath ? p : encodeURI(p).replace(/%25([0-9A-F]{2})/gi, '%$1'),
      headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(chunks), text = buf.toString('utf8');
        let json; if (!raw) { try { json = JSON.parse(text); } catch {} }
        resolve({ status: res.statusCode, headers: res.headers, text, buf, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// SSE：收集所有事件；waitFor(條件, 從第幾個事件開始) 等到符合的事件出現
function sse(port) {
  const events = [];
  const waiters = new Set();
  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, res => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of block.split('\n')) if (line.startsWith('data: ')) {
            const ev = JSON.parse(line.slice(6));
            events.push(ev);
            for (const w of [...waiters]) w();
          }
        }
        resolve();
      });
    });
    req.on('error', reject);
  });
  const waitFor = (pred, from = 0, ms = 90000) => new Promise((resolve, reject) => {
    const check = () => {
      for (let i = from; i < events.length; i++) if (pred(events[i])) { waiters.delete(check); clearTimeout(t); resolve(i); return; }
    };
    const t = setTimeout(() => { waiters.delete(check); reject(new Error('等不到事件；最後幾個：' + JSON.stringify(events.slice(-5)).slice(0, 2000))); }, ms);
    waiters.add(check);
    check();
  });
  return { events, ready, waitFor, close: () => req.destroy() };
}

module.exports = { startServer, request, sse, freePort };
