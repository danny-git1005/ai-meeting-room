// ---------- 實作模式：討論完由一位 AI 在獨立的 git 分支／worktree 改程式，其他人審查，最後主持人決定採用（合併）或放棄 ----------
// 原本的 repo 只會多一個分支 ai-meeting/<id> 和一個 worktree（放在 data/worktrees/），主持人按「採用」之前原本的程式完全不動。
// git 一律用 execFile 傳參數（不經過 shell），路徑有空白或特殊字元也安全。
// 資料的驗證和格式（權限等級、從紀錄讀回時的檢查、卡片內容）在 impl-record.js；實作者的提示詞在 prompts.js
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { ROOT, WORKSPACE, TMP, WORKTREES, AGENTS, displayPath, loadConfig, pickModels } = require('./config');
const { killTree, sleep, topicShort, unquotePath, isFullPath } = require('./util');
const { broadcast } = require('./state');
const { callAgent, implementWith } = require('./agents');
const { implPrompt, reviewPrompt, verdictOf } = require('./prompts');
const { addUsage, saveTranscript, addEntry, apiNoter } = require('./transcript');
const { maybeCompress } = require('./compress');
const { IMPL_DIFF_MAX, IMPL_CHECK_OUT, permOf, isSha, short, tipOf, samePath, safeName, branchOk, worktreeFor, implPublic, checkLine, statBrief } = require('./impl-record');

const NO_HOOKS = path.join(TMP, 'no-hooks');   // 空資料夾：我們執行的 commit／merge 不跑 repo 的 hooks（AI 改過的檔案可能被 hooks 執行）
const IMPL_ID = ['-c', 'user.name=AI 會議室', '-c', 'user.email=ai-meeting@localhost'];
function init() { fs.mkdirSync(NO_HOOKS, { recursive: true }); }

