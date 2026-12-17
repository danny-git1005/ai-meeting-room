// Gemini：預設走 agy（Antigravity CLI，Google 訂閱登入）；也可改走 Google AI Studio API key（config.local.json 或環境變數 GEMINI_API_KEY）。
// 設定填了 api.gemini.key 時：先用這把 key 走 API（officialCall：只重試一次、不換備用模型），失敗再照原本的路徑（agy，以及它自己的 gemini.apiKey 備援）
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { WORKSPACE, geminiVia } = require('../config');
const { runCli } = require('../util');
const { sysOf, roleSys, agySettingsFile } = require('./system');
const { apiOf, postJson, checkGet, redact } = require('./api');

const agyPath = cfg => cfg.gemini.agyPath || path.join(process.env.LOCALAPPDATA || os.homedir(), 'agy', 'bin', 'agy.exe');
const geminiNoSearch = new Map();   // 模型 → 時間：Gemini 搜尋被拒（例如 key 沒有搜尋配額）後暫停嘗試
const API = 'https://generativelanguage.googleapis.com/v1beta/models/';

// via = 'agy'：走訂閱（agy，只能送文字）；失敗（沒安裝、沒登入、逾時、ERROR）且有 API key 就這次改走 API
// 走 API 時：Google 忙碌（503／429／500／504）自動重試；都失敗且有設 fallbackModel，就改用備用模型
// web = true：加上 Google 搜尋工具；被拒（key 沒有搜尋配額等）就這次改成不搜尋，30 分鐘內不再試
// model：走 agy 時是 --model；走 API 時只有設定本來就是 via: 'api' 才用它（看圖／agy 失敗改走 API 時用 gemini.model）
async function call(opts) {
  const a = opts.cliOnly ? null : apiOf(opts.cfg, 'gemini');
  if (a) {
    try { return { ...await officialCall(opts, a), via: 'api', api: true }; }
    catch (e) {
      if (opts.signal?.aborted) throw new Error('已停止');
      const why = redact(e.message, a.key).replace(/\s+/g, ' ').trim().slice(0, 120);
      // 為了看白板手繪改走 API（via = 'api'）、又沒有 gemini.apiKey：交給 meeting.js 照原本的方式退回 agy＋文字版白板（它會提示）
      if (opts.via === 'api' && !opts.cfg.gemini.apiKey) throw new Error(why);
      opts.apiNote?.('fail', `Gemini API 這次失敗（${why}），改走 CLI`);
    }
  }
  return callOrig(opts);
}
async function callOrig({ prompt, cfg, signal, model, onNote = () => {}, images = [], web = false, via = geminiVia(cfg), role }) {
  if (via === 'agy') {
    try { return { ...await geminiAgy(prompt, cfg, signal, web, model || cfg.gemini.agyModel, role), via: 'agy' }; }
    catch (e) {
      if (signal?.aborted || !cfg.gemini.apiKey) throw e;
      onNote(`Gemini 訂閱（agy）這次失敗（${String(e.message).slice(0, 100)}），改用 API key`);
    }
  }
  if (!cfg.gemini.apiKey) throw new Error('尚未設定 Gemini API key（見 README）');
  const main = geminiVia(cfg) === 'api' && model ? model : cfg.gemini.model;
  const models = [...new Set([main, cfg.gemini.fallbackModel].filter(Boolean))];
  const waits = [5, 15];   // 秒
  const once = (m, search) => geminiOnce(prompt, cfg, signal, m, images, search, role).then(r => ({ ...r, via: 'api' }));
  let lastErr;
  for (const model of models) {
    if (model !== models[0]) onNote(`Gemini ${models[0]} 一直忙碌，改用備用模型 ${model}`);
    for (let attempt = 0; attempt <= waits.length; attempt++) {
      try {
        if (!web || geminiNoSearch.get(model) > Date.now()) return await once(model, false);
        try { return await once(model, true); }
        catch (e) {
          if (![400, 403, 429].includes(e.status) || signal?.aborted) throw e;
          const r = await once(model, false);   // 不搜尋也失敗就照一般忙碌流程處理
          geminiNoSearch.set(model, Date.now() + 30 * 60e3);
          onNote(`Gemini 無法使用上網搜尋（${e.status}：${String(e.message).slice(0, 60)}），這次改成不搜尋；30 分鐘內不再嘗試`);
          return r;
        }
      } catch (e) {
        lastErr = e;
        if (!e.retryable || signal?.aborted) throw e;
        if (attempt < waits.length) {
          onNote(`Gemini 暫時忙碌（${e.status}），${waits[attempt]} 秒後重試（第 ${attempt + 1} 次）`);
          await new Promise((res, rej) => {
            const t = setTimeout(res, waits[attempt] * 1000);
            signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('已停止')); }, { once: true });
          });
        }
      }
    }
  }
  throw lastErr;
}

