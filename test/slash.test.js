// 斜線指令：SLASH_RE 與各指令的參數驗證（/model /chair /compact /remember /memory /memo /goal /check /tries /perm /run /help）
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { setup, makeMeeting } = require('../test-support/setup');

const { base, S, done } = setup('slash');
after(done);
const run = (m, text, b = {}) => S.slashCommand(m, text, b);
const last = m => m.transcript[m.transcript.length - 1];

test('SLASH_RE：指令後面要是空白或結尾，大小寫要對', () => {
  for (const t of ['/model', '/model gpt x', '/memo', '/memory on', '/remember x', '/check\tnpm test', '/help', '/goal', '/run', '/perm full', '/tries 2', '/compact', '/chair turn'])
    assert.ok(S.SLASH_RE.test(t), t);
  for (const t of ['/goal-foo', '/run.js', ' /help', '/HELP', '/unknown', 'help', '/models', '/memos', '//help'])
    assert.ok(!S.SLASH_RE.test(t), t);
  assert.strictEqual(S.SLASH_RE.exec('/memory on')[1], 'memory');
});

test('/help 與舊紀錄', async () => {
  const m = makeMeeting(base);
  const r = await run(m, '/help');
  assert.strictEqual(r.code, 200);
  assert.ok(r.body.local.startsWith('斜線指令（除了 /compact 和 /memo，都不會叫 AI、不花 token）：\n/model — '));
  assert.ok(r.body.local.includes('（/goal /check /tries /perm /run 只能在實作模式的會議用）'));
  assert.ok(r.body.local.endsWith('指令選單裡 ↑↓ 選、Tab 填入。'));
  assert.deepStrictEqual(await run({ ...m, legacy: true }, '/help'), { code: 400, body: { error: '舊紀錄只能檢視，不能用斜線指令' } });
  const g = await run(m, '/goal 做完');
  assert.strictEqual(g.code, 400);
  assert.match(g.body.error, /^\/goal 只能在實作模式的會議用/);
});

