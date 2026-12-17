// 官方 API 通道：沒填 key 完全不連網；有 key 時 headers／body／回應解析、失敗改走 CLI、重試、停止、實作者固定走 CLI、權限 fail-closed。
// API 是本機的假伺服器（test-support/stub-api.js），CLI 是假的（stub-cli.js），不會連到真的 API 或花任何額度。
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { setup, makeMeeting } = require('../test-support/setup');
const { REPO, readCalls, clearCalls, writeConfig } = require('../test-support/env');
const { stubApi } = require('../test-support/stub-api');

const { base } = setup('api');
const L = p => require(path.join(REPO, 'lib', p));
const agents = L('agents'), config = L('config'), transcript = L('transcript'), state = L('state');
const KEY = 'sk-test-SECRET123';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const SYSTEM_TEXT = 'You are a participant in a multi-AI roundtable discussion. Reply with your own spoken contribution only, as plain text or light Markdown. Do not use tools, do not read or write files.';

let api;
before(async () => { api = await stubApi(); });
after(async () => { await api.close(); state.state.meeting = null; try { fs.rmSync(base.B, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} });

// 設定：ids 這幾家填 key（baseUrl 指到假伺服器），over 再覆寫
function cfgWith(ids = [], over = {}, apiOver = {}) {
  const apiCfg = Object.fromEntries(ids.map(id => [id, { key: KEY, model: '', baseUrl: api.url, ...(apiOver[id] || {}) }]));
  writeConfig(base, { ...(ids.length ? { api: apiCfg } : {}), ...over });
  api.reset(); clearCalls(base);
  return config.loadConfig();
}
const cliCalls = () => readCalls(base).filter(c => !(c.name === 'codex' && c.args[0] === 'mcp'));
// 一場會議，broadcast 的事件會記進 m.events（用來數畫面提示）
function meeting() {
  const m = makeMeeting(base);
  m.file = path.join(base.app, 'transcripts', `${m.id}.md`);
  state.state.meeting = m;
  return m;
}
const notesOf = m => m.events.filter(e => e.type === 'note').map(e => e.text);
const noKeyAnywhere = (label, ...things) => { for (const t of things) assert.ok(!JSON.stringify(t ?? '').includes(KEY), `${label} 裡出現了 key`); };

test('1. 沒填 key（或只有空白）：完全沒有 HTTP 呼叫，也不讀環境變數的 key', async () => {
  const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY };
  process.env.ANTHROPIC_API_KEY = 'sk-env-should-not-be-used'; process.env.OPENAI_API_KEY = 'sk-env-should-not-be-used';
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (...a) => { fetches++; return realFetch(...a); };
  try {
    for (const over of [{}, { api: { claude: { key: '   ', model: 'claude-x' }, gpt: { key: '' }, gemini: { key: '\t' } } }]) {
      writeConfig(base, over); clearCalls(base); api.reset();
      const cfg = config.loadConfig();
      for (const id of ['claude', 'gpt', 'gemini']) {
        const r = await agents.callAgent(id, { prompt: '提示詞', cfg, model: undefined, images: [], web: false });
        assert.notStrictEqual(r.api, true);
      }
      const st = await agents.checkStatus();
      for (const id of ['claude', 'gpt', 'gemini']) assert.strictEqual(st[id].via, undefined);
      assert.strictEqual(cliCalls().filter(c => !['auth', 'login', '--version'].includes(c.args[0])).length, 3);
    }
    assert.strictEqual(fetches, 0);
    assert.strictEqual(api.reqs.length, 0);
  } finally {
    globalThis.fetch = realFetch;
    if (saved.a === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.a;
    if (saved.o === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = saved.o;
  }
});

test('2. 三家有 key：打 API、headers／body 正確，key 只出現在 header', async () => {
  // Claude
  let cfg = cfgWith(['claude']);
  let r = await agents.callAgent('claude', { prompt: '提示詞 C', cfg, model: 'opus' });
  assert.deepStrictEqual(r, { text: 'Claude API 回覆', usage: { input: 15, cached: 3, output: 5 }, via: 'api', api: true });
  let q = api.reqs[0];
  assert.strictEqual(q.method, 'POST'); assert.strictEqual(q.path, '/v1/messages');
  assert.strictEqual(q.headers['x-api-key'], KEY);
  assert.strictEqual(q.headers['anthropic-version'], '2023-06-01');
  assert.match(q.headers['content-type'], /^application\/json/);
  assert.deepStrictEqual(q.body, { model: 'claude-opus-5-5', max_tokens: 16000, system: SYSTEM_TEXT,
    messages: [{ role: 'user', content: [{ type: 'text', text: '提示詞 C' }] }], fallbacks: 'default' });
  for (const k of ['temperature', 'top_p', 'top_k', 'thinking']) assert.ok(!(k in q.body));
  noKeyAnywhere('Claude 的 URL／body', q.path, q.raw);
  assert.strictEqual(cliCalls().length, 0);

  // GPT（選了具體模型就照用）
  cfg = cfgWith(['gpt']);
  r = await agents.callAgent('gpt', { prompt: '提示詞 G', cfg, model: 'gpt-6.2-sol' });
  assert.deepStrictEqual(r, { text: 'GPT API 回覆', usage: { input: 20, cached: 4, output: 6 }, via: 'api', api: true });
  q = api.reqs[0];
  assert.strictEqual(q.path, '/v1/responses');
  assert.strictEqual(q.headers.authorization, `Bearer ${KEY}`);
  assert.deepStrictEqual(q.body, { model: 'gpt-6.2-sol', instructions: SYSTEM_TEXT, input: [{ role: 'user', content: [{ type: 'input_text', text: '提示詞 G' }] }] });
  noKeyAnywhere('GPT 的 URL／body', q.path, q.raw);
  assert.strictEqual(cliCalls().length, 0);

  // Gemini（api.gemini.model 有值時優先；沒有就用 gemini.model）
  cfg = cfgWith(['gemini']);
  r = await agents.callAgent('gemini', { prompt: '提示詞 M', cfg, model: 'gemini-4-neon-medium' });
  assert.strictEqual(r.text, 'Gemini API 回覆'); assert.strictEqual(r.api, true); assert.strictEqual(r.model, 'gemini-pro-latest');
  q = api.reqs[0];
  assert.strictEqual(q.path, '/v1beta/models/gemini-pro-latest:generateContent');
  assert.strictEqual(q.headers['x-goog-api-key'], KEY);
  noKeyAnywhere('Gemini 的 URL／body', q.path, q.raw);
  cfg = cfgWith(['gemini'], {}, { gemini: { model: 'gemini-api-x' } });
  r = await agents.callAgent('gemini', { prompt: '提示詞', cfg, model: 'gemini-4-neon-medium' });
  assert.strictEqual(api.reqs[0].path, '/v1beta/models/gemini-api-x:generateContent');
  assert.strictEqual(cliCalls().length, 0);

  // 狀態檢查：只打免費的 GET（列模型），顯示走 API
  cfg = cfgWith(['claude', 'gpt', 'gemini']);
  const st = await agents.checkStatus();
  for (const id of ['claude', 'gpt', 'gemini']) { assert.strictEqual(st[id].ok, true); assert.strictEqual(st[id].tag, 'API'); assert.strictEqual(st[id].via, 'api'); }
  assert.deepStrictEqual(api.reqs.map(x => `${x.method} ${x.path}`).sort(), ['GET /v1/models', 'GET /v1/models', 'GET /v1beta/models/gemini-pro-latest']);
  noKeyAnywhere('/api/status', st);
  // API 不能用：顯示會改走 CLI，其他狀態照常
  cfgWith(['claude']);
  api.setHandler(() => ({ status: 401, body: { error: { message: `invalid x-api-key ${KEY}` } } }));
  const st2 = await agents.checkStatus();
  assert.strictEqual(st2.claude.ok, true);   // CLI 還是可以用
  assert.strictEqual(st2.claude.tag, 'API 無法使用，會改走 CLI');
  assert.strictEqual(st2.gpt.via, undefined);
  noKeyAnywhere('/api/status（失敗）', st2);
});

test('3. Anthropic：圖片、上網、pause_turn 續送、refusal 改走 CLI、opus／sonnet 才有 fallbacks', async () => {
  let cfg = cfgWith(['claude']);
  await agents.callAgent('claude', { prompt: '看圖', cfg, model: 'sonnet', images: [{ mime: 'image/png', data: PNG }], web: true });
  let q = api.reqs[0];
  assert.strictEqual(q.body.model, 'claude-sonnet-5-5');
  assert.deepStrictEqual(q.body.messages[0].content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }, { type: 'text', text: '看圖' }]);
  assert.deepStrictEqual(q.body.tools, [{ type: 'web_search_20260318', name: 'web_search' }]);
  assert.match(q.body.system, /You may search the web/);
  assert.strictEqual(q.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.strictEqual(q.body.fallbacks, 'default');

  // haiku（例如壓縮舊紀錄）：沒有 fallbacks、沒有 beta header；主席用自己的系統提示
  cfg = cfgWith(['claude']);
  await agents.callAgent('claude', { prompt: '主席', cfg, model: 'haiku', role: 'chair', timeoutSec: 30 });
  q = api.reqs[0];
  assert.strictEqual(q.body.model, 'claude-haiku-5-5');
  assert.ok(!('fallbacks' in q.body)); assert.strictEqual(q.headers['anthropic-beta'], undefined);
  assert.match(q.body.system, /^You are the chair/);

  // pause_turn：把回覆附回 messages 再送一次
  cfg = cfgWith(['claude']);
  const first = [{ type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'x' } }, { type: 'text', text: '先查一下。' }];
  api.next(() => ({ status: 200, body: { content: first, stop_reason: 'pause_turn', usage: { input_tokens: 1, output_tokens: 1 } } }),
    () => ({ status: 200, body: { content: [{ type: 'text', text: '查好了。' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 1 } } }));
  let r = await agents.callAgent('claude', { prompt: '查資料', cfg, model: 'opus', web: true });
  assert.strictEqual(r.text, '先查一下。查好了。');
  assert.deepStrictEqual(r.usage, { input: 4, cached: 1, output: 4 });
  assert.strictEqual(api.reqs.length, 2);
  assert.deepStrictEqual(api.reqs[1].body.messages, [{ role: 'user', content: [{ type: 'text', text: '查資料' }] }, { role: 'assistant', content: first }]);
  // pause_turn 最多續送 3 次
  cfg = cfgWith(['claude']);
  api.setHandler(() => ({ status: 200, body: { content: [{ type: 'text', text: 'x' }], stop_reason: 'pause_turn', usage: {} } }));
  r = await agents.callAgent('claude', { prompt: 'p', cfg, model: 'opus' });
  assert.strictEqual(api.reqs.length, 4); assert.strictEqual(r.text, 'xxxx');

  // refusal：這次改走 CLI，畫面提示
  cfg = cfgWith(['claude']);
  const m = meeting();
  api.next(() => ({ status: 200, body: { content: [], stop_reason: 'refusal', usage: {} } }));
  r = await agents.callAgent('claude', { prompt: '提示詞', cfg, model: 'opus', apiNote: transcript.apiNoter(m) });
  assert.strictEqual(r.via, 'cli'); assert.strictEqual(r.text, '這是 Claude 的發言。');
  assert.strictEqual(cliCalls().length, 1);
  assert.match(notesOf(m)[0], /^Claude API 這次失敗（模型拒絕回答（refusal））/);

  // 模型無法對應：用 api.claude.model；也沒有就走 CLI
  cfg = cfgWith(['claude'], {}, { claude: { model: 'claude-custom-1' } });
  await agents.callAgent('claude', { prompt: 'p', cfg, model: 'sonnet[1m]' });
  assert.strictEqual(api.reqs[0].body.model, 'claude-custom-1');
  cfg = cfgWith(['claude']);
  r = await agents.callAgent('claude', { prompt: 'p', cfg, model: 'sonnet[1m]' });
  assert.strictEqual(api.reqs.length, 0); assert.strictEqual(r.via, 'cli');
});

test('4. OpenAI：寬鬆解析 output、「預設」用 api.gpt.model、兩者都空時走 CLI 並提示一次', async () => {
  let cfg = cfgWith(['gpt'], {}, { gpt: { model: 'gpt-api-default' } });
  let r = await agents.callAgent('gpt', { prompt: 'p', cfg, model: '', images: [{ mime: 'image/png', data: PNG }], web: true });
  let q = api.reqs[0];
  assert.strictEqual(q.body.model, 'gpt-api-default');
  assert.deepStrictEqual(q.body.input[0].content, [{ type: 'input_text', text: 'p' }, { type: 'input_image', image_url: 'data:image/png;base64,' + PNG.toString('base64') }]);
  assert.deepStrictEqual(q.body.tools, [{ type: 'web_search' }]);
  assert.strictEqual(r.model, 'gpt-api-default');   // 選「預設」時記下實際用的模型

  const { parseResponse } = L('agents/gpt');
  assert.strictEqual(parseResponse({ output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: 'A' }, { type: 'refusal', refusal: 'no' }, { type: 'output_text', text: 'B' }] }] }).text, 'AB');
  assert.strictEqual(parseResponse({ output_text: ' 只有頂層 ', usage: {} }).text, '只有頂層');
  assert.deepStrictEqual(parseResponse({ output_text: 'x', usage: { input_tokens: 9, output_tokens: 2, input_tokens_details: { cached_tokens: 5 } } }).usage, { input: 9, cached: 5, output: 2 });
  for (const bad of [{}, { output: [] }, { output: 'x' }, { status: 'failed', output_text: 'x' }, { error: { message: 'boom' } }, { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }])
    assert.throws(() => parseResponse(bad));

  // 格式不對：改走 CLI
  cfg = cfgWith(['gpt']);
  api.next(() => ({ status: 200, body: { weird: true } }));
  r = await agents.callAgent('gpt', { prompt: 'p', cfg, model: 'gpt-6.2-sol' });
  assert.strictEqual(r.via, 'cli'); assert.strictEqual(r.text, '這是 GPT 的發言。');

  // 「預設」而且沒設定 api.gpt.model：不打 API，走 CLI，提示只出現一次
  cfg = cfgWith(['gpt']);
  const m = meeting();
  for (let i = 0; i < 2; i++) {
    r = await agents.callAgent('gpt', { prompt: 'p', cfg, model: '', apiNote: transcript.apiNoter(m) });
    assert.strictEqual(r.via, 'cli');
  }
  assert.strictEqual(api.reqs.length, 0);
  assert.deepStrictEqual(notesOf(m), ['GPT API 沒設定模型，改走 CLI']);
  assert.strictEqual(cliCalls().length, 2);
});