// Gemini 走訂閱：stdin 送一行 stream-json 使用者訊息（只能放文字，附圖會讓 agy 出錯），輸出 NDJSON，最後的 result 有回覆和用量
// noAgent：自訂 agent 找不到時（例如 agy 改版）退回不指定 agent、把系統提示接在訊息前面
async function geminiAgy(prompt, cfg, signal, web, model, role, noAgent = false) {
  const exe = agyPath(cfg);
  if (!fs.existsSync(exe)) throw new Error(`找不到 agy（${exe}）`);
  const sys = sysOf(role, web);
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    '--model', model, ...(noAgent ? [] : ['--agent', sys.agent]),
    '--settings', `"${agySettingsFile(web)}"`];
  const content = noAgent ? `${sys.text}\n\n${prompt}` : prompt;
  let out, err = null;
  try { ({ out } = await runCli(`"${exe}"`, args, JSON.stringify({ event: 'user', message: { content } }) + '\n', { timeoutSec: cfg.timeoutSec, signal })); }
  catch (e) { err = e; out = e.out || ''; }
  const evs = out.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const r = evs.find(x => x.event === 'result')?.result;
  const id = evs.find(x => x.conversation_id)?.conversation_id || r?.conversation_id;
  if (id) agyClean(exe, id, err ? 3000 : 0);   // 被砍掉的程序要等它真的結束才刪得掉
  if (err || r?.status !== 'SUCCESS') {
    const msg = r?.error ? String(r.error) : err ? err.message : r ? `agy 回傳 ${r.status}` : '無法解析 agy 回應：' + out.slice(0, 200);
    if (!noAgent && !signal?.aborted && /unknown agent/i.test(msg)) return geminiAgy(prompt, cfg, signal, web, model, role, true);
    throw err && !r?.error ? err : new Error(msg);
  }
  const text = String(r.response || '').trim();
  if (!text) throw new Error('Gemini（agy）回傳空白內容');
  // input_tokens 已含快取命中；output_tokens 已含 thinking_tokens（total = input + output），不要重複加
  const u = r.usage || {};
  return { text, model, usage: { input: u.input_tokens || 0, cached: u.cache_read_tokens || 0, output: u.output_tokens || 0 } };
}
// 每次呼叫 agy 都會存一份約 450KB 的對話：用完就刪（背景執行，失敗只記 log，不影響發言）
function agyClean(exe, id, delay = 0) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
  const done = e => {
    if (e) console.error('刪除 agy 對話失敗：', e.message);
    // clean 不會刪 brain/<id>（這次對話的逐字稿），一起刪掉
    fs.rm(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', id), { recursive: true, force: true }, () => {});
  };
  setTimeout(() => {
    try { execFile(exe, ['conversations', 'clean', '-y', id], { cwd: WORKSPACE, windowsHide: true, timeout: 60000 }, done); }
    catch (e) { done(e); }   // 例如 agyPath 指到 .cmd：execFile 會直接丟錯，不能讓伺服器掛掉
  }, delay);
}

