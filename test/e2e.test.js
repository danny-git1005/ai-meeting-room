// 整合測試：在隨機埠啟動伺服器（假 CLI、暫存資料夾），從 HTTP 跑完幾場會議，
// 把每個 API 的狀態碼與回應、SSE 事件、送給 CLI 的參數與 stdin、寫出的逐字稿（.md／.json）和記憶檔，跟重構前錄下的 golden 逐字比對。
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { makeBase, assertStubbed, writeConfig, readCalls, clearCalls, makeRepo, cleanup } = require('../test-support/env');
const { startServer, request, sse } = require('../test-support/server');
const { makeNormalizer } = require('../test-support/normalize');
const { checkGolden } = require('../test-support/golden');

const PNG64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const base = makeBase('e2e');
const N = makeNormalizer(base);
let srv, es, port;
let browser = false;   // 假的瀏覽器：收到 board 事件就上傳「目前版本」的白板圖

before(async () => {
  assertStubbed(base);
  writeConfig(base);
  srv = await startServer(base);
  port = srv.port;
  es = sse(port);
  await es.ready;
  const seen = new Set();
  const onBoard = () => {
    for (const ev of es.events) if (ev.type === 'board' && browser && !seen.has(ev.version)) {
      seen.add(ev.version);
      request(port, 'POST', '/api/board/snapshot', { body: { png: 'data:image/png;base64,' + PNG64, version: ev.version } }).catch(() => {});
    }
  };
  setInterval(onBoard, 50).unref();
});
after(async () => { es?.close(); await srv?.stop(); cleanup(base); });

const scenarios = [];
let cur = null;
function begin(name) { clearCalls(base); cur = { name, from: es.events.length, http: [] }; scenarios.push(cur); }
async function end() {
  await new Promise(r => setTimeout(r, 400));   // 等最後一個請求觸發的 SSE 事件送到，事件才不會被算到下一段
  cur.events = es.events.slice(cur.from);
  cur.calls = readCalls(base).map(c => ({ name: c.name, args: c.args, stdin: c.stdin, cwd: c.cwd }));
  delete cur.from;
}
async function api(method, p, body, opts = {}) {
  const r = await request(port, method, p, { body, ...opts });
  cur.http.push({ req: `${method} ${p}`, ...(body !== undefined ? { body } : {}), status: r.status, res: opts.raw ? r.text.slice(0, 40) : (r.json ?? r.text) });
  return r;
}
const settle = (ms = 250) => new Promise(r => setTimeout(r, ms));
// 送出請求，等「這之後」出現的 done（打開紀錄時會重播舊的 done，所以先等之前的事件都到齊再記位置）
async function untilDone(fn) {
  await settle();
  const from = es.events.length;
  const r = await fn();
  await es.waitFor(e => e.type === 'done', from);
  await settle(300);   // done 之後還會存檔，等一下再看檔案
  return r;
}
const currentId = () => [...es.events].reverse().find(e => e.type === 'start' || e.type === 'reset' && e.id)?.id;

