// 8. key 外洩檢查：設定檔放測試用 key，在隨機埠跑完整場會議（成功走 API、API 失敗改走 CLI 都有），
// 所有 SSE 事件、/api/status、逐字稿暫存檔、伺服器 stdout/stderr、送給 CLI 的參數都找不到這個 key。API 是本機假伺服器。
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { makeBase, assertStubbed, writeConfig, readCalls, cleanup } = require('../test-support/env');
const { startServer, request, sse } = require('../test-support/server');
const { stubApi, defaultReply } = require('../test-support/stub-api');

const KEY = 'sk-test-SECRET123';
const base = makeBase('api-e2e');
let srv, es, api;

before(async () => {
  assertStubbed(base);
  api = await stubApi();
  const k = { key: KEY, model: '', baseUrl: api.url };
  writeConfig(base, { api: { claude: k, gpt: k, gemini: k } });
  srv = await startServer(base);
  es = sse(srv.port);
  await es.ready;
});
after(async () => { es?.close(); await srv?.stop(); await api?.close(); cleanup(base); });

const listFiles = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(f => path.join(dir, String(f))).filter(f => fs.statSync(f).isFile()) : [];

test('8. 跑完整場會議後，SSE、/api/status、逐字稿、伺服器輸出都找不到 key', { timeout: 180000 }, async () => {
  // Claude 與會者：401（訊息裡帶著 key）→ 改走 CLI；Claude 主席、GPT：走 API 成功；Gemini：400（帶著 key）→ 改走 agy
  api.setHandler(r => {
    const sys = r.body?.system || '';
    if (r.path === '/v1/messages' && !/^You are the chair|^You extract durable notes/.test(sys) && !/^你是會議記錄員/.test(r.body?.messages?.[0]?.content?.at(-1)?.text || ''))
      return { status: 401, body: { error: { type: 'authentication_error', message: `invalid x-api-key: ${KEY}` } } };
    if (/:generateContent$/.test(r.path)) return { status: 400, body: { error: { message: `API key ${KEY} not valid` } } };
    return defaultReply(r);
  });

  const st = await request(srv.port, 'GET', '/api/status');
  assert.strictEqual(st.status, 200);
  assert.strictEqual(st.json.gpt.tag, 'API');

  const from = es.events.length;
  const start = await request(srv.port, 'POST', '/api/start', { body: { topic: 'API 外洩檢查', participants: ['claude', 'gpt', 'gemini'], rounds: 1, summarizer: 'gpt',
    chairMode: 'round', chair: { agent: 'claude', model: 'haiku' }, minRounds: 1, memory: { host: false, extract: true }, board: false, web: false, models: { gpt: 'gpt-6.2-sol' } } });
  assert.strictEqual(start.status, 200, start.text);
  await es.waitFor(e => e.type === 'done', from, 150000);
  const st2 = await request(srv.port, 'GET', '/api/status');
  await new Promise(r => setTimeout(r, 500));   // done 之後還會存檔

  const evs = es.events.slice(from);
  const notes = evs.filter(e => e.type === 'note').map(e => e.text);
  // 確實有走 API（key 在 header），也確實有失敗改走 CLI 的提示（每家一次）
  assert.ok(api.reqs.some(r => r.headers['x-api-key'] === KEY));
  assert.ok(api.reqs.some(r => r.headers.authorization === `Bearer ${KEY}`));
  assert.ok(api.reqs.some(r => r.headers['x-goog-api-key'] === KEY));
  for (const r of api.reqs) assert.ok(!r.path.includes(KEY) && !r.raw.includes(KEY), 'key 出現在 URL 或 body');
  assert.strictEqual(notes.filter(t => t.startsWith('Claude API 這次失敗')).length, 1, JSON.stringify(notes));
  assert.strictEqual(notes.filter(t => t.startsWith('Gemini API 這次失敗')).length, 1, JSON.stringify(notes));
  assert.ok(evs.some(e => e.type === 'message' && e.agent === 'gpt' && e.api === true), 'GPT 的發言沒有標示走 API');
  assert.ok(evs.some(e => e.type === 'message' && e.agent === 'claude' && e.api === undefined), 'Claude 應該改走 CLI');

  const files = [...listFiles(path.join(base.app, 'transcripts')), ...listFiles(path.join(base.app, 'data')), ...listFiles(base.tmp)];
  assert.ok(files.some(f => f.endsWith('.md')) && files.some(f => f.endsWith('.json')));
  const md = fs.readFileSync(files.find(f => f.endsWith('.md') && f.includes('transcripts')), 'utf8');
  assert.ok(md.includes('⚠️ Claude API 這次失敗') && md.includes('· API'));
  const haystack = { sse: JSON.stringify(es.events), status: st.text + st2.text, out: srv.output(), cli: JSON.stringify(readCalls(base)),
    files: files.map(f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n') };
  for (const [where, text] of Object.entries(haystack)) assert.ok(!text.includes(KEY), `${where} 裡出現了 key`);
});

// 白板有主持人手繪、只填 api.gemini.key（沒有 gemini.apiKey）：Gemini 走 API 時附上白板圖；API 失敗就照原本退回 agy＋文字版白板
test('api.gemini.key：Gemini 看得到白板手繪，失敗時退回 agy', { timeout: 180000 }, async () => {
  const PNG64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const seen = new Set();
  const browser = setInterval(() => {   // 假的瀏覽器：收到 board 事件就上傳這個版本的白板圖
    for (const ev of es.events) if (ev.type === 'board' && !seen.has(ev.version)) {
      seen.add(ev.version);
      request(srv.port, 'POST', '/api/board/snapshot', { body: { png: 'data:image/png;base64,' + PNG64, version: ev.version } }).catch(() => {});
    }
  }, 50);
  const run = async handler => {
    await request(srv.port, 'POST', '/api/meetings/new');
    await request(srv.port, 'POST', '/api/board', { body: { op: 'add', item: { pts: [[10, 10, 0.5], [50, 50, 0.7]], c: '#ff0000', w: 6 } } });
    await request(srv.port, 'POST', '/api/board/enable', { body: { on: true } });
    await new Promise(r => setTimeout(r, 300));
    api.reset(); api.setHandler(handler); const calls0 = readCalls(base).length, from = es.events.length;
    const r = await request(srv.port, 'POST', '/api/start', { body: { topic: '白板手繪', participants: ['gemini', 'claude'], rounds: 1, summarizer: null, chairMode: 'off',
      memory: { host: false, extract: false }, board: true } });
    assert.strictEqual(r.status, 200, r.text);
    await es.waitFor(e => e.type === 'done', from, 150000);
    return { evs: es.events.slice(from), gem: api.reqs.filter(q => /:generateContent$/.test(q.path)), agy: readCalls(base).slice(calls0).filter(c => c.name === 'agy') };
  };
  try {
    let { evs, gem, agy } = await run(defaultReply);
    assert.strictEqual(gem.length, 1, JSON.stringify(evs.map(e => [e.type, e.agent, e.text && e.text.slice(0, 80), e.model, e.api])));
    assert.strictEqual(gem[0].body.contents[0].parts[0].inline_data.data, PNG64, 'Gemini 沒有拿到白板圖');
    assert.ok(evs.some(e => e.type === 'message' && e.agent === 'gemini' && e.api === true));
    assert.strictEqual(agy.length, 0);

    ({ evs, gem, agy } = await run(r => /:generateContent$/.test(r.path) ? { status: 400, body: { error: { message: `bad ${KEY}` } } } : defaultReply(r)));
    assert.strictEqual(gem.length, 1, '退回 agy 時不應該再試一次 API');
    assert.strictEqual(agy.length, 1, JSON.stringify(evs.map(e => [e.type, e.agent, e.text && e.text.slice(0, 100)])));
    assert.ok(evs.some(e => e.type === 'note' && e.text.startsWith('Gemini API 失敗（HTTP 400：bad ***），改用訂閱 agy 發言')), JSON.stringify(evs.filter(e => e.type === 'note')));
    assert.ok(evs.some(e => e.type === 'message' && e.agent === 'gemini' && e.api === undefined));
    assert.ok(!JSON.stringify(evs).includes(KEY) && !srv.output().includes(KEY));
  } finally { clearInterval(browser); }
});