// 走 API 呼叫一次（主席／記憶整理才帶 system_instruction）
async function geminiOnce(prompt, cfg, signal, model, images = [], web = false, role) {
  const url = `${API}${encodeURIComponent(model)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutSec * 1000);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(url, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.gemini.apiKey },
      body: JSON.stringify(geminiBody(prompt, images, web, role)),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.retryable = [429, 500, 503, 504].includes(res.status);
      throw err;
    }
    return geminiParse(data, model, web);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(signal?.aborted ? '已停止' : `超過 ${cfg.timeoutSec} 秒沒有回應`);
    throw e;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
// 送給 generateContent 的內容（主席／記憶整理才帶 system_instruction）
function geminiBody(prompt, images, web, role) {
  const sys = roleSys(role);
  return { ...(sys ? { system_instruction: { parts: [{ text: sys.text }] } } : {}), contents: [{ role: 'user', parts: [
    ...images.map(i => ({ inline_data: { mime_type: i.mime, data: i.data.toString('base64') } })), { text: prompt }] }],
    ...(web ? { tools: [{ google_search: {} }] } : {}) };
}
// generateContent 的回應 → { text, model, usage }（拿掉思考內容；有搜尋但內文沒附網址就補來源）
function geminiParse(data, model, web) {
  let text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini 回傳空白內容' + (data.candidates?.[0]?.finishReason ? `（${data.candidates[0].finishReason}）` : ''));
  // 有搜尋但內文沒附網址：補一行來源（最多 3 個）
  const srcs = (data.candidates[0].groundingMetadata?.groundingChunks || []).map(c => c.web).filter(w => w?.uri);
  // 檢查網址時先拿掉白板的 ```svg 區塊（裡面的 xmlns="http://www.w3.org/2000/svg" 不算來源）
  if (web && srcs.length && !/https?:\/\//.test(text.replace(/```svg[\s\S]*?(```|$)/gi, '')))
    text += '\n\n來源：' + srcs.slice(0, 3).map(w => w.title ? `${w.title} (${w.uri})` : w.uri).join('、');
  const u = data.usageMetadata || {};
  return { text, model, usage: { input: u.promptTokenCount || 0, cached: u.cachedContentTokenCount || 0,
                          output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } };
}

// ---------- api.gemini.key（官方 API 通道）：跟 Claude、GPT 一樣只重試一次（postJson）、不換備用模型、整次共用 timeoutSec 的期限 ----------
// 模型：api.gemini.model 有值時優先，否則照原本走 API 的規則。上網搜尋被拒（400／403）就這次不搜尋，30 分鐘內不再試（提示每場一次）
async function officialCall({ prompt, cfg, signal, model, images = [], web = false, role, apiNote }, a) {
  const main = a.model || (geminiVia(cfg) === 'api' && model ? model : cfg.gemini.model);
  const url = `${a.baseUrl ? `${a.baseUrl}/v1beta/models/` : API}${encodeURIComponent(main)}:generateContent`;
  const deadline = Date.now() + cfg.timeoutSec * 1000;
  const send = search => postJson(url, { headers: { 'Content-Type': 'application/json', 'x-goog-api-key': a.key },
    body: geminiBody(prompt, images, search, role), timeoutSec: cfg.timeoutSec, deadline, signal, key: a.key }).then(d => geminiParse(d, main, search));
  if (!web || geminiNoSearch.get(main) > Date.now()) return send(false);
  try { return await send(true); }
  catch (e) {
    if (![400, 403].includes(e.status) || signal?.aborted) throw e;
    const r = await send(false);
    geminiNoSearch.set(main, Date.now() + 30 * 60e3);
    apiNote?.('nosearch', `Gemini API 無法使用上網搜尋（${e.message.slice(0, 60)}），這次改成不搜尋；30 分鐘內不再嘗試`);
    return r;
  }
}

// 狀態檢查。走 agy 時只檢查能不能執行（--version），不真的問模型，不花訂閱額度；agy 不能用而且有 API key 就查 API 的模型
const statusCmd = cfg => {
  const agy = geminiVia(cfg) === 'agy' ? agyPath(cfg) : null;
  return { agy, cmd: agy && fs.existsSync(agy) ? `"${agy}" --version` : null };
};
async function status(cfg, agy, r) {
  if (r?.code === 0) return { ok: true, msg: `訂閱（agy，${cfg.gemini.agyModel}）`, tag: '訂閱' };
  if (!cfg.gemini.apiKey) return { ok: false, msg: agy ? `找不到或無法執行 agy（${agy}），也沒設定 API key` : '未設定 API key（見 README）' };
  let s;
  try {
    const res = await fetch(`${API}${encodeURIComponent(cfg.gemini.model)}`,
      { headers: { 'x-goog-api-key': cfg.gemini.apiKey }, signal: AbortSignal.timeout(10000) });
    const j = await res.json().catch(() => ({}));
    s = res.ok ? { ok: true, msg: j.displayName || cfg.gemini.model }
      : { ok: false, msg: res.status === 404 ? `找不到模型 ${cfg.gemini.model}` : (j.error?.message || `HTTP ${res.status}`) };
  } catch (e) { s = { ok: false, msg: '無法連線 Google：' + e.message }; }
  s.tag = 'API';
  if (agy) s.msg = `agy 無法使用，改走 API：${s.msg}`;
  return s;
}

// api.gemini.key 的狀態檢查（免費）：跟原本一樣查模型資訊
function apiStatus(a, cfg) {
  const model = a.model || cfg.gemini.model;
  return checkGet(`${a.baseUrl ? `${a.baseUrl}/v1beta/models/` : API}${encodeURIComponent(model)}`, { 'x-goog-api-key': a.key }, a.key);
}

module.exports = { call, status, statusCmd, apiStatus };