test('5. API 回 500：重試一次後走 CLI，畫面提示每場只出現一次、逐字稿記一行，key 不會出現', async () => {
  const cfg = cfgWith(['claude']);
  const m = meeting();
  api.setHandler(() => ({ status: 500, body: { error: { message: `overloaded for key ${KEY}` } } }));
  for (let i = 0; i < 2; i++) {
    const r = await agents.callAgent('claude', { prompt: 'p', cfg, model: 'opus', apiNote: transcript.apiNoter(m) });
    assert.strictEqual(r.via, 'cli');
  }
  assert.strictEqual(api.reqs.length, 4);   // 每次：第一次 500 → 等 5 秒重試 → 又 500 → CLI
  assert.strictEqual(cliCalls().length, 2);
  const notes = notesOf(m);
  assert.strictEqual(notes.length, 1);
  assert.match(notes[0], /^Claude API 這次失敗（HTTP 500：overloaded for key \*\*\*），改走 CLI$/);
  assert.strictEqual(m.chairNotes.length, 1);
  transcript.saveTranscript(m);
  const md = fs.readFileSync(m.file, 'utf8'), js = fs.readFileSync(m.file.replace(/\.md$/, '.json'), 'utf8');
  assert.ok(md.includes('> ⚠️ Claude API 這次失敗'));
  noKeyAnywhere('逐字稿', md, js, m.events);
  // 4xx（例如 key 錯誤）不重試；錯誤訊息裡的 key 一樣被拿掉
  const m2 = meeting(); api.reset(); clearCalls(base);
  api.setHandler(() => ({ status: 401, body: { error: { message: `invalid x-api-key: ${KEY}` } } }));
  await agents.callAgent('claude', { prompt: 'p', cfg, model: 'opus', apiNote: transcript.apiNoter(m2) });
  assert.strictEqual(api.reqs.length, 1);
  noKeyAnywhere('提示', m2.events);
});

