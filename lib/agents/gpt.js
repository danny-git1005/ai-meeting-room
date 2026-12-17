// GPT：走 codex CLI（ChatGPT 訂閱登入）；設定填了 api.gpt.key 時，發言／主席／記憶整理（call）先走官方 API（Responses API），失敗再走 CLI。
// 實作（implement）永遠走 CLI
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { TMP, WORKSPACE } = require('../config');
const { runCli, killTree } = require('../util');
const { sysOf, implSys } = require('./system');
const { apiOf, postJson, apiFirst, checkGet } = require('./api');

// 精簡模式：關掉開會用不到的 codex 內建功能並換成短指令，每次輸入約從 18k 降到 5k token
const CODEX_DISABLE = ['plugins', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation',
  'multi_agent', 'goals', 'skill_search', 'tool_suggest', 'view_image', 'sleep_tool', 'shell_tool', 'unified_exec',
  'in_app_browser', 'hooks', 'skill_mcp_dependency_install', 'workspace_dependencies', 'remote_plugin', 'plugin_sharing'];
// codex 實作時要用 shell 和 apply_patch（不套用精簡模式的 --disable 清單），只關掉外掛、連線、瀏覽器、電腦操作、畫圖等
const IMPL_CODEX_DISABLE = ['plugins', 'apps', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use', 'image_generation',
  'remote_plugin', 'plugin_sharing', 'tool_suggest', 'skill_search', 'skill_mcp_dependency_install', 'hooks', 'multi_agent', 'goals'];

const tagOf = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
// codex exec --json 的 turn.completed 事件裡的用量。sum = false：只取最後一次（發言只有一輪）；true：每一輪加總（實作會跑很多輪）
function usageOf(out, sum) {
  let usage = { input: 0, cached: 0, output: 0 };
  for (const line of out.split('\n')) {
    if (!line.includes('turn.completed')) continue;
    try {
      const u = JSON.parse(line).usage || {};
      if (sum) { usage.input += u.input_tokens || 0; usage.cached += u.cached_input_tokens || 0; usage.output += u.output_tokens || 0; }
      else usage = { input: u.input_tokens || 0, cached: u.cached_input_tokens || 0, output: u.output_tokens || 0 };
    } catch {}
  }
  return usage;
}

async function call(opts) {
  const { cfg, model = cfg.gpt.model } = opts, a = apiOf(cfg, 'gpt');
  if (a) {
    const id = String(model || '').trim() || a.model;   // 選「預設」（空字串）時用 api.gpt.model
    if (!id) opts.apiNote?.('nomodel', 'GPT API 沒設定模型，改走 CLI');
    else {
      const r = await apiFirst('GPT', a, opts, () => callApi({ ...opts, model: id }, a, !String(model || '').trim()));
      if (r) return r;
    }
  }
  return callCli(opts);
}
async function callCli({ prompt, cfg, signal, model = cfg.gpt.model, images = [], web = false, role }) {
  const tag = tagOf();
  const outFile = path.join(TMP, `codex-${tag}.txt`);
  const imgFiles = images.map((img, i) => { const p = path.join(TMP, `codex-${tag}-${i}.png`); fs.writeFileSync(p, img.data); return p; });
  const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only',
    '--color', 'never'];
  for (const p of imgFiles) args.push('-i', `"${p}"`);
  args.push('--json', '-o', `"${outFile}"`);
  if (cfg.gpt.lean !== false) {
    for (const f of CODEX_DISABLE) args.push('--disable', f);
    args.push('-c', `"model_instructions_file='${sysOf(role, web).file}'"`, '-c', `web_search=${web ? 'live' : 'disabled'}`);
  } else if (web) args.push('-c', 'web_search=live');
  if (model) args.push('-m', model);   // 空字串 = codex 預設模型（~/.codex/config.toml）
  args.push('-');
  try {
    const { out } = await runCli('codex', args, prompt, { timeoutSec: cfg.timeoutSec, signal });
    return { text: fs.readFileSync(outFile, 'utf8').trim(), usage: usageOf(out, false), via: 'cli' };
  } finally { for (const p of [outFile, ...imgFiles]) fs.rm(p, { force: true }, () => {}); }
}

// ---------- 官方 API（Responses API） ----------
// 回應格式可能隨時間變動，解析集中在這裡、盡量寬鬆：output[] 裡 type = message 的 content[] 中 type = output_text 的 text；
// 沒有的話用頂層字串 output_text。拿不到文字（或 status = failed、有 error）就當失敗，呼叫端改走 CLI
function parseResponse(d) {
  if (!d || typeof d !== 'object' || d.error || d.status === 'failed') throw new Error(d?.error?.message ? String(d.error.message) : '回應格式不對');
  let text = '';
  for (const o of Array.isArray(d.output) ? d.output : [])
    if (o && o.type === 'message' && Array.isArray(o.content))
      for (const c of o.content) if (c && c.type === 'output_text' && typeof c.text === 'string') text += c.text;
  if (!text.trim() && typeof d.output_text === 'string') text = d.output_text;
  text = text.trim();
  if (!text) throw new Error('回應裡沒有文字');
  const u = d.usage || {};
  return { text, usage: { input: u.input_tokens || 0, cached: u.input_tokens_details?.cached_tokens || 0, output: u.output_tokens || 0 } };
}
// usedDefault：與會者選「預設」時回傳實際用的模型（顯示在發言旁）
async function callApi({ prompt, cfg, signal, model, images = [], web = false, role }, a, usedDefault) {
  const body = { model, instructions: sysOf(role, web).text, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt },
    ...images.map(i => ({ type: 'input_image', image_url: `data:${i.mime};base64,${i.data.toString('base64')}` }))] }],
    ...(web ? { tools: [{ type: 'web_search' }] } : {}) };
  const d = await postJson(`${a.baseUrl || 'https://api.openai.com'}/v1/responses`,
    { headers: { Authorization: `Bearer ${a.key}`, 'Content-Type': 'application/json' }, body, timeoutSec: cfg.timeoutSec, deadline: Date.now() + cfg.timeoutSec * 1000, signal, key: a.key });
  return { ...parseResponse(d), ...(usedDefault ? { model } : {}), via: 'api', api: true };
}
// 狀態檢查（免費）：GET /v1/models
const apiStatus = a => checkGet(`${a.baseUrl || 'https://api.openai.com'}/v1/models`, { Authorization: `Bearer ${a.key}` }, a.key);

