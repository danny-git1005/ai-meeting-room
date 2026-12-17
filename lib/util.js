// 共用的小工具：執行子程序（CLI）、原子寫檔、從模型回覆找 JSON、時間與 token 的格式
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { WORKSPACE } = require('./config');

// ---------- 執行子程序 ----------
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else child.kill('SIGKILL');
}

// 以 stdin 傳入 prompt，避免 Windows 命令列引號與中文編碼問題
function runCli(cmd, args, input, { timeoutSec, signal, cwd = WORKSPACE }) {   // cwd：實作模式改在 worktree 裡執行
  return new Promise((resolve, reject) => {
    const child = spawn([cmd, ...args].join(' '), {
      cwd, shell: true, windowsHide: true,
      env: { ...process.env, NO_COLOR: '1' },
    });
    let out = '', err = '', done = false;
    // 失敗時錯誤物件也帶著已收到的 stdout（agy 要從裡面找對話 id 來清掉）
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); if (v instanceof Error) v.out = out; fn(v); } };
    const timer = setTimeout(() => { killTree(child); finish(reject, new Error(`超過 ${timeoutSec} 秒沒有回應`)); }, timeoutSec * 1000);
    const onAbort = () => { killTree(child); finish(reject, new Error('已停止')); };
    signal?.addEventListener('abort', onAbort);
    child.stdout.on('data', d => out += d.toString('utf8'));
    child.stderr.on('data', d => err += d.toString('utf8'));
    child.on('error', e => finish(reject, e));
    child.on('close', code => {
      if (code === 0) finish(resolve, { out, err });
      else finish(reject, new Error((err || out).trim().split('\n').slice(-5).join('\n') || `結束代碼 ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
  });
}

// 狀態檢查用：跑一行指令，20 秒內回傳 { code, s }（stdout + stderr）；找不到指令或逾時 code = -1
function quick(cmdline) {
  return new Promise(resolve => {
    const c = spawn(cmdline, { shell: true, windowsHide: true, cwd: WORKSPACE });
    let s = '';
    c.stdout.on('data', d => s += d); c.stderr.on('data', d => s += d);
    const t = setTimeout(() => { killTree(c); resolve({ code: -1, s }); }, 20000);
    c.on('close', code => { clearTimeout(t); resolve({ code, s: s.toString() }); });
    c.on('error', () => { clearTimeout(t); resolve({ code: -1, s }); });
  });
}

// 先寫暫存檔再改名，避免寫到一半當掉留下壞掉的 JSON
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, file); }
    catch { fs.writeFileSync(file, text, 'utf8'); }   // Windows 檔案被占用時退回直接寫
  } finally { if (fs.existsSync(tmp)) fs.rm(tmp, { force: true }, () => {}); }   // 失敗也不要留下 .tmp
}

// 從模型回覆找出第一個完整的 {...}（容許前後有說明文字或 ``` 區塊）
function firstJson(text) {
  const s = String(text || '');
  for (let st = s.indexOf('{'), n = 0; st >= 0 && n < 20; st = s.indexOf('{', st + 1), n++) {
    let depth = 0, inStr = false, escp = false;
    for (let i = st; i < s.length; i++) {
      const ch = s[i];
      if (inStr) { if (escp) escp = false; else if (ch === '\\') escp = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { try { return JSON.parse(s.slice(st, i + 1)); } catch { break; } }
    }
  }
  return null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad2 = n => String(n).padStart(2, '0');
const fmtTime = d => `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const fmtTok = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
const usageLine = u => `輸入 ${fmtTok(u.input)}${u.cached ? `（快取 ${fmtTok(u.cached)}）` : ''}／輸出 ${fmtTok(u.output)}`;
// 主題的第一行（提交訊息、記憶標題用）
const topicShort = m => m.topic.split('\n')[0].trim().slice(0, 50);
// 主持人填的路徑：去掉頭尾空白和整段包住的引號
const unquotePath = raw => String(raw || '').trim().replace(/^"(.*)"$/, '$1');
// 完整路徑（Windows：磁碟機代號或 UNC）
const isFullPath = p => process.platform === 'win32' ? /^([a-zA-Z]:[\\/]|\\\\[^\\])/.test(p) : path.isAbsolute(p);

module.exports = { killTree, runCli, quick, writeAtomic, firstJson, sleep, pad2, fmtTime, fmtTok, usageLine, topicShort, unquotePath, isFullPath };
