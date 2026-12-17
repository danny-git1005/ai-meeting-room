// 測試環境：每個測試檔建一個全新的暫存資料夾（B，路徑故意含空白：參數少了引號會被拆開，golden 比對就會抓到），裡面放假的 CLI（bin/）、程式資料（app/）、暫存檔（tmp/）。
// 絕不碰專案裡真正的 config.local.json、memory/、transcripts/、data/、workspace/，也不會呼叫真的 claude／codex／agy。
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const STUB = path.join(__dirname, 'stub-cli.js');

// Windows 的環境變數名稱不分大小寫（process.env 裡可能是 Path），覆寫時要找到原本的那個鍵
function setEnv(env, key, value) {
  for (const k of Object.keys(env)) if (k.toLowerCase() === key.toLowerCase()) delete env[k];
  if (value !== undefined) env[key] = value;
}
function getEnv(env, key) {
  const k = Object.keys(env).find(x => x.toLowerCase() === key.toLowerCase());
  return k ? env[k] : undefined;
}

function makeBase(tag) {
  const B = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `aimr ${tag}-`)));
  const base = { B, bin: path.join(B, 'bin'), app: path.join(B, 'app'), tmp: path.join(B, 'tmp'), log: path.join(B, 'calls.jsonl') };
  for (const d of [base.bin, base.app, base.tmp]) fs.mkdirSync(d, { recursive: true });
  for (const n of ['claude', 'codex', 'agy']) {
    if (process.platform === 'win32') fs.writeFileSync(path.join(base.bin, n + '.cmd'), `@"${process.execPath}" "${STUB}" ${n} %*\r\n`);
    else { const f = path.join(base.bin, n); fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" ${n} "$@"\n`); fs.chmodSync(f, 0o755); }
  }
  base.agy = path.join(base.bin, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  return base;
}

// 子程序（或本程序）要用的環境：假 CLI 排在 PATH 最前面、暫存檔寫到 B/tmp、拿掉真的 Gemini API key
function stubEnv(base, extra = {}) {
  const env = { ...process.env };
  setEnv(env, 'PATH', base.bin + path.delimiter + getEnv(process.env, 'PATH'));
  setEnv(env, 'TEMP', base.tmp); setEnv(env, 'TMP', base.tmp); setEnv(env, 'TMPDIR', base.tmp);
  setEnv(env, 'GEMINI_API_KEY', undefined);
  setEnv(env, 'STUB_LOG', base.log);
  for (const [k, v] of Object.entries(extra)) setEnv(env, k, v);
  return env;
}
// 把本程序的環境換成 stubEnv（單元測試直接在本程序呼叫 CLI 時用）
function useStubEnv(base, extra) {
  const env = stubEnv(base, extra);
  for (const k of Object.keys(process.env)) if (!Object.hasOwn(env, k)) delete process.env[k];
  Object.assign(process.env, env);
}

// 安全檢查：在這個環境裡打 claude／codex 一定要叫到假的 CLI，不然整個測試停下來（避免花到真的額度）
function assertStubbed(base) {
  const env = stubEnv(base, { STUB_LOG: '' });
  const r = spawnSync('claude auth status', { shell: true, env, cwd: base.tmp, encoding: 'utf8', timeout: 20000 });
  const c = spawnSync('codex login status', { shell: true, env, cwd: base.tmp, encoding: 'utf8', timeout: 20000 });
  if (!/"authMethod": "stub"/.test(r.stdout || '') || !/Logged in using ChatGPT/.test(c.stdout || ''))
    throw new Error('假的 CLI 沒有接上（PATH 設定有問題），為了不呼叫真的 CLI，停止測試');
}

const DEFAULT_CFG = base => ({ timeoutSec: 60, gemini: { via: 'agy', agyPath: base.agy, apiKey: '' }, chair: { timeoutSec: 30 } });
function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v;
  return out;
}
// 寫測試用的設定檔（在 B/app 裡，絕不是專案的 config.local.json）
function writeConfig(base, over = {}) {
  const cfg = merge(DEFAULT_CFG(base), over);
  fs.writeFileSync(path.join(base.app, 'config.local.json'), JSON.stringify(cfg, null, 2));
  return cfg;
}

function readCalls(base) {
  try { return fs.readFileSync(base.log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}
function clearCalls(base) { try { fs.rmSync(base.log, { force: true }); } catch {} }

// 建一個有一次 commit 的 git repo（實作模式用）
function makeRepo(base, name) {
  const dir = path.join(base.B, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.txt'), 'hello\n');
  const g = a => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.fsmonitor=false', '-c', 'core.useBuiltinFSMonitor=false', ...a], { stdio: 'pipe' });
  // core.fsmonitor／core.useBuiltinFSMonitor=false：系統或使用者設定開了 fsmonitor 時，git 會在 repo 留下常駐程式，鎖住暫存資料夾刪不掉
  g(['init', '-q']); g(['config', 'core.fsmonitor', 'false']); g(['config', 'core.useBuiltinFSMonitor', 'false']); g(['symbolic-ref', 'HEAD', 'refs/heads/main']); g(['add', '-A']); g(['commit', '-q', '-m', 'init']);
  return dir;
}

function cleanup(base) { try { fs.rmSync(base.B, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }

module.exports = { REPO, makeBase, stubEnv, useStubEnv, assertStubbed, writeConfig, readCalls, clearCalls, makeRepo, cleanup, setEnv, getEnv };
