// 網頁拆檔後的靜態檔案：/、/index.html、/app.css、/app.js 的 Content-Type 和內容；
// 路徑穿越（..、%2e%2e、反斜線、編碼過的斜線）、子資料夾、備份檔、隱藏檔一律 404。
// 只在重構後（lib/）跑：原始程式只有 index.html，沒有 app.css／app.js
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { REPO, makeBase, assertStubbed, writeConfig, cleanup } = require('../test-support/env');
const { startServer, request } = require('../test-support/server');
const { moduleMode } = require('../test-support/subject');

const skip = !moduleMode() && '原始程式沒有拆出 app.css／app.js';
const PUB = path.join(REPO, 'public');
const base = makeBase('static');
let srv, port;

before(async () => {
  if (skip) return;
  assertStubbed(base);
  writeConfig(base);
  srv = await startServer(base);
  port = srv.port;
});
after(async () => { await srv?.stop(); cleanup(base); });

test('index.html：主題設定的小段 script 留在 <head>，樣式和程式改成外部檔案', { skip }, () => {
  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<script>[\s\S]*dataset\.theme[\s\S]*<\/script>\r?\n<link rel="stylesheet" href="\/app\.css">/);
  assert.doesNotMatch(html, /<style>/);
  assert.strictEqual((html.match(/<script/g) || []).length, 2);
  assert.match(html, /<script src="\/app\.js"><\/script>\r?\n<\/body>/);
  // 同一個檔案裡的換行要一致（都是 CRLF）
  for (const f of ['index.html', 'app.css', 'app.js']) {
    const s = fs.readFileSync(path.join(PUB, f), 'utf8');
    assert.strictEqual((s.match(/\r\n/g) || []).length, (s.match(/\n/g) || []).length, `${f} 的換行要全部是 CRLF`);
  }
});

test('/、/index.html、/app.css、/app.js：正確的 Content-Type，內容就是 public/ 裡的檔案', { skip }, async () => {
  const cases = [['/', 'index.html', 'text/html; charset=utf-8'], ['/index.html', 'index.html', 'text/html; charset=utf-8'],
    ['/app.css', 'app.css', 'text/css; charset=utf-8'], ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/app.js?v=1', 'app.js', 'text/javascript; charset=utf-8'], ['/?x=1', 'index.html', 'text/html; charset=utf-8']];
  for (const [p, f, type] of cases) {
    const r = await request(port, 'GET', p, { raw: true });
    assert.strictEqual(r.status, 200, p);
    assert.strictEqual(r.headers['content-type'], type, p);
    assert.ok(r.buf.equals(fs.readFileSync(path.join(PUB, f))), `${p} 的內容要跟 public/${f} 一樣`);
  }
});

test('路徑穿越、子資料夾、備份檔、隱藏檔、不在清單的副檔名：一律 404，不會送出檔案內容', { skip }, async () => {
  const bad = ['/../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/%2e%2e%2fserver.js', '/%2E%2E%2Fconfig.local.json',
    '/..\\server.js', '/%5c..%5cserver.js', '/..%5cserver.js', '/public/app.js', '/lib/config.js', '/./app.js', '/app.js/', '/app.js%00',
    '/%61pp.js', '/index.html.bak-20261216', '/.gitignore', '/server.js', '/package.json', '/config.local.json', '/app.css.map', '//app.js',
    '/..', '/.', '/%2e%2e'];
  const secret = fs.readFileSync(path.join(REPO, 'server.js'), 'utf8').slice(0, 60);
  for (const p of bad) {
    const r = await request(port, 'GET', p, { raw: true, rawPath: true });
    assert.strictEqual(r.status, 404, `${p} 應該是 404（實際 ${r.status}）`);
    assert.strictEqual(r.text, 'Not found', p);
    assert.ok(!r.text.includes(secret), p);
  }
});

test('靜態檔案只接受 GET；別的網站送來的非 GET 請求照樣 403', { skip }, async () => {
  assert.strictEqual((await request(port, 'POST', '/app.js', { raw: true })).status, 404);
  assert.strictEqual((await request(port, 'POST', '/app.js', { raw: true, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.strictEqual((await request(port, 'GET', '/app.js', { raw: true, headers: { Origin: 'http://evil.example' } })).status, 200);
});

test('staticFile：網址路徑對到 public/ 最上層的檔案', { skip }, () => {
  process.env.AI_MEETING_DATA_DIR = base.app;
  const { staticFile } = require(path.join(REPO, 'lib', 'http'));
  assert.strictEqual(staticFile('/').file, path.join(PUB, 'index.html'));
  assert.strictEqual(staticFile('/app.css').type, 'text/css; charset=utf-8');
  for (const p of ['/../x.js', '/a/b.js', '/a\\b.js', '/%2e%2e/x.js', '/x.bak', '/.env', '/x.json', '', 'app.js', '/app.JS/..'])
    assert.strictEqual(staticFile(p), null, p);
});