test('6. 停止會議：fetch 被中止、不改走 CLI；逾時則改走 CLI', async () => {
  let cfg = cfgWith(['claude', 'gpt']);
  for (const id of ['claude', 'gpt']) {
    api.reset(); clearCalls(base);
    api.setHandler(() => ({ hang: true }));
    const ab = new AbortController();
    const p = agents.callAgent(id, { prompt: 'p', cfg, signal: ab.signal, model: id === 'claude' ? 'opus' : 'gpt-6.2-sol' });
    const rec = await api.waitReq(1);
    ab.abort();
    await assert.rejects(p, /已停止/);
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(rec.closed, true, `${id} 的 fetch 沒有被中止`);
    assert.strictEqual(cliCalls().length, 0);
  }
  // 停止發生在 429 之後的等待中：不再重試
  cfg = cfgWith(['claude']);
  api.setHandler(() => ({ status: 429, body: {} }));
  const ab = new AbortController();
  const p = agents.callAgent('claude', { prompt: 'p', cfg, signal: ab.signal, model: 'opus' });
  await api.waitReq(1); setTimeout(() => ab.abort(), 100);
  await assert.rejects(p, /已停止/);
  assert.strictEqual(api.reqs.length, 1); assert.strictEqual(cliCalls().length, 0);
  // 逾時（timeoutSec）：這次改走 CLI
  cfg = cfgWith(['gpt']);
  api.setHandler(() => ({ hang: true }));
  const m = meeting();
  const r = await agents.callAgent('gpt', { prompt: 'p', cfg, model: 'gpt-6.2-sol', timeoutSec: 3, apiNote: transcript.apiNoter(m) });
  assert.strictEqual(r.via, 'cli');
  assert.match(notesOf(m)[0], /超過 3 秒沒有回應/);
});

