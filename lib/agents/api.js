// 官方 API 通道的共用部分：讀設定（api.claude／gpt／gemini）、送 HTTP、重試、逾時與停止、把 key 從錯誤訊息裡拿掉、狀態檢查。
// 只在設定檔填了 key 時才會用到；key 一律只放在 HTTP header，不讀任何環境變數（避免使用者在不知情下開始付費）
'use strict';

const RETRY_WAIT_SEC = 5;   // 429／5xx：等這麼久再試一次，還是失敗就這次改走 CLI

const str = v => typeof v === 'string' ? v.trim() : '';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// baseUrl（選填，測試 stub 用）：只接受 https://，或本機的 http://（127.0.0.1／localhost／[::1]），
// 不能帶帳密、查詢字串或 #。其他一律忽略、改用官方網址（不然設錯會把 key 用明文送到別的主機）
function safeBase(raw) {
  const b = str(raw).replace(/\/+$/, '');
  if (!b) return '';
  let u;
  try { u = new URL(b); } catch { return ''; }
  if (u.username || u.password || u.search || u.hash || /[\s?#]/.test(b)) return '';
  if (u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname.toLowerCase()))) return b;
  return '';
}
// 這一家的 API 設定：key 去掉空白後是空的就回傳 null（= 照舊走 CLI）
function apiOf(cfg, id) {
  const a = cfg && cfg.api && typeof cfg.api === 'object' && Object.hasOwn(cfg.api, id) ? cfg.api[id] : null;
  const key = str(a?.key);
  if (!key) return null;
  return { key, model: str(a.model), baseUrl: safeBase(a.baseUrl) };
}

// 把 key 從要顯示或記錄的文字裡拿掉（錯誤訊息可能帶著回應內容，或 fetch 對不合法 header 值的錯誤）
function redact(text, key) {
  let s = String(text ?? '');
  if (key) s = s.split(key).join('***');
  return s;
}
const short = (text, key, n = 160) => redact(text, key).replace(/\s+/g, ' ').trim().slice(0, n);

const timeoutErr = sec => new Error(`超過 ${sec} 秒沒有回應`);
// 送一次 JSON 請求：deadline（整次 API 嘗試共用的期限，ms 時間戳）到了就逾時，沒給就是 timeoutSec 秒；
// signal（停止會議／Esc）會中止 fetch。回傳 { status, ok, data }
async function fetchJson(url, { method = 'POST', headers, body, timeoutSec, deadline, signal, key }) {
  const ms = deadline ? deadline - Date.now() : timeoutSec * 1000;
  if (signal?.aborted) throw new Error('已停止');
  if (ms <= 0) throw timeoutErr(timeoutSec);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort(); else signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(url, { method, headers, signal: ctrl.signal, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const data = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, data };
  } catch (e) {
    if (signal?.aborted) throw new Error('已停止');
    if (ctrl.signal.aborted) throw timeoutErr(timeoutSec);
    throw new Error(short(`無法連線：${e.cause?.message || e.message}`, key));
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
function httpError(r, key) {
  const d = r.data, msg = d?.error?.message || (typeof d?.error === 'string' ? d.error : '') || d?.message || '';
  const e = new Error(short(`HTTP ${r.status}${msg ? `：${msg}` : ''}`, key));
  e.status = r.status;
  return e;
}
const waitSec = (sec, signal) => new Promise((res, rej) => {
  if (signal?.aborted) return rej(new Error('已停止'));
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); res(); }, sec * 1000);
  const stop = () => { clearTimeout(t); rej(new Error('已停止')); };
  signal?.addEventListener('abort', stop, { once: true });
});
// POST，429／5xx 等 5 秒再試一次；不成功就丟錯（呼叫端改走 CLI）。opts.deadline：等待和重試也算在期限裡
async function postJson(url, opts) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetchJson(url, opts);
    if (r.ok) {
      if (!r.data || typeof r.data !== 'object') throw new Error('回應格式不對');
      return r.data;
    }
    if (attempt === 0 && (r.status === 429 || r.status >= 500)) {
      if (opts.deadline && Date.now() + RETRY_WAIT_SEC * 1000 >= opts.deadline) throw timeoutErr(opts.timeoutSec);   // 等完就超過期限：直接改走 CLI
      await waitSec(RETRY_WAIT_SEC, opts.signal);
      continue;
    }
    throw httpError(r, opts.key);
  }
}

// 先走 API；失敗（不是被停止）就提示（每場每家一次，由呼叫端的 apiNote 決定）並回傳 null，呼叫端改走 CLI
async function apiFirst(name, a, { signal, apiNote }, run) {
  try { return await run(); }
  catch (e) {
    if (signal?.aborted) throw new Error('已停止');
    apiNote?.('fail', `${name} API 這次失敗（${short(e.message, a.key, 120)}），改走 CLI`);
    return null;
  }
}

// 狀態檢查：只打免費的端點（列模型），5 秒逾時，不丟錯。回傳 { ok, msg }
async function checkGet(url, headers, key) {
  try {
    const r = await fetchJson(url, { method: 'GET', headers, timeoutSec: 5, key });
    return r.ok ? { ok: true, msg: '可用' } : { ok: false, msg: httpError(r, key).message };
  } catch (e) { return { ok: false, msg: short(e.message, key) }; }
}
// 把 API 的檢查結果併進 CLI 的狀態（側欄顯示「就緒（API）」或「API 無法使用，會改走 CLI」）
function mergeStatus(cli, api) {
  if (!api) return cli;
  if (api.ok) return { ok: true, msg: `官方 API ${api.msg}；CLI：${cli.msg}`, tag: 'API', via: 'api' };
  return { ...cli, msg: `API 無法使用，會改走 CLI（${api.msg}）；CLI：${cli.msg}`, tag: 'API 無法使用，會改走 CLI', via: 'cli' };
}

module.exports = { apiOf, safeBase, redact, fetchJson, postJson, apiFirst, checkGet, mergeStatus, RETRY_WAIT_SEC };