test('整場會議的 HTTP 回應、SSE 事件、CLI 呼叫、存檔跟重構前一樣', { timeout: 600000 }, async () => {
  // ---- 基本路由與防護 ----
  begin('routes');
  const home = await request(port, 'GET', '/');
  assert.strictEqual(home.status, 200);
  assert.strictEqual(home.headers['content-type'], 'text/html; charset=utf-8');
  assert.ok(home.text.startsWith('<!DOCTYPE html>'));
  cur.http.push({ req: 'GET /', status: home.status, type: home.headers['content-type'] });
  await api('GET', '/index.html', undefined, { raw: true });
  await api('GET', '/api/models');
  const st = await api('GET', '/api/status');
  assert.strictEqual(st.json.claude.ok, true);
  await api('GET', '/api/meetings');
  await api('GET', '/api/board');
  await api('POST', '/api/start', { topic: 'x', participants: ['claude', 'gpt'] }, { headers: { Origin: 'http://evil.example' } });
  await api('POST', '/api/stop', undefined, { headers: { Origin: `http://localhost:${port}` } });
  await api('POST', '/api/stop', undefined, { headers: { Origin: `http://localhost:3456` } });
  await api('GET', '/api/memory/host', undefined, { headers: { Host: `evil.example:${port}` } });
  await api('GET', '/api/memory/host', undefined, { headers: { Origin: 'http://evil.example' } });
  await api('GET', '/api/memory/host');
  await api('GET', '/api/memory/nope');
  await api('DELETE', '/api/memory/host');
  await api('GET', '/nope', undefined, { raw: true });
  await api('GET', '/public/index.html', undefined, { raw: true });
  await api('POST', '/api/start', {});
  await api('POST', '/api/start', { topic: 't', participants: ['claude'] });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], chairMode: 'weird' });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], chair: { agent: 'nobody' } });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], consensusThreshold: 2 });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], minRounds: 1.5 });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], memory: { refs: ['CON'] } });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], impl: { implementer: 'gemini' } });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], impl: { implementer: 'claude', repo: 'relative' } });
  await api('POST', '/api/start', { topic: 't', participants: ['claude', 'gpt'], files: [{ path: 'a', content: 'x'.repeat(200001) }] });
  await api('POST', '/api/interject', { text: 'hi' });
  await api('POST', '/api/board', { op: 'bad' });
  await api('POST', '/api/board/snapshot', { png: 'nope' });
  await api('POST', '/api/meetings/open', { id: '../x' });
  await api('POST', '/api/meetings/open', { id: 'does-not-exist' });
  await api('POST', '/api/impl/adopt', { id: 'x' });
  await api('GET', '/api/impl/diff?id=x');
  await api('POST', '/api/start', '{bad json', {});
  await end();
  // 狀態檢查是平行的三個呼叫，順序不固定：只比對回應
  scenarios[0].calls = [];

  // ---- S1：一般會議 → 接續討論 → 斜線指令 → 記憶 ----
  begin('S1 一般會議');
  await untilDone(() => api('POST', '/api/start', { topic: 'S1 基本會議\n第二行說明', participants: ['claude', 'gpt', 'gemini', 'nobody'], rounds: 1, style: 'discuss', length: 200,
    summarizer: 'claude', chairMode: 'off', memory: { host: false, extract: false }, board: false, web: false, lang: '繁體中文',
    files: [{ path: 'docs\\a.txt', content: '參考內容' }, { path: 'empty.txt', content: '  ' }], models: { gpt: 'gpt-6.2-sol', claude: 'nope' } }));
  const s1 = currentId();
  await end();

  begin('S1b 接續與指令');
  await api('POST', '/api/meetings/open', { id: s1 });
  await untilDone(() => api('POST', '/api/interject', { text: '請再補充 @GPT', rounds: 2 }));
  await api('POST', '/api/interject', { text: '/model gpt default' });
  await api('POST', '/api/interject', { text: '/model' });
  await api('POST', '/api/interject', { text: '/help' });
  await api('POST', '/api/interject', { text: '/goal x' });
  await untilDone(() => api('POST', '/api/interject', { text: '/compact 保留重點' }));
  await untilDone(() => api('POST', '/api/interject', { text: '/memo' }));
  const cand = [...es.events].reverse().find(e => e.type === 'memcand').cand;
  await api('POST', '/api/memory/save-candidates', { meetingId: s1, candId: 'wrong', target: '測試記憶', items: { decisions: ['決議甲'] } });
  await api('POST', '/api/memory/save-candidates', { meetingId: s1, candId: cand.id, target: 'CON', items: { decisions: ['決議甲'] } });
  await api('POST', '/api/memory/save-candidates', { meetingId: s1, candId: cand.id, target: '測試記憶', items: { decisions: [], facts: [] } });
  await api('POST', '/api/memory/save-candidates', { meetingId: s1, candId: cand.id, target: '測試記憶', items: { decisions: ['決議甲'], facts: [], todos: ['待辦丙'] } });
  await api('POST', '/api/memory/save-candidates', { meetingId: s1, candId: cand.id, target: '測試記憶', items: { decisions: ['決議甲'] } });
  await api('POST', '/api/memory/skip-candidates', { meetingId: s1, candId: cand.id });
  await api('POST', '/api/memory/skip-candidates', { meetingId: 'other' });
  await api('POST', '/api/interject', { text: '/remember 我喜歡簡短' });
  await api('POST', '/api/interject', { text: '/memory' });
  await api('POST', '/api/interject', { text: '/chair' });
  await api('GET', '/api/memory/projects');
  await api('GET', '/api/memory/projects/測試記憶');
  await api('GET', '/api/memory/projects/CON');
  await api('GET', '/api/memory/projects/%E0%A4%A');
  await api('GET', '/api/memory/projects/不存在');
  const hostV = (await api('GET', '/api/memory/host')).json.mtime;
  await api('PUT', '/api/memory/host', { text: '主持人記憶：喜歡簡短\n', base: 'stale' });
  await api('PUT', '/api/memory/host', { text: '主持人記憶：喜歡簡短\n', base: hostV });
  await api('PUT', '/api/memory/host', { text: 'x'.repeat(8001) });
  await api('PUT', '/api/memory/host', { text: 'a\u0000b' });
  await api('PUT', '/api/memory/projects/新記憶', { text: '# 新記憶\n', create: true });
  await api('PUT', '/api/memory/projects/新記憶', { text: '# 新記憶\n', create: true });
  await api('PUT', '/api/memory/projects/新記憶', { text: 5 });
  await api('PUT', '/api/memory/projects/新記憶', { text: '# 新記憶 2\n', base: 'stale' });
  await api('DELETE', '/api/memory/projects/新記憶');
  await api('DELETE', '/api/memory/projects/新記憶');
  await api('POST', '/api/memory/projects/新記憶', {});
  await api('GET', '/api/meetings');
  await end();

  // ---- S2：主席每輪（GPT）、上網、帶入記憶、會後整理 → 略過；接續時主席沒回 JSON ----
  begin('S2 主席每輪');
  await untilDone(() => api('POST', '/api/start', { topic: 'S2 主席每輪', participants: ['gemini', 'claude'], rounds: 2, summarizer: 'gemini', chairMode: 'round', chair: { agent: 'gpt' },
    consensusThreshold: '0.9', minRounds: 2, memory: { host: true, refs: ['測試記憶', '不存在的記憶'], extract: true }, web: true, board: false }));
  const s2 = currentId();
  const c2 = [...es.events].reverse().find(e => e.type === 'memcand')?.cand;
  if (c2) await api('POST', '/api/memory/skip-candidates', { meetingId: s2, candId: c2.id });
  await untilDone(() => api('POST', '/api/interject', { text: '[badchair] 再討論一下 @Claude', rounds: 1 }));
  await api('POST', '/api/interject', { text: '/chair turn' });
  await api('POST', '/api/interject', { text: '/chair claude sonnet' });
  await api('POST', '/api/interject', { text: '/memory off' });
  await end();

  // ---- S3：主席每次發言（Gemini）、判定有共識提前結束 ----
  begin('S3 主席每次發言');
  await untilDone(() => api('POST', '/api/start', { topic: 'S3 [early] 每次發言', participants: ['claude', 'gpt'], rounds: 3, summarizer: 'gpt', chairMode: 'turn',
    chair: { agent: 'gemini', model: 'gemini-4-neon-low' }, minRounds: 1, memory: { host: false, extract: false } }));
  await end();

  // ---- S4：白板（草稿帶進會議、AI 畫圖、附圖給 Claude／GPT、Gemini 文字版） ----
  begin('S4 白板');
  await api('POST', '/api/meetings/new');
  await api('POST', '/api/board', { op: 'add', item: { pts: [[10, 10, 0.5], [50, 50, 0.7]], c: '#ff0000', w: 6 } });
  await api('POST', '/api/board', { op: 'add', item: { pts: 'x' } });
  await api('POST', '/api/board/enable', { on: true });
  browser = true;
  await untilDone(() => api('POST', '/api/start', { topic: 'S4 [draw] 白板', participants: ['claude', 'gpt', 'gemini'], rounds: 1, summarizer: null, chairMode: 'off',
    memory: { host: false, extract: false }, board: true }));
  browser = false;
  await api('POST', '/api/board', { op: 'undo' });
  await api('POST', '/api/board', { op: 'undo' });
  await api('POST', '/api/board', { op: 'remove', id: 'b2' });
  await api('POST', '/api/board', { op: 'remove', id: 'nope' });
  await api('POST', '/api/board/snapshot', { png: 'data:image/png;base64,' + PNG64, version: -1 });
  await api('POST', '/api/board/snapshot', { png: 'data:image/png;base64,AAAA' });
  await api('POST', '/api/board', { op: 'clear' });
  await api('POST', '/api/board/enable', { on: false });
  await api('GET', '/api/board');
  await end();

  // ---- S5：實作模式（Claude、check 權限）→ 審查通過 → 看 diff → 採用 ----
  begin('S5 實作 Claude');
  const r1 = makeRepo(base, 'repo1');
  await untilDone(() => api('POST', '/api/start', { topic: 'S5 實作 Claude', participants: ['gpt'], rounds: 1, summarizer: 'gpt', chairMode: 'off', memory: { host: false, extract: false },
    impl: { implementer: 'claude', repo: r1, perm: 'check', goal: '加一個檔案', check: '', maxFixes: 1 } }));
  const s5 = currentId();
  await api('GET', '/api/impl/diff?id=' + encodeURIComponent(s5));
  await api('POST', '/api/impl/adopt', { id: s5 });
  await api('POST', '/api/impl/adopt', { id: s5 });
  await api('POST', '/api/impl/discard', { id: s5 });
  assert.ok(fs.existsSync(path.join(r1, 'stub-change.txt')), '採用後改動要合併進原本的 repo');
  await end();

  // ---- S6：實作模式（GPT、auto、檢查指令、先核准方案、上網）→ 修訂方案 → 核准 → /run → /perm → 修改要求 → 放棄 ----
  begin('S6 實作 GPT');
  const r2 = makeRepo(base, 'repo2');
  await untilDone(() => api('POST', '/api/start', { topic: 'S6 實作 GPT', participants: ['claude', 'gpt'], rounds: 1, summarizer: 'claude', chairMode: 'off', web: true,
    memory: { host: false, extract: false }, impl: { implementer: 'gpt', repo: r2, perm: 'auto', goal: '', check: 'node -e "process.exit(0)"', tries: 1, approvePlan: true, maxFixes: 0 } }));
  const s6 = currentId();
  await untilDone(() => api('POST', '/api/interject', { text: '方案請加上測試', planRevise: true }));
  await api('POST', '/api/impl/approve', { id: 'wrong' });
  await untilDone(() => api('POST', '/api/impl/approve', { id: s6 }));
  await api('POST', '/api/impl/approve', { id: s6 });
  await untilDone(() => api('POST', '/api/interject', { text: '/run' }));
  await api('POST', '/api/interject', { text: '/perm full' });
  await api('POST', '/api/interject', { text: '/perm full', confirm: true });
  await api('POST', '/api/interject', { text: '/goal 新目標' });
  await untilDone(() => api('POST', '/api/interject', { text: '再改一下' }));
  await api('POST', '/api/impl/discard', { id: s6 });
  await api('POST', '/api/impl/adopt', { id: s6 });
  await api('POST', '/api/pick-folder', {}, { headers: { Origin: 'http://evil.example' } });
  await api('POST', '/api/impl/init-repo', { path: 'relative' });
  await end();

  // ---- S7：打開舊紀錄（含只有 .md 的舊格式）、繼續討論、回到開始畫面 ----
  begin('S7 打開紀錄');
  fs.writeFileSync(path.join(base.app, 'transcripts', '20200101-0000_舊格式.md'), '# 舊格式的會議\n\n## Claude（第 1 輪）\n\n舊內容\n');
  await api('GET', '/api/meetings');
  await api('POST', '/api/meetings/open', { id: '20200101-0000_舊格式' });
  await api('POST', '/api/interject', { text: '可以繼續嗎' });
  await api('POST', '/api/interject', { text: '/help' });
  await api('POST', '/api/board', { op: 'clear' });
  await api('POST', '/api/board/enable', { on: true });
  await api('POST', '/api/meetings/open', { id: s1 });
  await untilDone(() => api('POST', '/api/interject', { text: '重新打開後繼續', rounds: 1 }));
  await api('POST', '/api/meetings/new');
  await api('POST', '/api/interject', { text: '/help' });
  await end();

  // ---- 寫出的檔案 ----
  const files = {};
  for (const dir of ['transcripts', 'memory', path.join('memory', 'projects'), path.join('memory', '.trash'), 'data']) {
    const full = path.join(base.app, dir);
    if (!fs.existsSync(full)) continue;
    for (const f of fs.readdirSync(full).sort()) {
      const p = path.join(full, f);
      if (!fs.statSync(p).isFile()) continue;
      const key = N.str(path.join(dir, f).replace(/\\/g, '/'));
      if (f.endsWith('.png')) files[key] = `PNG ${fs.statSync(p).size} bytes`;
      else if (f.endsWith('.json')) files[key] = N.walk(JSON.parse(fs.readFileSync(p, 'utf8')));
      else files[key] = N.str(fs.readFileSync(p, 'utf8'));
    }
  }
  assert.ok(Object.keys(files).some(k => k.startsWith('transcripts/') && k.endsWith('S1_基本會議.md')), '逐字稿要寫在暫存資料夾');
  checkGolden('e2e', { scenarios: N.walk(scenarios), files });
});