test('7. 實作者有 key 時仍走 CLI', async () => {
  const cfg = cfgWith(['claude', 'gpt']);
  const wt = path.join(base.B, 'wt-api'); fs.mkdirSync(wt, { recursive: true });
  for (const id of ['claude', 'gpt']) {
    const r = await agents.implementWith(id, { prompt: '請實作', cfg, model: '', cwd: wt, perm: 'check', web: false, timeoutSec: 60 });
    assert.strictEqual(r.via, 'cli');
  }
  assert.strictEqual(api.reqs.length, 0);
  assert.deepStrictEqual(cliCalls().map(c => c.name), ['claude', 'codex']);
});

test('9. implementWith：不認得的權限等級一律當 check（fail-closed）', async () => {
  const cfg = cfgWith([]);
  const wt = path.join(base.B, 'wt-perm'); fs.mkdirSync(wt, { recursive: true });
  const argsOf = async (id, perm) => {
    clearCalls(base);
    await agents.implementWith(id, { prompt: '請實作', cfg, model: '', cwd: wt, perm, web: true, timeoutSec: 60 });
    return cliCalls().map(c => ({ args: c.args.map(a => a.replace(/codex-impl-\d+-[a-z0-9]+/, 'codex-impl-<TAG>')), stdin: c.stdin }));
  };
  for (const id of ['claude', 'gpt']) {
    const check = await argsOf(id, 'check');
    assert.ok(!JSON.stringify(check).includes('bypassPermissions') && !JSON.stringify(check).includes('danger-full-access'));
    for (const weird of ['weird', 'FULL', '__proto__', 'toString', undefined, null, 3, ['full']])
      assert.deepStrictEqual(await argsOf(id, weird), check, `${id} perm=${String(weird)} 沒有當成 check`);
    assert.notDeepStrictEqual(await argsOf(id, 'full'), check);
  }
  assert.throws(() => agents.implementWith('gemini', { perm: 'check' }), /不能當實作者/);
  assert.throws(() => agents.implementWith('__proto__', { perm: 'check' }), /不能當實作者/);
});

