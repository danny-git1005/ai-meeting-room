// 送給三家 CLI（和 Gemini API）的參數、stdin、工作目錄，以及解析回來的結果：跟重構前錄下的 golden 逐字比對。
// CLI 都是假的（helpers/stub-cli.js 記錄每次呼叫）；Gemini API 用假的 fetch，不會連到 Google。
'use strict';
const { test, after } = require('node:test');
const fs = require('fs'), path = require('path');
const { setup, makeMeeting } = require('../test-support/setup');
const { readCalls, clearCalls, writeConfig } = require('../test-support/env');
const { makeNormalizer } = require('../test-support/normalize');
const { checkGolden } = require('../test-support/golden');

const { base, S, done } = setup('cli');
const N = makeNormalizer(base);
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; done(); });

// 1×1 的 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const IMG = [{ mime: 'image/png', data: PNG }];

let fetches = [], replies = [];
globalThis.fetch = async (url, opts = {}) => {
  fetches.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
  const r = replies.length ? replies.shift() : okReply('Gemini API 回覆');
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.data };
};
const okReply = (text, extra = {}) => ({ status: 200, data: { candidates: [{ content: { parts: [{ text: '（思考）', thought: true }, { text }] }, ...extra }],
  usageMetadata: { promptTokenCount: 11, cachedContentTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 4 } } });

async function record(name, fn, { env = {}, cfg = null, reply = [] } = {}) {
  if (cfg) writeConfig(base, cfg); else writeConfig(base);
  clearCalls(base); fetches = []; replies = [...reply];
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const notes = [];
  let result, error;
  try { result = await fn(t => notes.push(t)); } catch (e) { error = e.message; }
  finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  const calls = readCalls(base).map(c => ({ name: c.name, args: c.args, stdin: c.stdin, cwd: c.cwd }));
  if (name.startsWith('status')) calls.sort((a, b) => a.name.localeCompare(b.name));
  return N.walk({ case: name, calls, fetches, notes, ...(error !== undefined ? { error } : { result }) });
}

const cfgOf = over => { writeConfig(base, over); return S.loadConfig(); };
const C = (agent, ...a) => S.CALLERS[agent](...a);

function implMeeting(implementer, perm, over = {}) {
  const wt = path.join(base.B, `wt-${implementer}`);
  fs.mkdirSync(wt, { recursive: true });
  const m = makeMeeting(base, { participants: ['claude', 'gpt'], impl: { implementer, perm, worktree: wt, branch: 'ai-meeting/x' }, ...over });
  if (perm === undefined) delete m.impl.perm;
  return m;
}