test('/model：列出、驗證 agent 與模型、換模型', async () => {
  const m = makeMeeting(base);
  const list = await run(m, '/model');
  assert.strictEqual(list.code, 200);
  assert.ok(list.body.local.startsWith('這場會議目前的模型（/model claude|gpt|gemini 模型 可以換）：\nClaude（與會、總結）：Opus 5.5（opus）'));
  assert.deepStrictEqual(await run(m, '/model foo x'), { code: 400, body: { error: '用法：/model claude|gpt|gemini 模型（不認得「foo」）' } });
  assert.deepStrictEqual(await run(m, '/model gemini x'), { code: 400, body: { error: 'Gemini 沒有參加這場會議（也不是總結者），不用換模型' } });
  assert.match((await run(m, '/model gpt')).body.error, /^用法：\/model gpt 模型。GPT 可選：default（預設（codex 設定））、gpt-6.2-sol（GPT-6.2-Sol）/);
  assert.match((await run(m, '/model gpt nope')).body.error, /^GPT 沒有「nope」這個模型。可選：/);
  assert.deepStrictEqual(await run(m, '/model gpt GPT-6.2-SOL'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.models.gpt, 'gpt-6.2-sol');
  assert.strictEqual(last(m).setting, 'model');
  assert.strictEqual(last(m).text, '🤖 GPT 的模型改成 GPT-6.2-Sol（gpt-6.2-sol）');
  assert.deepStrictEqual(await run(m, '/model gpt gpt-6.2-sol'), { code: 200, body: { ok: true, local: 'GPT 已經是 GPT-6.2-Sol（gpt-6.2-sol），設定沒有改變' } });
  assert.deepStrictEqual(await run(m, '/model gpt default'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.models.gpt, '');
  assert.ok(fs.existsSync(m.file) && fs.existsSync(m.file.replace(/\.md$/, '.json')), '改設定後要存檔');
});

test('/compact：長度上限、進行中排定、正在結束時拒絕', async () => {
  const m = makeMeeting(base);
  assert.deepStrictEqual(await run(m, '/compact ' + 'x'.repeat(501)), { code: 400, body: { error: '/compact 的重點最多 500 字' } });
  m.running = true;
  assert.deepStrictEqual(await run(m, '/compact 重點A'), { code: 200, body: { ok: true, local: '會議進行中：已排定在下一次呼叫 AI 之前壓縮' } });
  assert.deepStrictEqual(m.pendingCompact, { focus: '重點A' });
  assert.deepStrictEqual(await run(m, '/compact'), { code: 200, body: { ok: true, local: '已更新排定的壓縮（下一次呼叫 AI 之前執行）' } });
  assert.strictEqual(last(m).text, '🗜️ 主持人要求壓縮較早的紀錄（排在下一次呼叫 AI 之前執行）');
  m.compactOnly = true;
  assert.deepStrictEqual(await run(m, '/compact'), { code: 409, body: { error: '正在壓縮紀錄，等它跑完再送' } });
  m.compactOnly = false; m.abort.abort();
  assert.deepStrictEqual(await run(m, '/compact'), { code: 409, body: { error: '會議正在結束，請等一下再送' } });
  const m2 = makeMeeting(base, { implBusy: true });
  assert.deepStrictEqual(await run(m2, '/compact'), { code: 409, body: { error: '正在處理採用／放棄，請等一下再送' } });
  const m3 = makeMeeting(base);
  m3.cut = 1; m3.transcript = m3.transcript.slice(0, 1); m3.cut = 1;
  m3.cut = m3.transcript.length;
  assert.deepStrictEqual(await run(m3, '/compact'), { code: 200, body: { ok: true, local: '目前沒有可以壓縮的較早紀錄' } });
});

test('/chair：顯示、改節奏、換主席', async () => {
  const m = makeMeeting(base);
  const show = await run(m, '/chair');
  assert.ok(show.body.local.startsWith('主席：關閉（設定的主席是 Claude Haiku 5.5（haiku））；共識門檻 80%；至少討論 1 輪才會提前結束'));
  assert.deepStrictEqual(await run(m, '/chair round x'), { code: 400, body: { error: '用法：/chair off|round|turn，或 /chair claude|gpt|gemini 模型' } });
  assert.deepStrictEqual(await run(m, '/chair off'), { code: 200, body: { ok: true, local: '主席已經是「關閉」，設定沒有改變' } });
  assert.deepStrictEqual(await run(m, '/chair round'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.chairMode, 'round');
  assert.strictEqual(last(m).text, '🪑 主席改成「每輪決定」（Claude Haiku 5.5（haiku））');
  assert.deepStrictEqual(await run(m, '/chair round'), { code: 200, body: { ok: true, local: '主席已經是「每輪決定」，設定沒有改變' } });
  assert.match((await run(m, '/chair foo')).body.error, /不認得「foo」/);
  assert.match((await run(m, '/chair gpt nope')).body.error, /^GPT 沒有「nope」這個模型。可選：/);
  assert.deepStrictEqual(await run(m, '/chair gemini'), { code: 200, body: { ok: true } });
  assert.deepStrictEqual(m.chair, { agent: 'gemini', model: 'gemini-4-neon-low' });
  assert.deepStrictEqual(await run(m, '/chair gemini default'), { code: 200, body: { ok: true, local: '主席已經是 Gemini Neon 低（gemini-4-neon-low），設定沒有改變' } });
});

test('/remember 與 /memory', async () => {
  const m = makeMeeting(base);
  assert.deepStrictEqual(await run(m, '/remember'), { code: 400, body: { error: '用法：/remember 要記住的事，例如 /remember 我偏好簡短、直接的回答' } });
  assert.deepStrictEqual(await run(m, '/remember ' + 'x'.repeat(501)), { code: 400, body: { error: '/remember 一次最多 500 字（目前 501 字）' } });
  assert.deepStrictEqual(await run(m, '/remember 我喜歡\n短句'), { code: 200, body: { ok: true } });
  assert.match(fs.readFileSync(S.MEM_HOST_FILE, 'utf8'), /^- 我喜歡 短句（\d{4}-\d{2}-\d{2}）\n$/);
  assert.match(last(m).text, /^🧠 主持人記住了：我喜歡 短句（這場會議沒有帶入主持人記憶/);
  assert.deepStrictEqual(await run(m, '/memory foo'), { code: 400, body: { error: '用法：/memory（顯示記憶）、/memory on|off（這場要不要帶入主持人記憶）' } });
  assert.deepStrictEqual(await run(m, '/memory off'), { code: 200, body: { ok: true, local: '這場會議本來就沒有帶入主持人記憶，設定沒有改變' } });
  assert.deepStrictEqual(await run(m, '/memory on'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.memHost, true);
  assert.deepStrictEqual(await run(m, '/memory on'), { code: 200, body: { ok: true, local: '這場會議已經有帶入主持人記憶，設定沒有改變' } });
  const show = await run(m, '/memory');
  assert.ok(show.body.local.startsWith('主持人記憶（memory/host.md，'));
  assert.ok(show.body.local.includes('這場會議帶入的專案記憶：（沒有）'));
});

test('/memo：參數、進行中、沒有發言', async () => {
  const m = makeMeeting(base);
  assert.deepStrictEqual(await run(m, '/memo x'), { code: 400, body: { error: '用法：/memo（不用加其他文字）' } });
  assert.deepStrictEqual(await run(m, '/memo'), { code: 409, body: { error: '這場會議還沒有任何發言，沒有東西可以整理' } });
  m.running = true;
  assert.deepStrictEqual(await run(m, '/memo'), { code: 409, body: { error: '會議進行中，等它結束（或按停止）再整理記憶' } });
});

const implOf = over => ({ repo: base.B, implementer: 'claude', maxFixes: 1, status: 'pending', base: '', baseBranch: '', branch: '', worktree: '',
  stat: null, commits: [], merged: null, perm: 'check', goal: '', check: '', tries: 3, lastCheck: null, approvePlan: false, proposed: null, ...over });

test('實作模式：/goal /check /tries /perm', async () => {
  const m = makeMeeting(base, { impl: implOf() });
  assert.deepStrictEqual(await run(m, '/goal'), { code: 200, body: { ok: true, local: '目標：（沒有設定）\n檢查指令：（沒有設定）\n檢查沒過最多自動重修：3 次\n權限：🔒 只跑檢查\n實作狀態：等主持人決定' } });
  assert.deepStrictEqual(await run(m, '/goal ' + 'x'.repeat(4001)), { code: 400, body: { error: '目標／完成條件最多 4000 字' } });
  assert.deepStrictEqual(await run(m, '/goal 測試要過'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.impl.goal, '測試要過');
  assert.strictEqual(last(m).text, '🎯 主持人把目標改成：測試要過');
  assert.deepStrictEqual(await run(m, '/goal off'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.impl.goal, '');
  assert.deepStrictEqual(await run(m, '/check'), { code: 400, body: { error: '用法：/check 指令（例如 /check npm test），或 /check off 取消' } });
  assert.deepStrictEqual(await run(m, '/check a\nb'), { code: 400, body: { error: '檢查指令只能寫一行' } });
  assert.deepStrictEqual(await run(m, '/check ' + 'x'.repeat(501)), { code: 400, body: { error: '檢查指令最多 500 字' } });
  assert.deepStrictEqual(await run(m, '/check npm test'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.impl.check, 'npm test');
  for (const t of ['/tries 6', '/tries -1', '/tries', '/tries 2.0'])
    assert.deepStrictEqual(await run(m, t), { code: 400, body: { error: '用法：/tries 0～5（檢查沒過時最多自動重修幾次）' } }, t);
  assert.deepStrictEqual(await run(m, '/tries 2'), { code: 200, body: { ok: true } });
  assert.deepStrictEqual(await run(m, '/tries 2'), { code: 200, body: { ok: true, local: '設定沒有改變' } });
  assert.deepStrictEqual(await run(m, '/perm weird'), { code: 400, body: { error: '用法：/perm check|auto|full' } });
  assert.deepStrictEqual(await run(m, '/perm full'), { code: 400, body: { error: '改成「完全自由」要先在頁面上確認' } });
  assert.deepStrictEqual(await run(m, '/perm full', { confirm: true }), { code: 200, body: { ok: true } });
  assert.strictEqual(m.impl.perm, 'full');
  assert.strictEqual(last(m).text, '🛡️ 權限改成 🔓 完全自由');
  assert.deepStrictEqual(await run(m, '/perm auto'), { code: 200, body: { ok: true } });
});

test('實作模式：舊會議（沒有 perm）第一次改設定才補預設值', async () => {
  const im = implOf(); delete im.perm; delete im.goal; delete im.check; delete im.tries; delete im.lastCheck;
  const m = makeMeeting(base, { impl: im });
  assert.ok((await run(m, '/goal')).body.local.includes('權限：🔒 只跑檢查（舊會議）'));
  assert.deepStrictEqual(await run(m, '/tries 3'), { code: 200, body: { ok: true, local: '設定沒有改變' } });
  assert.strictEqual(m.impl.perm, undefined);
  assert.deepStrictEqual(await run(m, '/tries 1'), { code: 200, body: { ok: true } });
  assert.strictEqual(m.impl.perm, 'check');
  assert.strictEqual(m.impl.tries, 1);
});

test('實作模式：忙碌、已結束、/run 的前置檢查', async () => {
  assert.deepStrictEqual(await run(makeMeeting(base, { impl: implOf(), implBusy: true }), '/tries 1'), { code: 409, body: { error: '正在處理採用／放棄，請等一下再送' } });
  assert.deepStrictEqual(await run(makeMeeting(base, { impl: implOf({ status: 'adopted' }) }), '/tries 1'), { code: 409, body: { error: '這場的實作已經結束（已採用／已放棄）' } });
  assert.deepStrictEqual(await run(makeMeeting(base, { impl: implOf(), running: true }), '/run'), { code: 409, body: { error: '會議進行中，等它結束（或按停止）再手動跑檢查' } });
  assert.deepStrictEqual(await run(makeMeeting(base, { impl: implOf() }), '/run'), { code: 409, body: { error: '還沒設定檢查指令（用 /check 指令 設定）' } });
  assert.deepStrictEqual(await run(makeMeeting(base, { impl: implOf({ check: 'x', status: 'planned' }) }), '/run'), { code: 409, body: { error: '還沒有實作的改動，沒有地方可以跑檢查' } });
});