test('Gemini：api.gemini.key 失敗就照原本走 agy（提示一次、key 不會出現）', async () => {
  const cfg = cfgWith(['gemini']);
  const m = meeting();
  api.setHandler(() => ({ status: 400, body: { error: { message: `API key ${KEY} not valid` } } }));
  const r = await agents.callAgent('gemini', { prompt: '提示詞', cfg, model: 'gemini-4-neon-medium', apiNote: transcript.apiNoter(m) });
  assert.strictEqual(r.via, 'agy'); assert.strictEqual(r.text, '這是 Gemini 的發言。');
  assert.strictEqual(api.reqs.length, 1);
  assert.deepStrictEqual(cliCalls().map(c => c.name), ['agy']);
  assert.match(notesOf(m)[0], /^Gemini API 這次失敗（HTTP 400：API key \*\*\* not valid），改走 CLI$/);
  noKeyAnywhere('提示', m.events, m.chairNotes);
});

test('Gemini：api.gemini.key 遇到 500 → 只重試一次（2 個 POST、不換備用模型）→ 走 agy，提示每場一次', async () => {
  const cfg = cfgWith(['gemini'], { gemini: { fallbackModel: 'gemini-flash-x' } });
  const m = meeting();
  api.setHandler(() => ({ status: 500, body: { error: { message: 'busy' } } }));
  for (let i = 0; i < 2; i++) {
    const r = await agents.callAgent('gemini', { prompt: '提示詞', cfg, model: 'gemini-4-neon-medium', onNote: t => m.events.push({ type: 'note', text: t }), apiNote: transcript.apiNoter(m) });
    assert.strictEqual(r.via, 'agy');
  }
  assert.deepStrictEqual(api.reqs.map(r => `${r.method} ${r.path}`), Array(4).fill('POST /v1beta/models/gemini-pro-latest:generateContent'));
  assert.deepStrictEqual(cliCalls().map(c => c.name), ['agy', 'agy']);
  assert.deepStrictEqual(notesOf(m), ['Gemini API 這次失敗（HTTP 500：busy），改走 CLI']);
  // 看白板手繪（via = 'api'）又沒有 gemini.apiKey：失敗就把錯誤交給 meeting.js（它會退回 agy＋文字版白板）；cliOnly 時不再試 API
  cfgWith(['gemini']);
  api.setHandler(() => ({ status: 400, body: { error: { message: `bad ${KEY}` } } }));
  await assert.rejects(agents.callAgent('gemini', { prompt: 'p', cfg, images: [{ mime: 'image/png', data: PNG }], via: 'api' }), e => e.message === 'HTTP 400：bad ***');
  assert.strictEqual(api.reqs[0].body.contents[0].parts[0].inline_data.data, PNG.toString('base64'));
  const r = await agents.callAgent('gemini', { prompt: 'p', cfg, via: 'agy', cliOnly: true });
  assert.strictEqual(r.via, 'agy'); assert.strictEqual(api.reqs.length, 1);
});

