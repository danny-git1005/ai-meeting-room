// 呼叫各家 AI 的統一入口。每一家一個模組（claude.js／gpt.js／gemini.js），各自負責參數組裝、通道（CLI／API）和用量解析：
//   call(opts)      → { text, usage: { input, cached, output }, model?, via, api? }   發言、總結、主席、記憶整理、審查
//   implement(opts) → { text, usage, model, via }                                    實作者在 worktree 裡改程式（只有 Claude、GPT，永遠走 CLI）
// 官方 API 通道：設定檔 api.<家>.key 有值時，call 先走 API（共用部分在 api.js），失敗這次改走 CLI；沒填 key 就跟以前完全一樣
'use strict';
const { loadConfig } = require('../config');
const { quick } = require('../util');
const { writeSystemFiles } = require('./system');
const { apiOf, mergeStatus } = require('./api');
const claude = require('./claude'), gpt = require('./gpt'), gemini = require('./gemini');

const AGENT_MODULES = { claude, gpt, gemini };
const hasCaller = id => typeof id === 'string' && Object.hasOwn(AGENT_MODULES, id);
const IMPL_PERMS = ['check', 'auto', 'full'];

// opts：{ prompt, cfg, signal, model, onNote, images, web, via, role, timeoutSec, apiNote, cliOnly }
//   role：undefined = 與會者、'chair' = 主席（只回 JSON）、'memory' = 會後整理記憶（只回 JSON）
//   timeoutSec：這次最多等幾秒（預設 cfg.timeoutSec；主席和記憶整理用 cfg.chair.timeoutSec）
//   via：只有 Gemini 用（'agy' 或 'api'，預設看設定）
//   apiNote(agent, kind, text)：官方 API 失敗改走 CLI 等提示（呼叫端決定每場只提示一次、記進逐字稿）
//   cliOnly：只有 Gemini 用（看白板手繪的 API 剛失敗、退回 agy 時不再試 api.gemini.key）
function callAgent(id, { timeoutSec, cfg, apiNote, ...opts }) {
  const c = timeoutSec != null && timeoutSec !== cfg.timeoutSec ? { ...cfg, timeoutSec } : cfg;
  return AGENT_MODULES[id].call({ ...opts, cfg: c, ...(apiNote ? { apiNote: (kind, text) => apiNote(id, kind, text) } : {}) });
}
// opts：{ prompt, cfg, signal, model, cwd（worktree）, perm（check／auto／full）, web, timeoutSec }
// 呼叫端已經驗證過 perm，這裡再擋一次（縱深防禦）：不認得的權限等級一律當最嚴格的 check（fail-closed）
function implementWith(id, opts) {
  if (!hasCaller(id) || !AGENT_MODULES[id].implement) throw new Error(`${id} 不能當實作者`);
  const perm = typeof opts.perm === 'string' && IMPL_PERMS.includes(opts.perm) ? opts.perm : 'check';
  return AGENT_MODULES[id].implement({ ...opts, perm });
}

// ---------- 狀態檢查 ----------
// 有填 api key 的那一家另外查一次免費的端點（5 秒逾時，跟 CLI 的檢查同時跑），結果併進狀態文字
async function checkStatus() {
  const cfg = loadConfig();
  const g = gemini.statusCmd(cfg);
  const api = (id, mod) => { const a = apiOf(cfg, id); return a ? mod.apiStatus(a, cfg) : null; };
  const [cl, cx, ag, acl, acx, aag] = await Promise.all([quick(claude.STATUS_CMD), quick(gpt.STATUS_CMD), g.cmd ? quick(g.cmd) : null,
    api('claude', claude), api('gpt', gpt), api('gemini', gemini)]);
  return { claude: mergeStatus(claude.status(cl), acl), gpt: mergeStatus(gpt.status(cx), acx), gemini: mergeStatus(await gemini.status(cfg, g.agy, ag), aag) };
}

// 啟動時寫好 CLI 要讀的系統提示檔和 agy 的自訂 agent
function init() { writeSystemFiles(); }

module.exports = { callAgent, implementWith, hasCaller, checkStatus, init, AGENT_IDS: Object.keys(AGENT_MODULES) };
