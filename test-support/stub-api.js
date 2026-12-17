// 假的官方 API 伺服器（Anthropic／OpenAI／Gemini）：在 127.0.0.1 的隨機埠，測試時把 api.<家>.baseUrl 指到這裡，絕不連到真的 API。
// 每個請求記下 { method, path, headers, body, closed }；回覆預設依路徑給固定內容，也可以用 next(fn) 排定接下來的回覆。
// 回覆：{ status, body, delay? }（delay：幾毫秒後才回）或 { hang: true }（不回應，讓呼叫端逾時或被中止）
'use strict';
const http = require('http');

const CHAIR_JSON = '{"next": [], "directive": {}, "consensus": 0.5, "open_issues": ["待解問題"], "stop": false, "reason": "API 測試"}';
const MEMORY_JSON = '{"decisions": ["API 決議"], "facts": [], "todos": []}';
// 依系統提示回不同的文字（主席／記憶整理要 JSON）
const textFor = (sys, who) => /^You are the chair/.test(sys || '') ? CHAIR_JSON : /^You extract durable notes/.test(sys || '') ? MEMORY_JSON : `${who} API 回覆`;

function defaultReply(r) {
  const b = r.body || {};
  if (r.method === 'GET' && r.path === '/v1/models') return { status: 200, body: { data: [{ id: 'stub-model' }] } };
  if (r.method === 'GET' && r.path.startsWith('/v1beta/models/')) return { status: 200, body: { displayName: 'Gemini (stub)' } };
  if (r.path === '/v1/messages') return { status: 200, body: { content: [{ type: 'thinking', thinking: '想一下' }, { type: 'text', text: textFor(b.system, 'Claude') }],
    stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } };
  if (r.path === '/v1/responses') return { status: 200, body: { output: [{ type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: textFor(b.instructions, 'GPT') }] }],
    usage: { input_tokens: 20, output_tokens: 6, input_tokens_details: { cached_tokens: 4 } } } };
  if (/:generateContent$/.test(r.path)) {
    const sys = b.system_instruction?.parts?.[0]?.text;
    return { status: 200, body: { candidates: [{ content: { parts: [{ text: textFor(sys, 'Gemini') }] } }],
      usageMetadata: { promptTokenCount: 11, cachedContentTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 4 } } };
  }
  return { status: 404, body: { error: { message: 'stub: unknown path' } } };
}

function stubApi() {
  const reqs = [], queue = [], waiters = new Set();
  let handler = defaultReply;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const rec = { method: req.method, path: req.url, headers: req.headers, body, raw, closed: false };
      reqs.push(rec);
      res.on('close', () => { if (!res.writableFinished) rec.closed = true; });
      for (const w of [...waiters]) w();
      const fn = queue.length ? queue.shift() : handler;
      const r = fn(rec) || defaultReply(rec);
      if (r.hang) return;
      const text = JSON.stringify(r.body ?? {});
      const send = () => { if (res.destroyed) return; res.writeHead(r.status || 200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }); res.end(text); };
      if (r.delay) setTimeout(send, r.delay); else send();
    });
  });
  const waitReq = (n, ms = 20000) => new Promise((resolve, reject) => {
    const check = () => { if (reqs.length >= n) { waiters.delete(check); clearTimeout(t); resolve(reqs[n - 1]); } };
    const t = setTimeout(() => { waiters.delete(check); reject(new Error(`等不到第 ${n} 個 API 請求`)); }, ms);
    waiters.add(check); check();
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}`;
    resolve({
      url, reqs, waitReq,
      next: (...fns) => queue.push(...fns),
      setHandler: fn => { handler = fn || defaultReply; },
      reset: () => { reqs.length = 0; queue.length = 0; handler = defaultReply; },
      close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }),
    });
  }));
}

module.exports = { stubApi, defaultReply, CHAIR_JSON, MEMORY_JSON };