test('baseUrl 只接受 https:// 或本機 http://，其他一律改用官方網址', async () => {
  const { safeBase, apiOf } = L('agents/api');
  for (const ok of ['https://api.example.com', 'https://proxy.example.com/anthropic/', 'http://127.0.0.1:8080', 'http://localhost:9', 'http://[::1]:3000', 'HTTP://LOCALHOST:1'])
    assert.ok(safeBase(ok), ok);
  for (const bad of ['http://api.example.com', 'http://127.0.0.1.evil.example', 'http://localhost.evil.example', 'http://10.0.0.1', 'ftp://localhost', 'file:///c:/x',
    'https://user:pw@api.example.com', 'https://api.example.com/?x=1', 'https://api.example.com/#x', 'javascript:alert(1)', 'not a url', 5, null])
    assert.strictEqual(safeBase(bad), '', String(bad));
  assert.strictEqual(apiOf({ api: { claude: { key: 'k', baseUrl: 'http://evil.example' } } }, 'claude').baseUrl, '');
  assert.strictEqual(apiOf({ api: { claude: { key: 'k', baseUrl: 'https://x.example/' } } }, 'claude').baseUrl, 'https://x.example');
});

test('逾時：整次 API 嘗試（含重試、pause_turn 續送）共用一個 timeoutSec 的期限', async () => {
  // 500 之後等 5 秒會超過期限：不等，直接改走 CLI
  let cfg = cfgWith(['claude']);
  api.setHandler(() => ({ status: 500, body: {} }));
  let t0 = Date.now();
  let r = await agents.callAgent('claude', { prompt: 'p', cfg, model: 'opus', timeoutSec: 3 });
  assert.strictEqual(r.via, 'cli'); assert.strictEqual(api.reqs.length, 1);
  assert.ok(Date.now() - t0 < 4500, `等了 ${Date.now() - t0} ms`);
  // pause_turn：第一次 2 秒後才回、續送那次不回應 → 總共約 3 秒就改走 CLI（不是每次各等 3 秒）
  cfg = cfgWith(['claude']);
  api.next(() => ({ status: 200, delay: 2000, body: { content: [{ type: 'text', text: 'a' }], stop_reason: 'pause_turn', usage: {} } }), () => ({ hang: true }));
  t0 = Date.now();
  r = await agents.callAgent('claude', { prompt: 'p', cfg, model: 'opus', timeoutSec: 3 });
  const ms = Date.now() - t0;
  assert.strictEqual(r.via, 'cli'); assert.strictEqual(api.reqs.length, 2);
  assert.ok(ms < 4500, `等了 ${ms} ms`);
});