// codex 會載入使用者設定的 MCP 伺服器（-c mcp_servers={} 沒用），要逐一 -c mcp_servers.<名稱>.enabled=false；
// 名稱從 codex mcp list --json 取得，成功的結果快取 5 分鐘；讀不到就照常執行、記 log
let mcpCache = null;
function codexMcpNames() {
  if (mcpCache && Date.now() - mcpCache.at < 300000) return Promise.resolve(mcpCache.names);
  return new Promise(resolve => {
    let out = '', done = false;
    const fin = names => { if (done) return; done = true; clearTimeout(t); resolve(names); };
    const fail = msg => { console.error('讀取 codex MCP 伺服器清單失敗（照常執行）：', msg); fin([]); };
    // 跟實作時一樣關掉外掛等功能再列：外掛帶進來的伺服器（例如 cua_repl）不在 config.toml 裡，對它們 -c 會讓 codex 無法啟動
    const c = spawn(`codex mcp list --json ${IMPL_CODEX_DISABLE.map(f => `-c features.${f}=false`).join(' ')}`, { cwd: WORKSPACE, shell: true, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
    const t = setTimeout(() => { killTree(c); fail('逾時'); }, 30000);
    c.stdout.on('data', d => out += d.toString('utf8'));
    c.stderr.on('data', () => {});
    c.on('error', e => fail(e.message));
    c.on('close', code => {
      try {
        const j = JSON.parse(out.slice(out.indexOf('[')));
        if (!Array.isArray(j)) throw new Error('格式不對');
        // 已經停用的不用再關（對不在 config.toml 裡的名稱 -c 只會產生缺 transport 的設定，codex 直接無法啟動）
        const names = [...new Set(j.filter(x => x?.enabled !== false).map(x => String(x?.name ?? '')).filter(n => /^[\w-]+$/.test(n)))];
        mcpCache = { at: Date.now(), names };
        fin(names);
      } catch (e) { fail(`結束代碼 ${code}，${e.message}`); }
    });
    c.stdin.on('error', () => {}); c.stdin.end();
  });
}

// 實作：check = workspace-write 沙盒（只能寫工作區和暫存），網路關閉；auto = 同一個沙盒但可以連網；full = 不用沙盒（danger-full-access）。
// 都不需要核准；只有 auto／full 且這場允許上網時才開網路搜尋。codex 讀檔也靠 shell，所以 check 等級不能關掉 shell，只能靠沙盒限制
async function implement({ prompt, signal, model, cwd, perm, web, timeoutSec }) {
  const outFile = path.join(TMP, `codex-impl-${tagOf()}.txt`);
  const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', perm === 'full' ? 'danger-full-access' : 'workspace-write', '--color', 'never',
    '-C', `"${cwd}"`, '--json', '-o', `"${outFile}"`];
  for (const f of IMPL_CODEX_DISABLE) args.push('--disable', f);
  args.push('-c', `web_search=${perm !== 'check' && web ? 'live' : 'disabled'}`);
  if (perm !== 'full') args.push('-c', `sandbox_workspace_write.network_access=${perm === 'auto'}`);
  args.push('-c', 'approval_policy=never');
  for (const s of await codexMcpNames()) args.push('-c', `mcp_servers.${s}.enabled=false`);   // 使用者設定的 MCP 伺服器全部關掉
  if (model) args.push('-m', model);
  args.push('-');
  try {
    // codex 沒有「附加系統提示」的參數：實作者的系統提示接在訊息前面
    const { out } = await runCli('codex', args, implSys(perm).text + '\n\n' + prompt, { timeoutSec, signal, cwd });
    let text = '';
    try { text = fs.readFileSync(outFile, 'utf8').trim(); } catch {}
    return { text, usage: usageOf(out, true), model, via: 'cli' };
  } finally { fs.rm(outFile, { force: true }, () => {}); }
}

function status(r) {
  if (r.code === -1 || /not recognized|not found/i.test(r.s)) return { ok: false, msg: '找不到 codex CLI' };
  return /logged in/i.test(r.s) && !/not logged in/i.test(r.s) ? { ok: true, msg: r.s.trim().split('\n').pop() } : { ok: false, msg: '未登入：在終端機執行 codex login' };
}
const STATUS_CMD = 'codex login status';

module.exports = { call, implement, status, STATUS_CMD, apiStatus, parseResponse };