test('送給 CLI／API 的參數與 stdin 跟重構前一樣', async () => {
  const out = [];
  const cfg = () => S.loadConfig();
  const api = { gemini: { via: 'api', apiKey: 'test-key', model: 'gemini-pro-latest', fallbackModel: 'gemini-flash-x' } };
  const withKey = { gemini: { apiKey: 'test-key' } };
  const push = async (...a) => out.push(await record(...a));

  // ---- Claude ----
  await push('claude 一般發言', n => C('claude', '提示詞 A', cfg(), undefined, 'opus', n));
  await push('claude 沒指定模型（用設定的預設）', n => C('claude', '提示詞 B', cfg(), undefined, undefined, n));
  await push('claude 模型空字串', n => C('claude', '提示詞', cfg(), undefined, '', n));
  await push('claude 上網搜尋', n => C('claude', '提示詞 web', cfg(), undefined, 'sonnet', n, [], true));
  await push('claude 附圖', n => C('claude', '提示詞 img', cfg(), undefined, 'opus', n, IMG, false));
  await push('claude 附圖＋上網', n => C('claude', '提示詞 img web', cfg(), undefined, 'opus', n, IMG, true));
  await push('claude 主席', n => C('claude', '主席提示詞', { ...cfg(), timeoutSec: 30, sysRole: 'chair' }, undefined, 'haiku', n, [], false));
  await push('claude 記憶整理', n => C('claude', '記憶提示詞', { ...cfg(), timeoutSec: 30, sysRole: 'memory' }, undefined, 'haiku', n, [], false));
  await push('claude 不認得的 sysRole', n => C('claude', '提示詞', { ...cfg(), sysRole: 'toString' }, undefined, 'opus', n, [], false));

  // ---- GPT（codex） ----
  await push('gpt 一般發言（預設模型）', n => C('gpt', '提示詞 G', cfg(), undefined, '', n));
  await push('gpt 指定模型＋上網', n => C('gpt', '提示詞 G web', cfg(), undefined, 'gpt-6.2-sol', n, [], true));
  await push('gpt 附圖', n => C('gpt', '提示詞 G img', cfg(), undefined, '', n, [...IMG, ...IMG], false));
  await push('gpt 關掉精簡模式', n => C('gpt', '提示詞', cfgOf({ gpt: { lean: false } }), undefined, '', n), { cfg: { gpt: { lean: false } } });
  await push('gpt 關掉精簡模式＋上網', n => C('gpt', '提示詞', cfgOf({ gpt: { lean: false } }), undefined, '', n, [], true), { cfg: { gpt: { lean: false } } });
  await push('gpt 主席', n => C('gpt', '主席提示詞', { ...cfg(), timeoutSec: 30, sysRole: 'chair' }, undefined, '', n, [], false));
  await push('gpt 記憶整理', n => C('gpt', '記憶提示詞', { ...cfg(), timeoutSec: 30, sysRole: 'memory' }, undefined, '', n, [], false));
  await push('gpt 沒指定模型（undefined）', n => C('gpt', '提示詞', cfgOf({ gpt: { model: 'gpt-6-luna' } }), undefined, undefined, n), { cfg: { gpt: { model: 'gpt-6-luna' } } });

  // ---- Gemini：agy（訂閱） ----
  await push('gemini agy 一般發言', n => C('gemini', '提示詞 M', cfg(), undefined, undefined, n));
  await push('gemini agy 指定模型＋上網', n => C('gemini', '提示詞 M web', cfg(), undefined, 'gemini-4-neon-high', n, [], true));
  await push('gemini agy 主席', n => C('gemini', '主席提示詞', { ...cfg(), timeoutSec: 30, sysRole: 'chair' }, undefined, 'gemini-4-neon-low', n, [], false));
  await push('gemini agy 記憶整理', n => C('gemini', '記憶提示詞', { ...cfg(), timeoutSec: 30, sysRole: 'memory' }, undefined, 'gemini-4-neon-low', n, [], false));
  await push('gemini agy 找不到自訂 agent → 系統提示接在訊息前面', n => C('gemini', '提示詞', cfg(), undefined, undefined, n, [], true), { env: { STUB_AGY_UNKNOWN_AGENT: '1' } });
  await push('gemini agy 主席找不到自訂 agent', n => C('gemini', '主席', { ...cfg(), sysRole: 'chair' }, undefined, 'gemini-4-neon-low', n), { env: { STUB_AGY_UNKNOWN_AGENT: '1' } });
  await push('gemini agy 失敗、沒有 API key', n => C('gemini', '提示詞', cfg(), undefined, undefined, n), { env: { STUB_AGY_FAIL: '1' } });
  await push('gemini agy 失敗 → 改走 API', n => C('gemini', '提示詞', cfgOf(withKey), undefined, 'gemini-4-neon-high', n), { env: { STUB_AGY_FAIL: '1' }, cfg: withKey });
  await push('gemini agy 找不到 agy', n => C('gemini', '提示詞', cfgOf({ gemini: { agyPath: path.join(base.B, 'nope.exe') } }), undefined, undefined, n), { cfg: { gemini: { agyPath: path.join(base.B, 'nope.exe') } } });

  // ---- Gemini：API ----
  await push('gemini api 一般發言', n => C('gemini', '提示詞 API', cfgOf(api), undefined, 'gemini-pro-latest', n), { cfg: api });
  await push('gemini api 指定備用模型', n => C('gemini', '提示詞', cfgOf(api), undefined, 'gemini-flash-x', n), { cfg: api });
  await push('gemini 看圖改走 API（設定是 agy）', n => C('gemini', '提示詞 img', cfgOf(withKey), undefined, 'gemini-4-neon-high', n, IMG, false, 'api'), { cfg: withKey });
  await push('gemini api 上網＋補來源', n => C('gemini', '提示詞 web', cfgOf(api), undefined, 'gemini-pro-latest', n, [], true),
    { cfg: api, reply: [okReply('沒有網址的回覆 ```svg\n<svg xmlns="http://www.w3.org/2000/svg"></svg>\n```', { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://a.example', title: 'A' } }, { web: { uri: 'https://b.example' } }, {}] } })] });
  await push('gemini api 上網被拒（403）→ 這次不搜尋', n => C('gemini', '提示詞', cfgOf(api), undefined, 'gm-403', n, [], true),
    { cfg: api, reply: [{ status: 403, data: { error: { message: 'search not allowed' } } }, okReply('不搜尋的回覆')] });
  await push('gemini api 上網被拒之後 30 分鐘內不再試', n => C('gemini', '提示詞', cfgOf(api), undefined, 'gm-403', n, [], true), { cfg: api });
  await push('gemini api 主席（system_instruction）', n => C('gemini', '主席提示詞', { ...cfgOf(api), sysRole: 'chair', timeoutSec: 30 }, undefined, 'gemini-pro-latest', n), { cfg: api });
  await push('gemini api 400 錯誤', n => C('gemini', '提示詞', cfgOf(api), undefined, 'gemini-pro-latest', n), { cfg: api, reply: [{ status: 400, data: { error: { message: 'bad request' } } }] });
  await push('gemini api 空白回覆', n => C('gemini', '提示詞', cfgOf(api), undefined, 'gemini-pro-latest', n), { cfg: api, reply: [{ status: 200, data: { candidates: [{ content: { parts: [{ text: 'x', thought: true }] }, finishReason: 'SAFETY' }] } }] });
  await push('gemini api 沒有 key', n => C('gemini', '提示詞', cfgOf({ gemini: { via: 'api' } }), undefined, 'gemini-pro-latest', n), { cfg: { gemini: { via: 'api' } } });

  // ---- 實作者 ----
  for (const [who, perm, web, over] of [['claude', 'check', false], ['claude', 'check', false, { impl: { allowCommands: true } }], ['claude', 'auto', false], ['claude', 'auto', true],
    ['claude', 'full', false], ['claude', 'full', true], ['claude', undefined, false], ['gpt', 'check', true], ['gpt', 'auto', false], ['gpt', 'auto', true], ['gpt', 'full', true], ['gpt', undefined, false]]) {
    await push(`實作 ${who} perm=${perm} web=${web}${over ? ' ' + JSON.stringify(over) : ''}`, () => S.implCall(implMeeting(who, perm, { web }), '請照方案實作。'), { cfg: over || null });
  }
  await push('實作 gpt 指定模型', () => S.implCall(implMeeting('gpt', 'auto', { models: { claude: 'opus', gpt: 'gpt-6.2-sol', gemini: '' } }), '請實作'));
  await push('實作 claude 模型不在清單（退回預設）', () => S.implCall(implMeeting('claude', 'check', { models: { claude: 'not-in-list', gpt: '' } }), '請實作'));

  // ---- 狀態檢查 ----
  await push('status agy', () => S.checkStatus());
  await push('status api', () => S.checkStatus(), { cfg: api, reply: [{ status: 200, data: { displayName: 'Gemini Pro (stub)' } }] });
  await push('status api 404', () => S.checkStatus(), { cfg: api, reply: [{ status: 404, data: {} }] });
  await push('status 找不到 agy、沒有 key', () => S.checkStatus(), { cfg: { gemini: { agyPath: path.join(base.B, 'nope.exe') } } });

  checkGolden('cli-calls', out);
});
