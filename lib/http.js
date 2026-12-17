// ---------- HTTP 小工具：讀 JSON、回 JSON、同源檢查、送出 public/ 裡的網頁檔案 ----------
'use strict';
const fs = require('fs');
const path = require('path');
const { ROOT, PORT } = require('./config');

// 會開視窗或動到資料夾的 API 只接受從會議室頁面本身送來的請求（擋掉其他網站偷偷對 localhost 發請求）
const sameOrigin = req => { const o = req.headers.origin; return !o || o === `http://localhost:${PORT}` || o === `http://127.0.0.1:${PORT}`; };
// Host 也要是本機的這個埠（擋 DNS rebinding：別的網域改指到 127.0.0.1 後，同源的 GET 不會帶 Origin）；目前只用在記憶 API
const sameHost = req => { const h = String(req.headers.host || '').toLowerCase(); return h === `localhost:${PORT}` || h === `127.0.0.1:${PORT}`; };

function readBody(req) {
  return new Promise((resolve, reject) => {
    // 先收 Buffer 最後一次解碼，避免中文字剛好被切在兩個 chunk 之間而變亂碼
    const chunks = []; let size = 0;
    req.on('data', d => { chunks.push(d); size += d.length; if (size > 20e6) req.destroy(); });
    req.on('end', () => { try { const s = Buffer.concat(chunks).toString('utf8'); resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }

// ---------- 靜態檔案：只送 public/ 最上層的 .html／.css／.js ----------
const PUBLIC = path.join(ROOT, 'public');
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
// 網址路徑（還沒解碼的 req.url 路徑部分）→ public/ 裡的檔案；不合規則一律 null（當成找不到）。
// 擋掉：編碼過的字元（%2e%2e、%5c…）、反斜線、..、子資料夾、隱藏檔、不在清單裡的副檔名（例如 index.html.bak-…）
function staticFile(rawPath) {
  const p = rawPath === '/' ? '/index.html' : rawPath;
  if (!/^\/[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/.test(p)) return null;
  const ext = path.extname(p).toLowerCase();
  if (!Object.hasOwn(STATIC_TYPES, ext)) return null;
  const file = path.resolve(PUBLIC, p.slice(1));
  if (path.dirname(file) !== PUBLIC) return null;
  return { file, type: STATIC_TYPES[ext] };
}
// 有這個檔案就送出並回傳 true；沒有就回傳 false（交給後面回 404）
function serveStatic(req, res) {
  const raw = String(req.url || '').split('?')[0].split('#')[0];
  const f = staticFile(raw);
  if (!f) return false;
  let body;
  try { if (!fs.statSync(f.file).isFile()) return false; body = fs.readFileSync(f.file); } catch { return false; }
  res.writeHead(200, { 'Content-Type': f.type });   // 跟以前的 / 一樣只帶 Content-Type（沒有 Last-Modified，瀏覽器不會自行快取）
  res.end(body);
  return true;
}

module.exports = { sameOrigin, sameHost, readBody, json, staticFile, serveStatic };
