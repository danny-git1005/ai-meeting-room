// Claude：走 claude CLI（Claude 訂閱登入）；設定填了 api.claude.key 時，發言／主席／記憶整理（call）先走官方 API（Messages API），失敗再走 CLI。
// 實作（implement）永遠走 CLI（要用 CLI 的檔案和指令工具）
'use strict';
const { runCli } = require('../util');
const { sysOf, implSys } = require('./system');
const { apiOf, postJson, apiFirst, checkGet } = require('./api');

const WEB_TOOLS = '"WebSearch,WebFetch"';

// claude -p --output-format json 的結果（前面可能有警告文字）
function parseResult(out) {
  let j;
  try { j = JSON.parse(out.slice(out.indexOf('{'))); } catch { throw new Error('無法解析 Claude 回應：' + out.slice(0, 200)); }
  return j;
}
// input = 送進模型的總 token（含快取命中的部分），cached = 其中快取命中的部分。
// useModelUsage：modelUsage 比 usage 完整（有搜尋時 WebSearch 內部的呼叫、實作時多輪工具呼叫都只在 modelUsage 裡）
function usageOf(j, useModelUsage) {
  const mu = useModelUsage && j.modelUsage && Object.values(j.modelUsage);
  if (mu && mu.length) {
    const sum = k => mu.reduce((a, x) => a + (x[k] || 0), 0);
    return { input: sum('inputTokens') + sum('cacheCreationInputTokens') + sum('cacheReadInputTokens'), cached: sum('cacheReadInputTokens'), output: sum('outputTokens') };
  }
  const u = j.usage || {};
  return { input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), cached: u.cache_read_input_tokens || 0, output: u.output_tokens || 0 };
}
// 共通的尾巴：--setting-sources "" 不載入使用者設定與全域 CLAUDE.md（每次約省 1000 token）
const COMMON = ['--setting-sources', '""', '--disable-slash-commands', '--strict-mcp-config', '--no-session-persistence'];

// 發言（role：undefined = 與會者、'chair'、'memory'）。web = true：開放 WebSearch／WebFetch（-p 模式要用 --allowedTools 預先允許，否則會被拒）
async function call(opts) {
  const { cfg, model = cfg.claude.model } = opts, a = apiOf(cfg, 'claude');
  if (a) {
    const id = apiModel(model, a);
    if (!id) opts.apiNote?.('nomodel', `Claude API 無法對應模型「${model}」，也沒設定 api.claude.model，改走 CLI`);
    else {
      const r = await apiFirst('Claude', a, opts, () => callApi({ ...opts, model: id }, a));
      if (r) return r;
    }
  }
  return callCli(opts);
}
async function callCli({ prompt, cfg, signal, model = cfg.claude.model, images = [], web = false, role }) {
  const args = ['-p', '--system-prompt-file', `"${sysOf(role, web).file}"`,
    '--tools', web ? WEB_TOOLS : '""', ...(web ? ['--allowedTools', WEB_TOOLS] : []), ...COMMON];
  let input = prompt;
  if (images.length) {
    // 要附圖片：改用 stream-json 輸入（一行 JSON 的使用者訊息，內含 base64 圖片）
    args.push('--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose');
    input = JSON.stringify({ type: 'user', message: { role: 'user', content: [
      ...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data.toString('base64') } })),
      { type: 'text', text: prompt }] } }) + '\n';
  } else args.push('--output-format', 'json');
  if (model) args.push('--model', model);
  const { out } = await runCli('claude', args, input, { timeoutSec: cfg.timeoutSec, signal });
  let j;
  if (images.length) {
    j = out.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).find(l => l && l.type === 'result');
    if (!j) throw new Error('無法解析 Claude 回應：' + out.slice(0, 200));
  } else j = parseResult(out);
  if (j.is_error) throw new Error(j.result || 'Claude 回傳錯誤');
  return { text: String(j.result || '').trim(), usage: usageOf(j, web), via: 'cli' };
}

