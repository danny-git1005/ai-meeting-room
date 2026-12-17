// 假的 claude／codex／agy：測試時放在 PATH 最前面，代替真的 CLI（不會花任何額度）。
// 每次被呼叫都把 { name, args, stdin, cwd } 記一行到 STUB_LOG，再依參數和輸入回一個固定的假回覆。
// 用法（由 test-support/env.js 產生的 .cmd 呼叫）：node stub-cli.js <claude|codex|agy> ...參數
'use strict';
const fs = require('fs'), path = require('path');
const [name, ...args] = process.argv.slice(2);
if (!['claude', 'codex', 'agy'].includes(name)) process.exit(0);   // 不是被當成 CLI 呼叫（例如被測試執行器直接載入）就什麼都不做
const arg = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const log = rec => { if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(rec) + '\n'); };
const out = s => process.stdout.write(s);

// 不需要讀 stdin 的指令（狀態檢查：呼叫端不會關掉 stdin）
const noStdin = (name === 'claude' && args[0] === 'auth') || (name === 'codex' && args[0] === 'login') || (name === 'agy' && args[0] === '--version');
if (noStdin) main('');
else {
  const chunks = [];
  process.stdin.on('data', d => chunks.push(d));
  process.stdin.on('end', () => main(Buffer.concat(chunks).toString('utf8')));
}

// 主席：從提示詞裡的「與會者（id：名稱）：」找出與會者，回一個固定格式的決策
function chairReply(text) {
  if (text.includes('[badchair]')) return '我覺得大家講得都很好。（沒有 JSON）';
  const line = /與會者（id：名稱）：(.+)/.exec(text)?.[1] || '';
  const ids = [...line.matchAll(/(claude|gpt|gemini)：/g)].map(x => x[1]);
  const next = [...ids].reverse();
  return '好的，安排如下：\n```json\n' + JSON.stringify({
    next, directive: next.length ? { [next[0]]: '請回應前一位的論點' } : {},
    consensus: text.includes('[early]') ? 0.95 : 0.5, open_issues: ['尚待釐清的問題'], stop: false, reason: '測試安排',
  }) + '\n```';
}
const MEMORY_REPLY = '{"decisions": ["決議甲"], "facts": ["事實乙"], "todos": ["待辦丙"]}';
// 一般發言：依提示詞的種類回不同的固定文字
function speakReply(who, text) {
  if (text.startsWith('你是會議記錄員。請把')) return `（${who} 摘要）各方觀點已整理。`;
  if (text.includes('審查規則：')) return `${who} 看過改動了，沒有問題。\n結論：通過`;
  if (text.includes('會議記錄者的身分')) return `${who} 的總結：大家同意先做小步驟。`;
  const draw = text.includes('[draw]') && text.includes('SVG 規則') && who === 'Claude'
    ? '\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900"><rect x="10" y="10" width="100" height="50" onclick="x()"/><text x="20" y="40" font-family="sans-serif" font-size="24">流程</text></svg>\n```' : '';
  return `這是 ${who} 的發言。${draw}`;
}
// 實作者：在工作區寫一個檔案（每次多一行），讓分支有改動可以提交
function implWork(dir) {
  const f = path.join(dir, 'stub-change.txt');
  let old = ''; try { old = fs.readFileSync(f, 'utf8'); } catch {}
  fs.writeFileSync(f, old + `change ${old.split('\n').filter(Boolean).length + 1}\n`);
}

function main(stdin) {
  log({ name, args, stdin, cwd: process.cwd() });
  if (name === 'claude') return claude(stdin);
  if (name === 'codex') return codex(stdin);
  if (name === 'agy') return agy(stdin);
  process.exitCode = 2;
}

function claude(stdin) {
  if (args[0] === 'auth') return out('{"loggedIn": true, "authMethod": "stub"}\n');
  const sys = path.basename(arg('--system-prompt-file') || '');
  const impl = arg('--append-system-prompt-file');
  const stream = arg('--output-format') === 'stream-json';
  let prompt = stdin;
  if (arg('--input-format') === 'stream-json') {
    const j = JSON.parse(stdin.trim());
    prompt = j.message.content.find(c => c.type === 'text').text;
  }
  let text;
  if (impl) { implWork(process.cwd()); text = 'Claude 已修改 stub-change.txt'; }
  else if (sys === 'system-chair.txt') text = chairReply(prompt);
  else if (sys === 'system-memory.txt') text = MEMORY_REPLY;
  else text = speakReply('Claude', prompt);
  const result = { type: 'result', is_error: false, result: text,
    usage: { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 5 },
    modelUsage: { 'stub-main': { inputTokens: 7, cacheCreationInputTokens: 1, cacheReadInputTokens: 4, outputTokens: 6 },
                  'stub-search': { inputTokens: 100, outputTokens: 20 } } };
  if (stream) out(JSON.stringify({ type: 'system', subtype: 'init' }) + '\n' + JSON.stringify(result) + '\n');
  else out('warning line before json\n' + JSON.stringify(result));
}

function codex(stdin) {
  if (args[0] === 'login') return out('Logged in using ChatGPT\n');
  if (args[0] === 'mcp') return out('[{"name": "foo-server", "enabled": true}, {"name": "off_server", "enabled": false}, {"name": "bad name!"}]\n');
  const o = arg('-o');
  const mi = args.find(a => a.startsWith('model_instructions_file='))?.match(/'(.*)'/)?.[1] || '';
  const sys = path.basename(mi);
  const impl = arg('--sandbox') !== 'read-only';
  let text;
  if (impl) { implWork(arg('-C') || process.cwd()); text = 'GPT 已修改 stub-change.txt'; }
  else if (sys === 'system-chair.txt') text = chairReply(stdin);
  else if (sys === 'system-memory.txt') text = MEMORY_REPLY;
  else text = speakReply('GPT', stdin);
  if (o) fs.writeFileSync(o, text + '\n');
  out(JSON.stringify({ type: 'thread.started' }) + '\n' +
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 6 } }) + '\n' +
      (impl ? JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 1, output_tokens: 1 } }) + '\n' : ''));
}

function agy(stdin) {
  if (args[0] === '--version') return out('agy 0.0.0-stub\n');
  const agent = arg('--agent');
  const content = JSON.parse(stdin.trim()).message.content;
  if (process.env.STUB_AGY_FAIL) { out(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'stub agy failure' } }) + '\n'); return; }
  if (agent && process.env.STUB_AGY_UNKNOWN_AGENT) { out(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: `unknown agent: ${agent}` } }) + '\n'); return; }
  const role = agent ? agent : content.startsWith('You are the chair') ? 'ai-meeting-chair' : content.startsWith('You extract durable notes') ? 'ai-meeting-memory' : 'ai-meeting';
  const text = role === 'ai-meeting-chair' ? chairReply(content) : role === 'ai-meeting-memory' ? MEMORY_REPLY : speakReply('Gemini', content);
  out(JSON.stringify({ event: 'start' }) + '\n' +
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text, usage: { input_tokens: 30, cache_read_tokens: 5, output_tokens: 7 } } }) + '\n');
}
