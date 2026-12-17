// ---------- 實作模式的資料（純函式）：常數、從紀錄讀回時的驗證、給網頁和逐字稿看的格式 ----------
// 流程本身（git、實作、審查、檢查、採用／放棄）在 impl.js
'use strict';
const fs = require('fs');
const path = require('path');
const { AGENTS, WORKTREES } = require('./config');

const IMPLEMENTERS = ['claude', 'gpt'];        // Gemini（agy）的工具沒辦法完全限制，不當實作者（可以審查）
const IMPL_DIFF_MAX = 60000;                   // 送給審查者的 diff 上限（字元）
const IMPL_DIFF_SHOW = 300000;                 // 網頁顯示的 diff 上限
const IMPL_PHASES = { impl: '實作', review: '審查', fix: '修正', revise: '依主持人要求修改', check: '檢查', checkfix: '依檢查結果修正' };
// 權限等級：check = 只改檔（Claude 不能執行指令；codex 在沙盒裡、不能上網），檢查指令由我們執行；
// auto = 可以執行指令（Claude 用自動模式分類器把關；codex 沙盒內可連網）；full = 不設限（Claude 跳過權限檢查；codex 不用沙盒）
// 舊紀錄沒有 perm：照 check 的方式跑，提示詞也跟以前一模一樣
const IMPL_PERMS = { check: '🔒 只跑檢查', auto: '🛡️ 自動把關', full: '🔓 完全自由' };
const IMPL_GOAL_MAX = 4000, IMPL_CHECK_MAX = 500, IMPL_CHECK_OUT = 8000;
const IMPL_STATUS = { planned: '還沒開始實作', awaiting: '等主持人核准方案', working: '實作中', pending: '等主持人決定', adopted: '已採用（已合併）', discarded: '已放棄' };
const IMPL_PLAN_MAX = 60000;
// 不認得的權限等級（或舊紀錄沒有）一律當最嚴格的 check（fail-closed）
const permOf = im => Object.hasOwn(IMPL_PERMS, im.perm) ? im.perm : 'check';

const isSha = s => typeof s === 'string' && /^[0-9a-f]{40,64}$/.test(s);
const short = s => String(s || '').slice(0, 7);
const tipOf = im => im.commits.length ? im.commits[im.commits.length - 1].sha : null;
const num = v => Number.isFinite(Number(v)) ? Number(v) : 0;
const samePath = (a, b) => !!a && !!b && path.relative(path.resolve(a), path.resolve(b)) === '';

// 分支／工作區名稱一律從會議 id 推導（只留英數字、_、-，開頭是英數字），撞名時加 -2、-3…
const safeName = id => String(id).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60).replace(/^[_-]+|[_-]+$/g, '') || 'meeting';
const BRANCH_RE = /^ai-meeting\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const branchOk = (id, b) => typeof b === 'string' && BRANCH_RE.test(b) && (b === `ai-meeting/${safeName(id)}` || new RegExp(`^ai-meeting/${safeName(id)}-\\d{1,2}$`).test(b));
const worktreeFor = b => path.join(WORKTREES, b.slice('ai-meeting/'.length));

// 從 .json 讀回的實作狀態再檢查一次：分支要跟會議 id 推導出來的一樣、工作區要在 data/worktrees/ 底下對應的位置，
// 不符合就當作沒有（不會拿竄改過的紀錄去動別的分支或資料夾）；repo 本身在每次執行 git 動作前另外用 verifyImpl 檢查
function cleanImpl(x, id) {
  if (!x || typeof x !== 'object' || typeof x.repo !== 'string' || !path.isAbsolute(x.repo) || !IMPLEMENTERS.includes(x.implementer)) return null;
  const branch = branchOk(id, x.branch) ? x.branch : '';
  const wt = branch && typeof x.worktree === 'string' && samePath(x.worktree, worktreeFor(branch)) ? worktreeFor(branch) : '';
  const st = x.stat && typeof x.stat === 'object' ? x.stat : null;
  const n = v => v == null || v === '-' ? null : Number.isFinite(Number(v)) ? Number(v) : null;
  const im = {
    repo: path.resolve(x.repo), implementer: x.implementer, maxFixes: Math.min(Math.max(parseInt(x.maxFixes) || 0, 0), 3),
    status: IMPL_STATUS[x.status] ? x.status : 'planned', base: isSha(x.base) ? x.base : '', baseBranch: String(x.baseBranch || '').slice(0, 200),
    branch, worktree: wt,
    stat: st && Array.isArray(st.files) ? { files: st.files.filter(f => f && typeof f.path === 'string').slice(0, 500).map(f => ({ path: f.path, add: n(f.add), del: n(f.del) })),
      count: parseInt(st.count) || 0, add: parseInt(st.add) || 0, del: parseInt(st.del) || 0, text: String(st.text || '').slice(0, 20000) } : null,
    commits: (Array.isArray(x.commits) ? x.commits : []).filter(c => c && isSha(c.sha)).map(c => ({ sha: c.sha, msg: String(c.msg || ''), at: String(c.at || '') })),
    merged: x.merged && isSha(x.merged.sha) ? { sha: x.merged.sha, into: String(x.merged.into || ''), at: String(x.merged.at || '') } : null,
    // 有權限等級的（新版）才帶目標／檢查指令；舊紀錄沒有這幾個欄位，行為跟以前一樣
    ...(Object.hasOwn(IMPL_PERMS, x.perm) ? { perm: x.perm, goal: typeof x.goal === 'string' ? x.goal.slice(0, IMPL_GOAL_MAX) : '',
      check: checkCmdOk(x.check) ? x.check.trim() : '', tries: clampTries(x.tries), lastCheck: cleanCheckResult(x.lastCheck) } : {}),
    // 實作前核准方案（只接受 true）；plan = 定案的方案（沒有這個欄位的舊紀錄，implContext 退回找最後一則總結）、proposed = 等核准的方案
    approvePlan: x.approvePlan === true,
    ...(Object.hasOwn(x, 'plan') ? { plan: cleanPlan(x.plan) } : {}),
    proposed: cleanPlan(x.proposed),
  };
  if (im.status === 'working') im.status = im.worktree && fs.existsSync(im.worktree) ? 'pending' : 'planned';
  if (im.status === 'pending' && (!im.base || !im.branch || !im.worktree)) im.status = 'planned';
  return im;
}
const cleanPlan = p => p && typeof p === 'object' && typeof p.text === 'string'
  ? { text: p.text.slice(0, IMPL_PLAN_MAX), by: String(p.by || '').slice(0, 60), at: String(p.at || '').slice(0, 40), ...(p.approved === true ? { approved: true } : {}) } : null;