// ---------- 官方 API（Messages API） ----------
const API_IDS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };
const FALLBACK_IDS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);   // 被安全分類器拒答時，伺服器端自動改用備用模型
const MAX_CONTINUE = 3;   // stop_reason = pause_turn（伺服器端工具還沒跑完）時最多續送幾次
// CLI 的模型名稱 → API 的模型 id：opus／sonnet／haiku 對應，claude- 開頭照用，其他（無法對應）用 api.claude.model
function apiModel(model, a) {
  const pick = m => Object.hasOwn(API_IDS, m) ? API_IDS[m] : m.startsWith('claude-') ? m : '';
  return pick(String(model || '').trim()) || pick(a.model) || a.model || '';
}
async function callApi({ prompt, cfg, signal, model, images = [], web = false, role }, a) {
  const fb = FALLBACK_IDS.has(model);
  const headers = { 'x-api-key': a.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json',
    ...(fb ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}) };
  const messages = [{ role: 'user', content: [
    ...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data.toString('base64') } })),
    { type: 'text', text: prompt }] }];
  const url = `${a.baseUrl || 'https://api.anthropic.com'}/v1/messages`;
  const usage = { input: 0, cached: 0, output: 0 };
  const deadline = Date.now() + cfg.timeoutSec * 1000;   // 整次（含重試、pause_turn 續送）共用一個期限
  let text = '';
  for (let n = 0; ; n++) {
    const body = { model, max_tokens: 16000, system: sysOf(role, web).text, messages,
      ...(web ? { tools: [{ type: 'web_search_20260318', name: 'web_search' }] } : {}), ...(fb ? { fallbacks: 'default' } : {}) };
    const d = await postJson(url, { headers, body, timeoutSec: cfg.timeoutSec, deadline, signal, key: a.key });
    if (!Array.isArray(d.content)) throw new Error('回應格式不對');
    if (d.stop_reason === 'refusal') throw new Error('模型拒絕回答（refusal）');
    const u = usageOf(d, false);
    usage.input += u.input; usage.cached += u.cached; usage.output += u.output;
    text += d.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
    if (d.stop_reason !== 'pause_turn' || n >= MAX_CONTINUE) break;
    messages.push({ role: 'assistant', content: d.content });   // 把這次的回覆附回去，讓伺服器接著做完
  }
  text = text.trim();
  if (!text) throw new Error('回傳空白內容');
  return { text, usage, via: 'api', api: true };
}
// 狀態檢查（免費）：GET /v1/models
const apiStatus = a => checkGet(`${a.baseUrl || 'https://api.anthropic.com'}/v1/models`, { 'x-api-key': a.key, 'anthropic-version': '2023-06-01' }, a.key);

// 實作者在 worktree（cwd）裡工作。perm：check = 只改檔；auto = 每個動作由自動模式分類器把關；full = 不設限
async function implement({ prompt, cfg, signal, model, cwd, perm, web, timeoutSec }) {
  let args;
  if (perm === 'check') {
    // --restricted：檔案工具只能碰工作目錄、拿掉會執行程式的工具；--tools 只給讀寫檔，--permission-prompts none：其他要問的一律拒絕
    const tools = `"Read,Edit,Write,Glob,Grep${cfg.impl.allowCommands === true ? ',Bash' : ''}"`;
    args = ['-p', '--append-system-prompt-file', `"${implSys(perm).file}"`, '--restricted', '--tools', tools, '--allowedTools', tools,
      '--disallowedTools', cfg.impl.allowCommands === true ? '"WebFetch,WebSearch"' : '"Bash,WebFetch,WebSearch"',
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none'];
  } else {
    // auto：--permission-mode auto（每個動作由 Claude 的自動模式分類器判斷；不給 --allowedTools，Bash 才不會跳過分類器），
    //       --restricted 讓檔案工具只能碰工作目錄（--tools 有列 Bash 就不會被拿掉）
    // full：bypassPermissions（要另外加 --allow-dangerously-skip-permissions；--restricted 會拒絕這個模式，所以不加）
    const tools = `"Read,Edit,Write,Glob,Grep,Bash${web ? ',WebFetch,WebSearch' : ''}"`;
    args = ['-p', '--append-system-prompt-file', `"${implSys(perm).file}"`, ...(perm === 'auto' ? ['--restricted'] : []), '--tools', tools,
      ...(web ? [] : ['--disallowedTools', '"WebFetch,WebSearch"']),
      '--permission-mode', perm === 'auto' ? 'auto' : 'bypassPermissions', ...(perm === 'full' ? ['--allow-dangerously-skip-permissions'] : []),
      '--permission-prompts', 'none'];
  }
  args.push(...COMMON, '--output-format', 'json');
  if (model) args.push('--model', model);
  const { out } = await runCli('claude', args, prompt, { timeoutSec, signal, cwd });
  const j = parseResult(out);
  if (j.is_error) throw new Error(j.result || 'Claude 回傳錯誤');
  return { text: String(j.result || '').trim(), usage: usageOf(j, true), model, via: 'cli' };
}

// 狀態檢查：claude auth status 的輸出（quick() 的結果）
function status(r) {
  if (r.code === -1 || /not recognized|not found/i.test(r.s)) return { ok: false, msg: '找不到 claude CLI' };
  try {
    const j = JSON.parse(r.s.slice(r.s.indexOf('{')));
    return j.loggedIn ? { ok: true, msg: `已登入（${j.authMethod}）` } : { ok: false, msg: '未登入：在終端機執行 claude，輸入 /login' };
  } catch { return { ok: false, msg: '無法判斷登入狀態' }; }
}
const STATUS_CMD = 'claude auth status';

module.exports = { call, implement, status, STATUS_CMD, usageOf, apiStatus, apiModel };