// 我們執行的每個 git 指令都不跑 repo 的 hooks（worktree add 的 post-checkout、commit、merge…）
function git(dir, args, allowFail = false) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', dir, '-c', 'core.quotepath=false', '-c', `core.hooksPath=${NO_HOOKS}`, ...args], { cwd: WORKSPACE, windowsHide: true, timeout: 120000,
      maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (e, out, err) => {
      if (e && e.code === 'ENOENT') return reject(new Error('找不到 git，請先安裝 Git'));
      if (e && !allowFail) return reject(new Error(String(err || out || e.message).trim().split('\n').slice(-4).join('\n') || 'git 執行失敗'));
      resolve({ ok: !e, out: String(out || ''), err: String(err || '') });
    });
  });
}
// repo 沒設定 user.name／email 時才用「AI 會議室」的身分（合併 commit、初始 commit）
async function identFor(dir) {
  const ident = [];
  if (!(await git(dir, ['config', 'user.name'], true)).out.trim()) ident.push(IMPL_ID[0], IMPL_ID[1]);
  if (!(await git(dir, ['config', 'user.email'], true)).out.trim()) ident.push(IMPL_ID[2], IMPL_ID[3]);
  return ident;
}
// 跟 AI 會議室自己的資料夾互相包含（是它、在它裡面、或是它的上層）
const overlapsRoot = p => {
  const real = x => { try { return fs.realpathSync.native(x); } catch { return path.resolve(x); } };
  const inside = (child, parent) => { const rel = path.relative(parent, child); return !rel || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  const a = real(p), b = real(ROOT);
  return inside(a, b) || inside(b, a);
};

// 檢查主持人填的專案資料夾：完整路徑、存在、是 git 工作區、有 commit、跟 AI 會議室的資料夾互不包含；回傳 repo 最上層
async function checkRepo(raw) {
  const p = unquotePath(raw);
  if (!p) throw new Error('實作模式要填專案資料夾（git repo 的完整路徑）');
  if (!isFullPath(p)) throw new Error('專案資料夾要填完整路徑（例如 D:\\code\\myapp）');
  let st; try { st = fs.statSync(p); } catch { throw new Error(`找不到資料夾：${p}`); }
  if (!st.isDirectory()) throw new Error(`這不是資料夾：${p}`);
  const r = await git(p, ['rev-parse', '--show-toplevel'], true);
  if (!r.ok || !r.out.trim()) throw new Error(`這個資料夾不是 git repo：${p}（請先在那裡 git init 並 commit 一次）`);
  const top = path.resolve(r.out.trim());
  if (overlapsRoot(top)) throw new Error('專案資料夾不能是 AI 會議室自己的資料夾，也不能是包含它的上層資料夾');
  const h = await git(top, ['rev-parse', '--verify', '-q', 'HEAD'], true);
  if (!h.ok || !isSha(h.out.trim())) throw new Error('這個 repo 還沒有任何 commit，請先 commit 一次');
  return top;
}

// 每次執行 git 動作前檢查紀錄裡的 repo／分支／工作區（從 .json 讀回時 cleanImpl 已經先擋過一次）
async function verifyImpl(m) {
  const im = m.impl;
  let top;
  try { top = await checkRepo(im.repo); } catch (e) { throw new Error(`專案資料夾檢查沒通過，為了安全不做任何動作：${e.message}`); }
  if (!samePath(top, im.repo)) throw new Error(`紀錄裡的專案資料夾（${im.repo}）不是 git repo 的最上層（${top}），為了安全不做任何動作`);
  if (!branchOk(m.id, im.branch) || !(await git(im.repo, ['check-ref-format', '--branch', im.branch], true)).ok)
    throw new Error('紀錄裡的分支名稱跟這場會議對不上，為了安全不做任何動作');
  if (!samePath(im.worktree, worktreeFor(im.branch))) throw new Error('紀錄裡的工作區位置跟這場會議對不上，為了安全不做任何動作');
  if (!isSha(im.base) || !(await git(im.repo, ['cat-file', '-e', `${im.base}^{commit}`], true)).ok)
    throw new Error('紀錄裡的起點 commit 在這個 repo 裡找不到，為了安全不做任何動作');
  const b = await git(im.repo, ['rev-parse', '--verify', '-q', `refs/heads/${im.branch}^{commit}`], true);
  const branchSha = b.ok && isSha(b.out.trim()) ? b.out.trim() : null;
  if (branchSha && !(await git(im.repo, ['merge-base', '--is-ancestor', im.base, branchSha], true)).ok)
    throw new Error(`分支 ${im.branch} 不是從紀錄裡的起點 commit 開出來的，為了安全不做任何動作`);
  // 分支最新的 commit 必須就是這場會議最後一次提交的（沒提交過就是起點），而且起點之後的 commit 全部是「AI 會議室」提交的；
  // 不然這個分支可能是別人的（或被手動改過），不能拿來改、合併或刪
  if (branchSha) {
    if (branchSha !== (tipOf(im) || im.base)) throw new Error(`分支 ${im.branch} 最新的 commit 跟這場會議記錄的不一樣（可能被手動改過或不是這場會議建的），為了安全不做任何動作`);
    const authors = (await git(im.repo, ['log', '--format=%ae', `${im.base}..${branchSha}`])).out.split('\n').filter(Boolean);
    if (authors.some(a => a !== 'ai-meeting@localhost')) throw new Error(`分支 ${im.branch} 上有不是 AI 會議室提交的 commit，為了安全不做任何動作`);
  }
  const wl = await git(im.repo, ['worktree', 'list', '--porcelain']);
  const listed = wl.out.split('\n').some(l => l.startsWith('worktree ') && samePath(l.slice(9).trim(), im.worktree));
  return { branchSha, listed };
}

// 開始實作前：從 repo 目前的 HEAD 開一個分支和 worktree（名稱只留英數字，避免 shell 和 git 的特殊字元）
async function prepareImpl(m) {
  const im = m.impl;
  const top = await checkRepo(im.repo);
  if (!samePath(top, im.repo)) throw new Error(`專案資料夾（${im.repo}）不是 git repo 的最上層（${top}）`);
  const head = (await git(im.repo, ['rev-parse', '--verify', 'HEAD'])).out.trim();
  if (!isSha(head)) throw new Error('讀不到 repo 目前的 commit');
  const cur = await git(im.repo, ['symbolic-ref', '-q', '--short', 'HEAD'], true);
  const safe = safeName(m.id);
  let name = safe;
  for (let n = 2; n < 100; n++) {
    const taken = fs.existsSync(path.join(WORKTREES, name)) || (await git(im.repo, ['rev-parse', '--verify', '-q', `refs/heads/ai-meeting/${name}`], true)).ok;
    if (!taken) break;
    name = `${safe}-${n}`;
  }
  const branch = `ai-meeting/${name}`, wt = path.join(WORKTREES, name);
  if (!(await git(im.repo, ['check-ref-format', '--branch', branch], true)).ok) throw new Error(`分支名稱不合法：${branch}`);
  fs.mkdirSync(WORKTREES, { recursive: true });
  // 先記下來：萬一建到一半伺服器被關掉，之後還能從紀錄按「放棄」清掉
  Object.assign(im, { base: head, baseBranch: cur.ok ? cur.out.trim() : '', branch, worktree: wt, commits: [], stat: null });
  saveTranscript(m);
  try { await git(im.repo, ['worktree', 'add', '-q', '-b', branch, wt, head]); }
  catch (e) {
    // 建到一半失敗：清掉可能已建立的工作區和分支（分支剛剛確認過原本不存在，是我們建的）
    await git(im.repo, ['worktree', 'remove', '--force', wt], true);
    if (fs.existsSync(wt)) { try { fs.rmSync(wt, { recursive: true, force: true }); } catch {} }
    await git(im.repo, ['worktree', 'prune'], true);
    await git(im.repo, ['branch', '-D', branch], true);
    Object.assign(im, { base: '', baseBranch: '', branch: '', worktree: '' });
    saveTranscript(m);
    throw new Error(`建立分支和工作區失敗：${e.message}`);
  }
  broadcast({ type: 'note', text: `已從 ${short(head)}${im.baseBranch ? `（${im.baseBranch}）` : ''} 建立分支 ${branch} 和獨立工作區（${wt}）；原本的資料夾不會被改動，還沒 commit 的改動也不包含在內` });
}
// 繼續修改前：檢查紀錄；工作區被手動刪掉時從分支重建
async function ensureWorktree(m) {
  const im = m.impl, v = await verifyImpl(m);
  if (!v.branchSha) throw new Error(`找不到分支 ${im.branch}（可能被手動刪掉了），沒辦法繼續修改`);
  if (fs.existsSync(im.worktree)) {
    if (!v.listed) throw new Error(`工作區 ${im.worktree} 沒有登記在這個 repo 的 worktree 清單裡，為了安全不繼續`);
    return;
  }
  await git(im.repo, ['worktree', 'prune'], true);
  fs.mkdirSync(WORKTREES, { recursive: true });
  await git(im.repo, ['worktree', 'add', '-q', im.worktree, im.branch]);
}

// 實作者在 worktree 裡工作（各家的參數見 agents/claude.js、agents/gpt.js）；不認得的權限等級一律當最嚴格的 check。永遠走 CLI（有填 api key 也一樣）
async function implCall(m, prompt) {
  const cfg = loadConfig(), im = m.impl, id = im.implementer;
  const model = pickModels(cfg, m.models)[id];
  return implementWith(id, { prompt, cfg, signal: m.abort.signal, model, cwd: im.worktree, perm: permOf(im), web: m.web === true, timeoutSec: cfg.impl.timeoutSec });
}

async function implCommit(m, msg) {
  const im = m.impl, wt = im.worktree;
  await git(wt, ['add', '-A']);
  if ((await git(wt, ['diff', '--cached', '--quiet'], true)).ok) return false;
  await git(wt, [...IMPL_ID, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', msg]);
  const sha = (await git(wt, ['rev-parse', 'HEAD'])).out.trim();
  im.commits.push({ sha, msg, at: new Date().toISOString() });   // 最後一筆 = 分支應有的最新 commit（verifyImpl 會比對）
  saveTranscript(m);
  im.stat = await implStat(im);
  return true;
}
async function implStat(im) {
  const tip = tipOf(im);
  if (!tip) return null;
  const range = ['--no-color', '--no-ext-diff', '--no-textconv', im.base, tip];
  const [n, s] = await Promise.all([git(im.repo, ['diff', '--numstat', ...range]), git(im.repo, ['diff', '--stat=160', ...range])]);
  const files = n.out.split('\n').filter(Boolean).map(l => {
    const [a, d, ...p] = l.split('\t');
    return { path: p.join('\t'), add: a === '-' ? null : +a, del: d === '-' ? null : +d };
  });
  return { files: files.slice(0, 500), count: files.length, add: files.reduce((x, f) => x + (f.add || 0), 0),
           del: files.reduce((x, f) => x + (f.del || 0), 0), text: s.out.trimEnd().slice(-20000) };
}
async function implDiff(im, max) {
  const tip = tipOf(im);
  if (!tip) return { text: '', truncated: false, size: 0 };
  const r = await git(im.repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', im.base, tip]);
  return { text: r.out.slice(0, max), truncated: r.out.length > max, size: r.out.length };
}

// 實作者跑一次（kind：impl 初次實作／fix 依審查修正／revise 依主持人要求修改），跑完提交；回傳 { ok, changed }，停止時回傳 null
async function implStep(m, kind, extra = {}) {
  const im = m.impl, id = im.implementer, a = AGENTS[id];
  await maybeCompress(m);
  if (m.abort.signal.aborted) return null;
  const label = `${a.name}（${kind === 'impl' ? '實作' : kind === 'fix' ? '修正' : kind === 'checkfix' ? '依檢查修正' : '修改'}）`;
  broadcast({ type: 'thinking', agent: id, impl: kind, label });
  const t0 = Date.now();
  let res = null, err = null;
  try { res = await implCall(m, implPrompt(m, kind, extra)); } catch (e) { err = e; }
  if (m.abort.signal.aborted) return null;
  if (res) addUsage(m, id, res.usage);
  const msg = kind === 'impl' ? `AI 會議室：${topicShort(m)}` : kind === 'fix' ? `AI 會議室：依審查意見修正（第 ${extra.n} 次）`
    : kind === 'checkfix' ? `AI 會議室：修正檢查沒通過的問題（第 ${extra.n} 次）` : 'AI 會議室：依主持人要求修改';
  const changed = await implCommit(m, msg);   // 失敗（逾時等）時已經改的部分也提交，主持人看 diff 再決定
  if (err) broadcast({ type: 'error', agent: id, text: `${label}失敗：${err.message}${changed ? '（已改的部分照樣提交了，請看下方的改動再決定）' : ''}` });
  else addEntry(m, { agent: id, speaker: label, text: res.text || '（沒有說明）', round: null, phase: kind, ...(kind === 'fix' || kind === 'checkfix' ? { pass: extra.n } : {}),
    changed: changed ? `分支累計 ${statBrief(im.stat)}` : undefined, ms: Date.now() - t0, usage: res.usage, model: res.model });
  if (changed && err) saveTranscript(m);
  return { ok: !err, changed };
}
// 其他與會者（含 Gemini）照一般發言的方式審查 diff（純文字、不能用工具）；回傳 [{ id, verdict, text }]，停止時回傳 null
async function reviewStep(m, pass) {
  const im = m.impl, cfg = loadConfig();
  const diff = await implDiff(im, IMPL_DIFF_MAX);
  broadcast({ type: 'phase', text: `審查（第 ${pass} 次）` });
  const out = [];
  for (const id of m.participants.filter(p => p !== im.implementer)) {
    await maybeCompress(m);
    if (m.abort.signal.aborted) return null;
    const a = AGENTS[id], label = `${a.name}（審查）`, t0 = Date.now();
    broadcast({ type: 'thinking', agent: id, impl: 'review', label });
    const model = pickModels(cfg, m.models)[id];
    try {
      const res = await callAgent(id, { prompt: reviewPrompt(m, id, pass, diff), cfg, signal: m.abort.signal, model,
        onNote: note => broadcast({ type: 'note', text: note }), images: [], web: false, apiNote: apiNoter(m) });
      addUsage(m, id, res.usage);
      const verdict = verdictOf(res.text);
      out.push({ id, verdict, text: res.text });
      addEntry(m, { agent: id, speaker: label, text: res.text, round: null, phase: 'review', pass, verdict: verdict || undefined,
        ms: Date.now() - t0, usage: res.usage, model: typeof res.model === 'string' ? res.model : model, ...(res.api === true ? { api: true } : {}) });
    } catch (e) {
      if (m.abort.signal.aborted) return null;
      broadcast({ type: 'error', agent: id, text: `審查失敗：${e.message}` });
    }
  }
  return out;
}

// 在工作區執行主持人設定的檢查指令（shell，沒有沙盒：跑的是 AI 改過的程式）；回傳結果，停止時回傳 null
function runCheck(m) {
  const im = m.impl, cfg = loadConfig(), sec = cfg.impl.checkTimeoutSec, signal = m.abort.signal, cmd = im.check;   // 跑的途中被 /check 改掉也照這次的記錄
  return new Promise(resolve => {
    if (signal.aborted) return resolve(null);
    const t0 = Date.now();
    let out = '', done = false, timedOut = false;
    const add = d => { out = (out + d.toString('utf8')).slice(-IMPL_CHECK_OUT * 2); };
    const child = spawn(cmd, { cwd: im.worktree, shell: true, windowsHide: true, env: { ...process.env, NO_COLOR: '1', CI: '1' } });
    const fin = code => {
      if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort);
      if (signal.aborted) return resolve(null);
      out = out.slice(-IMPL_CHECK_OUT);
      if (timedOut) out += `\n（超過 ${sec} 秒，已中止）`;
      resolve({ ok: !timedOut && code === 0, code: timedOut ? null : code, ms: Date.now() - t0, timedOut, cmd, out: out.slice(-IMPL_CHECK_OUT), at: new Date().toISOString() });
    };
    const timer = setTimeout(() => { timedOut = true; killTree(child); setTimeout(() => fin(null), 3000); }, sec * 1000);
    const onAbort = () => { killTree(child); fin(null); };
    signal.addEventListener('abort', onAbort);
    child.stdout.on('data', add); child.stderr.on('data', add);
    child.on('error', e => { out += `\n${e.message}`; fin(-1); });
    child.on('close', code => fin(code));
    child.stdin.on('error', () => {}); child.stdin.end();   // 不給輸入：等輸入的程式會直接讀到結尾
  });
}
const checkEntry = c => ({ agent: null, speaker: '檢查指令', text: `\`${c.cmd}\` ${checkLine(c)}`, round: null, phase: 'check', check: c });
// 實作者每次提交後：跑檢查指令，沒過且還有次數就把輸出交給實作者修正、再提交、再檢查。
// 回傳 true（通過或沒設定）／false（沒過、次數用完或修不動）／null（停止）
async function checkLoop(m) {
  const im = m.impl, ab = m.abort.signal;
  for (let n = 0; ; n++) {
    if (!im.check) return true;   // 每一圈重新讀：主持人可能在進行中用 /check 改掉或取消
    if (ab.aborted) return null;
    broadcast({ type: 'thinking', agent: im.implementer, impl: 'check', label: '檢查指令' });
    const c = await runCheck(m);
    if (!c || ab.aborted) return null;
    im.lastCheck = c;
    addEntry(m, checkEntry(c));
    if (c.ok) return true;
    if (n >= im.tries) { broadcast({ type: 'note', text: `檢查指令還是沒通過，已達自動重修上限（${im.tries} 次），交給審查` }); return false; }
    broadcast({ type: 'phase', text: `檢查沒通過，自動重修（第 ${n + 1}/${im.tries} 次，${AGENTS[im.implementer].name}）` });
    const f = await implStep(m, 'checkfix', { n: n + 1, c });
    if (!f || ab.aborted) return null;
    if (!f.ok || !f.changed) { broadcast({ type: 'note', text: f.ok ? '實作者這次沒有新的改動，停止自動重修，交給審查' : '自動重修沒有順利完成，交給審查' }); return false; }
  }
}

// /run：不叫 AI，只在工作區跑一次檢查指令；跟修改要求一樣先檢查分支和工作區，會議顯示為進行中（可以按停止）
async function runCheckNow(m) {
  const im = m.impl;
  if (m.running) return { code: 409, body: { error: '會議進行中，等它結束（或按停止）再手動跑檢查' } };
  if (!im.check) return { code: 409, body: { error: '還沒設定檢查指令（用 /check 指令 設定）' } };
  if (im.status !== 'pending') return { code: 409, body: { error: '還沒有實作的改動，沒有地方可以跑檢查' } };
  m.running = true; m.checkOnly = true; m.abort = new AbortController();
  try { await ensureWorktree(m); }
  catch (e) { m.running = false; m.checkOnly = false; return { code: 409, body: { error: e.message } }; }
  broadcast({ type: 'runcheck', cmd: im.check });
  (async () => {
    try {
      broadcast({ type: 'thinking', agent: im.implementer, impl: 'check', label: '檢查指令' });
      const c = await runCheck(m);
      if (c && !m.abort.signal.aborted) {
        im.lastCheck = c;
        addEntry(m, checkEntry(c));
      }
    } catch (e) { broadcast({ type: 'error', agent: im.implementer, text: `執行檢查指令失敗：${e.message}` }); }
    finally {
      if (m.abort.signal.aborted) await sleep(1500);   // 等被砍掉的程序樹真的結束，再讓主持人送下一個動作
      m.running = false; m.checkOnly = false;
      broadcast({ type: 'impl', impl: implPublic(im) });
      broadcast({ type: 'done', run: true, stopped: m.abort.signal.aborted, file: displayPath(m.file), totals: m.usage });
      saveTranscript(m);
    }
  })();
  return { code: 200, body: { ok: true, run: true } };
}

// 實作 → 提交 →（有檢查指令）檢查／自動重修 → 審查 →（需要修改且還有次數）修正 → 檢查 → 再審查 … → 等主持人決定。revise = 主持人要求修改的訊息
async function runImpl(m, revise = null) {
  const im = m.impl, ab = m.abort.signal, name = AGENTS[im.implementer].name;
  im.status = 'working';
  try {
    let r;
    if (revise === null) {
      broadcast({ type: 'phase', text: `實作（${name}）` });
      await prepareImpl(m);
      if (ab.aborted) return;
      r = await implStep(m, 'impl');
    } else {
      broadcast({ type: 'phase', text: `依主持人要求修改（${name}）` });
      await ensureWorktree(m);
      r = await implStep(m, 'revise', { text: revise });
    }
    if (!r || ab.aborted) return;
    if (!r.ok) return broadcast({ type: 'note', text: '實作者這次沒有順利完成，略過審查；請看改動再決定，或在下方輸入訊息請它再改' });
    if (!r.changed) return broadcast({ type: 'note', text: im.commits.length ? '實作者這次沒有新的改動，略過審查' : '實作者沒有改動任何檔案' });
    if (await checkLoop(m) === null) return;
    for (let pass = 1, fixes = 0; ; pass++) {
      const rv = await reviewStep(m, pass);
      if (!rv || ab.aborted) return;
      const need = rv.filter(x => x.verdict === 'fix');
      const unknown = rv.filter(x => !x.verdict).map(x => AGENTS[x.id].name);
      if (unknown.length) broadcast({ type: 'note', text: `${unknown.join('、')} 沒有寫「結論：通過／需要修改」，當作不要求修改` });
      if (!need.length) { broadcast({ type: 'note', text: rv.length ? '審查通過' : '沒有收到任何審查結果' }); break; }
      if (fixes >= im.maxFixes) {
        broadcast({ type: 'note', text: `還有 ${need.map(x => AGENTS[x.id].name).join('、')} 認為需要修改，但已達修正次數上限（${im.maxFixes} 次）；請看過改動再決定，或在下方輸入修改要求` });
        break;
      }
      fixes++;
      broadcast({ type: 'phase', text: `修正（第 ${fixes} 次，${name}）` });
      const f = await implStep(m, 'fix', { pass, n: fixes, text: rv.map(x => `【${AGENTS[x.id].name}】\n${x.text}`).join('\n\n') });
      if (!f || ab.aborted) return;
      if (!f.ok || !f.changed) { broadcast({ type: 'note', text: f.ok ? '實作者這次沒有新的改動，停止修正' : '修正沒有順利完成，停止修正' }); break; }
      if (await checkLoop(m) === null) return;
    }
  } catch (e) {
    if (!ab.aborted) broadcast({ type: 'error', agent: im.implementer, text: `實作流程失敗：${e.message}` });
  } finally {
    // 停止時：實作者被砍掉、改到一半的檔案丟掉（回到最後一次提交），已提交的改動留著等主持人決定
    if (ab.aborted && im.worktree && fs.existsSync(im.worktree)) {
      await sleep(1500);   // 等被砍掉的程序真的結束、放開檔案
      await git(im.worktree, ['reset', '-q', '--hard'], true);
      await git(im.worktree, ['clean', '-fdq'], true);
    }
    im.status = im.worktree && fs.existsSync(im.worktree) ? 'pending' : 'planned';
    broadcast({ type: 'impl', impl: implPublic(im) });
    saveTranscript(m);
  }
}

// 刪掉 worktree 和分支；v = verifyImpl 的結果。只有工作區登記在這個 repo 的 worktree 清單裡（= 是我們建的）才用 git 移除並刪分支；
// 沒登記時只刪 data/worktrees/ 底下我們自己的資料夾，分支只有在跟起點一樣（沒有任何新 commit、刪了不會掉東西）時才刪。回傳要提醒主持人的警告
async function implCleanup(im, force, v) {
  let warn = '';
  if (v.listed) {
    const r = await git(im.repo, ['worktree', 'remove', '--force', im.worktree], true);
    if (!r.ok && fs.existsSync(im.worktree)) {
      try { fs.rmSync(im.worktree, { recursive: true, force: true }); }
      catch (e) { warn += `；工作區資料夾刪不掉（${e.message}），請手動刪除 ${im.worktree}`; }
    }
    await git(im.repo, ['worktree', 'prune'], true);
  } else if (fs.existsSync(im.worktree) && path.dirname(path.resolve(im.worktree)) === WORKTREES) {
    try { fs.rmSync(im.worktree, { recursive: true, force: true }); }
    catch (e) { warn += `；工作區資料夾刪不掉（${e.message}），請手動刪除 ${im.worktree}`; }
  }
  // 只有分支最新 commit 跟這場會議記錄的一樣（verifyImpl 已確認）才刪
  let deleted = false;
  if (!v.branchSha) warn += `；讀不到分支 ${im.branch}（可能已被刪掉或損壞），沒有刪除分支`;
  else if (v.branchSha !== (tipOf(im) || im.base)) warn += `；分支 ${im.branch} 跟紀錄不符，沒有刪除`;
  else if (v.listed || v.branchSha === im.base) {
    const r = await git(im.repo, ['branch', force ? '-D' : '-d', im.branch], true);
    if (r.ok) deleted = true;
    else warn += `；分支 ${im.branch} 沒有刪掉（${r.err.trim().split('\n').pop()}）`;
  } else warn += `；分支 ${im.branch} 上有 commit，但工作區沒有登記在這個 repo 裡，為了安全沒有刪除，確認後可手動 git branch -D ${im.branch}`;
  return { warn, deleted };
}
function finishImpl(m, status, text) {
  m.impl.status = status;
  broadcast({ type: 'impl', impl: implPublic(m.impl) });
  broadcast({ type: 'note', text });
  saveTranscript(m);
}
// 採用：先重新檢查紀錄；原本的資料夾沒有未提交的改動時，把分支 --no-ff 合併進目前的分支；衝突就 merge --abort，原本的資料夾維持原樣
async function implAdopt(m) {
  const im = m.impl;
  if (im.status === 'adopted') return { ok: true, already: true };
  if (im.status !== 'pending') return { code: 409, error: im.status === 'discarded' ? '這次的改動已經放棄了，不能再採用' : '目前沒有等待決定的改動' };
  const v = await verifyImpl(m);
  if (!v.branchSha) return { code: 409, error: `找不到分支 ${im.branch}（可能被手動刪掉了），沒辦法採用；可以按「放棄」清掉工作區` };
  if (!v.listed) return { code: 409, error: `工作區 ${im.worktree} 沒有登記在這個 repo 的 worktree 清單裡，為了安全不自動合併；請確認後照卡片上的指令手動處理` };
  let count;
  try { count = parseInt((await git(im.repo, ['rev-list', '--count', `${im.base}..${v.branchSha}`])).out.trim()); }
  catch (e) { return { code: 409, error: `無法確認分支上有沒有改動，沒有做任何變更：${e.message}` }; }
  if (!Number.isFinite(count)) return { code: 409, error: '無法確認分支上有沒有改動，沒有做任何變更' };
  if (count === 0) {
    const c = await implCleanup(im, true, v);
    finishImpl(m, 'discarded', `沒有改動可以合併，已清掉工作區${c.deleted ? '和分支' : ''}${c.warn}`);
    return { ok: true };
  }
  const dirty = await git(im.repo, ['status', '--porcelain']);
  if (dirty.out.trim()) return { code: 409, error: `原本的資料夾有還沒 commit 的改動（或新檔案），為了不弄亂你的程式，請先 commit 或 stash 後再按採用：\n${dirty.out.trimEnd().split('\n').slice(0, 8).join('\n')}` };
  const cur = await git(im.repo, ['symbolic-ref', '-q', '--short', 'HEAD'], true);
  if (!cur.ok) return { code: 409, error: '原本的資料夾目前不在任何分支上（detached HEAD），請先切換到要合併進去的分支再按採用' };
  const into = cur.out.trim();
  const ident = await identFor(im.repo);
  const r = await git(im.repo, [...ident, 'merge', '--no-ff', '--no-edit', '-m', `合併 AI 會議室：${topicShort(m)}`, v.branchSha], true);
  if (!r.ok) {
    const conflict = (await git(im.repo, ['diff', '--name-only', '--diff-filter=U'], true)).out.trim();
    await git(im.repo, ['merge', '--abort'], true);
    return { code: 409, error: conflict
      ? `合併時有衝突（原本的程式在這段期間也改了同樣的地方：${conflict.split('\n').slice(0, 5).join('、')}），已取消合併，原本的資料夾維持原樣。可以照卡片上的指令手動合併，或在下方輸入訊息請實作者調整。`
      : `合併失敗，已取消合併：${(r.err || r.out).trim().split('\n').slice(-3).join('\n')}` };
  }
  const sha = (await git(im.repo, ['rev-parse', 'HEAD'])).out.trim();
  im.merged = { sha, into, at: new Date().toISOString() };
  const c = await implCleanup(im, false, v);
  finishImpl(m, 'adopted', `已採用：把 ${im.branch} 合併進 ${into}（${short(sha)}），並清掉工作區${c.deleted ? '和分支' : ''}${c.warn}`);
  return { ok: true };
}
// 放棄：先重新檢查紀錄；pending，或建到一半就中斷（planned 但已記下分支）都可以清
async function implDiscard(m) {
  const im = m.impl;
  if (im.status === 'discarded') return { ok: true, already: true };
  if (im.status === 'adopted') return { code: 409, error: '已經採用（合併）了，不能放棄；要還原請在原本的資料夾用 git revert' };
  // 等核准方案時放棄：還沒建立分支和工作區，不用動 git，直接結束這場的實作
  if (im.status === 'awaiting' && !im.branch) {
    finishImpl(m, 'discarded', '已放棄實作：方案沒有核准，沒有建立分支或工作區，原本的程式沒有任何變動');
    return { ok: true };
  }
  if (im.status !== 'pending' && !im.branch) return { code: 409, error: '還沒開始實作，沒有東西可以放棄' };
  const v = await verifyImpl(m);
  const c = await implCleanup(im, true, v);
  finishImpl(m, 'discarded', `已放棄：清掉工作區${c.deleted ? `和分支 ${im.branch}` : ''}，原本的程式沒有任何變動${c.warn}`);
  return { ok: true };
}

// ---------- 用 Windows 的選資料夾視窗挑專案，必要時幫空資料夾建立 git repo ----------
// 瀏覽器拿不到資料夾的完整路徑，所以由伺服器（就在主持人這台電腦上）跳出系統的選資料夾視窗
// 同時只開一個：視窗如果被蓋住或找不到，再按一次會把舊的關掉重開（舊的那次當成取消）
let pickChild = null;
function pickFolder(init) {
  if (process.platform !== 'win32') return Promise.reject(Object.assign(new Error('選資料夾視窗目前只支援 Windows，請直接貼上路徑'), { code: 501 }));
  if (pickChild) { pickChild.replaced = true; killTree(pickChild); pickChild = null; }
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = '選擇要讓 AI 寫程式的資料夾（全新的專案可以按「建立新資料夾」）'",
    '$d.ShowNewFolderButton = $true',
    '$i = $env:AIM_PICK_INIT',
    'try { if ($i -and (Test-Path -LiteralPath $i -PathType Container)) { $d.SelectedPath = $i } } catch {}',
    '$o = New-Object System.Windows.Forms.Form',
    '$o.TopMost = $true',
    '$r = $d.ShowDialog($o)',
    "if ($r -eq [System.Windows.Forms.DialogResult]::OK) { 'OK:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.SelectedPath)) } else { 'CANCEL' }",
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 15 * 60000, env: { ...process.env, AIM_PICK_INIT: unquotePath(init).slice(0, 1000) } }, (e, out, err) => {
        if (pickChild === child) pickChild = null;
        if (child.replaced) return resolve(null);
        const line = String(out || '').trim().split(/\r?\n/).pop() || '';
        if (line === 'CANCEL') return resolve(null);
        if (line.startsWith('OK:')) {
          const p = Buffer.from(line.slice(3), 'base64').toString('utf8');
          return p ? resolve(p) : reject(new Error('請選一般的資料夾（不能選「本機」這類特殊位置）'));
        }
        const why = String(err || '').split(/\r?\n/).filter(l => l.trim() && !/^#< CLIXML|^<Objs/.test(l.trim())).slice(-2).join(' ').trim();
        reject(new Error(`選資料夾的視窗沒有正常結束：${why || (e && e.killed ? '等太久，自動關掉了' : `視窗被關閉了（代碼 ${e && e.code}）`)}，請再按一次`));
      });
    pickChild = child;
  });
}
// 選好的資料夾目前的狀態：是不是 git repo、repo 最上層在哪、有沒有 commit、是不是空的
async function repoInfo(p) {
  const empty = (() => { try { return fs.readdirSync(p).filter(n => n !== '.git').length === 0; } catch { return false; } })();
  const self = overlapsRoot(p);
  const r = await git(p, ['rev-parse', '--show-toplevel'], true);
  if (!r.ok || !r.out.trim()) return { isRepo: false, empty, self, suggestedCheck: self ? null : suggestCheck(p) };
  const top = path.resolve(r.out.trim());
  const h = await git(top, ['rev-parse', '--verify', '-q', 'HEAD'], true);
  const self2 = self || overlapsRoot(top);
  return { isRepo: true, top, hasCommit: h.ok && isSha(h.out.trim()), empty, self: self2, suggestedCheck: self2 ? null : suggestCheck(top) };   // 檢查指令在 repo 最上層（工作區）跑
}
// 建議的檢查指令（網頁在「檢查指令」還空著時自動填入，主持人可以改或清空）：只看最上層的檔名，不執行任何東西；
// 只讀 package.json（看有沒有 scripts.test）和 requirements*.txt（看有沒有 pytest），都有大小上限、不跟隨捷徑（symlink）
function suggestCheck(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const files = new Map(ents.filter(e => e.isFile()).map(e => [e.name.toLowerCase(), e.name]));
  const subdir = name => ents.find(e => e.isDirectory() && e.name.toLowerCase() === name);
  const readSmall = (name, max) => {
    try { const f = path.join(dir, name), st = fs.lstatSync(f); return st.isFile() && st.size <= max ? fs.readFileSync(f, 'utf8') : null; } catch { return null; }
  };
  if (files.has('package.json')) {
    try {
      const t = JSON.parse(readSmall(files.get('package.json'), 512 * 1024))?.scripts?.test;
      if (typeof t === 'string' && t.trim() && !/no test specified/i.test(t)) return 'npm test';   // npm init 產生的預設 test 一定失敗，不算
    } catch {}
  }
  const py = ['pyproject.toml', 'pytest.ini', 'setup.cfg'].some(n => files.has(n))
    || (() => { const t = subdir('tests'); if (!t) return false; try { return fs.readdirSync(path.join(dir, t.name)).some(n => /\.py$/i.test(n)); } catch { return false; } })()
    || [...files.values()].some(n => /^requirements.*\.txt$/i.test(n) && /(^|[^\w-])pytest([^\w-]|$)/im.test(readSmall(n, 256 * 1024) || ''));
  if (py) return 'python -m pytest -q';
  if (files.has('cargo.toml')) return 'cargo test';
  if (files.has('go.mod')) return 'go test ./...';
  return null;
}
// 主持人按確認後才做：git init（還不是 repo 時）＋ 第一個 commit（資料夾裡已有的檔案一起提交，AI 才看得到）
async function initRepo(raw) {
  const p = unquotePath(raw);
  if (!isFullPath(p)) throw new Error('要填完整路徑');
  let st; try { st = fs.statSync(p); } catch { throw new Error(`找不到資料夾：${p}`); }
  if (!st.isDirectory()) throw new Error(`這不是資料夾：${p}`);
  let info = await repoInfo(p);
  if (info.self) throw new Error('不能用 AI 會議室自己的資料夾（或包含它的上層資料夾）');
  if (info.isRepo && info.hasCommit) return info;
  if (!info.isRepo) await git(p, ['init']);
  const top = info.isRepo ? info.top : p;
  if (!info.empty) await git(top, ['add', '-A']);
  const ident = await identFor(top);
  await git(top, [...ident, 'commit', '--allow-empty', '-m', '初始版本（AI 會議室建立）']);
  info = await repoInfo(p);
  if (!info.isRepo || !info.hasCommit) throw new Error('建立 git repo 失敗');
  return info;
}

module.exports = { init, git, checkRepo, verifyImpl, implCall, implDiff, runImpl, runCheckNow, implAdopt, implDiscard, pickFolder, repoInfo, initRepo };