const checkCmdOk = s => typeof s === 'string' && !/[\r\n\0]/.test(s) && s.trim().length <= IMPL_CHECK_MAX;
const clampTries = v => { const n = parseInt(v); return Number.isFinite(n) ? Math.min(Math.max(n, 0), 5) : 3; };
function cleanCheckResult(c) {
  if (!c || typeof c !== 'object' || typeof c.cmd !== 'string') return null;
  return { ok: c.ok === true, code: Number.isFinite(Number(c.code)) && c.code !== null ? Number(c.code) : null, ms: num(c.ms), timedOut: c.timedOut === true,
           cmd: c.cmd.slice(0, IMPL_CHECK_MAX), out: String(c.out || '').slice(-IMPL_CHECK_OUT), at: String(c.at || '') };
}
// 總結 → 實作方案（定案或等核准）
const planOf = t => t ? { text: String(t.text).slice(0, IMPL_PLAN_MAX), by: t.speaker, at: new Date().toISOString() } : null;
// 給網頁看的（start 事件、impl 事件、卡片）
function implPublic(im) {
  return { status: im.status, repo: im.repo, implementer: im.implementer, maxFixes: im.maxFixes, branch: im.branch, base: im.base,
    baseBranch: im.baseBranch, worktree: im.worktree, stat: im.stat, commits: im.commits.length, merged: im.merged,
    ...(im.perm ? { perm: im.perm, goal: im.goal, check: im.check, tries: im.tries, lastCheck: im.lastCheck } : {}),
    approvePlan: !!im.approvePlan, ...(im.status === 'awaiting' ? { proposed: im.proposed || null } : {}) };
}
const checkLine = c => `${c.ok ? '✅ 通過' : c.timedOut ? '❌ 逾時' : '❌ 沒通過'}（結束代碼 ${c.code ?? '—'}，${(c.ms / 1000).toFixed(1)} 秒）`;
const statBrief = st => st && st.count ? `${st.count} 個檔案，+${st.add} −${st.del}` : '沒有改動';
const implEnded = im => im.status === 'adopted' || im.status === 'discarded';
// 逐字稿最後的「實作結果」
function implMd(im) {
  return ['## 實作結果', '', `- 狀態：${IMPL_STATUS[im.status] || im.status}`, `- 實作者：${AGENTS[im.implementer].name}`, `- 專案：${im.repo}`,
    ...(im.perm ? [`- 權限：${IMPL_PERMS[im.perm]}`] : []), ...(im.goal ? [`- 目標：${im.goal.replace(/\n/g, ' ')}`] : []),
    ...(im.approvePlan ? [`- 實作前核准方案：開${im.plan?.approved ? `（主持人已核准 ${im.plan.by || ''} 的方案）` : ''}`] : []),
    ...(im.lastCheck ? [`- 最後一次檢查：\`${im.lastCheck.cmd}\` ${checkLine(im.lastCheck)}`] : []),
    ...(im.branch ? [`- 分支：${im.branch}（從 ${short(im.base)}${im.baseBranch ? `（${im.baseBranch}）` : ''} 開始，提交 ${im.commits.length} 次）`] : []),
    ...(im.merged ? [`- 合併：${short(im.merged.sha)} 合併進 ${im.merged.into}`] : []),
    ...(im.stat ? [`- 改動：${statBrief(im.stat)}`, ...im.stat.files.slice(0, 100).map(f => `  - ${f.path}（${f.add == null ? '二進位' : `+${f.add} −${f.del}`}）`)] : []), ''];
}
// /goal 不帶參數時顯示的設定
function implSummary(im) {
  return [`目標：${im.goal || '（沒有設定）'}`, `檢查指令：${im.check ? im.check : '（沒有設定）'}`,
    `檢查沒過最多自動重修：${im.perm ? im.tries : 3} 次`, `權限：${IMPL_PERMS[im.perm] || `${IMPL_PERMS.check}（舊會議）`}`,
    `實作狀態：${IMPL_STATUS[im.status] || im.status}`].join('\n');
}

module.exports = {
  IMPLEMENTERS, IMPL_DIFF_MAX, IMPL_DIFF_SHOW, IMPL_PHASES, IMPL_PERMS, IMPL_GOAL_MAX, IMPL_CHECK_MAX, IMPL_CHECK_OUT, IMPL_STATUS, IMPL_PLAN_MAX,
  permOf, isSha, short, tipOf, samePath, safeName, branchOk, worktreeFor, cleanImpl, cleanPlan, checkCmdOk, clampTries, cleanCheckResult, planOf,
  implPublic, checkLine, statBrief, implEnded, implMd, implSummary,
};
