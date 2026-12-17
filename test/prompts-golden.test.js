// 提示詞（與會者發言、總結、接續討論、主席、實作、審查、會後記憶整理）：跟重構前錄下的 golden 逐字比對
'use strict';
const { test, after } = require('node:test');
const fs = require('fs'), path = require('path');
const { setup, makeMeeting } = require('../test-support/setup');
const { makeNormalizer } = require('../test-support/normalize');
const { checkGolden } = require('../test-support/golden');

const { base, S, done } = setup('prompts');
after(done);
const N = makeNormalizer(base);
const A = S.AGENTS;

const talk = [
  { agent: null, speaker: '主持人', text: '主題：要不要拆 server.js？', round: null },
  { agent: 'claude', speaker: 'Claude', text: '我贊成拆成模組。', round: 1 },
  { agent: 'gpt', speaker: 'GPT', text: '先補測試再拆。', round: 1, drew: 1 },
  { agent: null, speaker: '主持人', text: '@Gemini 你怎麼看？', round: null },
  { agent: 'gemini', speaker: 'Gemini', text: '同意，先測試。', round: 1 },
  { agent: 'claude', speaker: 'Claude（總結）', text: '總結：先寫特性測試，再拆模組。', round: null },
];
const wbItems = [{ id: 'b1', kind: 'stroke', author: 'host', c: '#222222', w: 4, pts: [[1, 2, 0.5]] },
  { id: 'b2', kind: 'svg', author: 'claude', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect/></svg>' }];
const implBase = (over = {}) => ({ repo: base.B, implementer: 'gpt', maxFixes: 1, status: 'pending', base: 'a'.repeat(40), baseBranch: 'main', branch: 'ai-meeting/20261217-1200_x',
  worktree: path.join(base.B, 'wt'), stat: { files: [{ path: 'a.js', add: 3, del: 1 }], count: 1, add: 3, del: 1, text: ' a.js | 4 +++-\n 1 file changed' },
  commits: [{ sha: 'b'.repeat(40), msg: 'x', at: '' }], merged: null, ...over });

test('提示詞跟重構前一樣', () => {
  const out = [];
  const add = (name, text) => out.push({ case: name, text: N.str(text) });
  const M = over => makeMeeting(base, { participants: ['claude', 'gpt', 'gemini'], transcript: talk.slice(0, 5), ...over });

  // ---- 與會者發言（buildPrompt(m, agent, round, isSummary, hasImage, cont, useBoard, cr, planRevise, ci)） ----
  const first = M({ transcript: talk.slice(0, 1) });
  add('第一位發言', S.buildPrompt(first, A.claude, 1, false, false, 0, false));
  add('第 2 輪', S.buildPrompt(M(), A.gpt, 2, false, false, 0, false));
  add('最後一輪', S.buildPrompt(M({ rounds: 2 }), A.gemini, 2, false, false, 0, false));
  add('辯論、英文、字數、參考資料、上網', S.buildPrompt(M({ style: 'debate', lang: 'English', length: 400, web: true,
    files: [{ path: 'docs/a.md', content: '內容 A' }, { path: 'b.txt', content: '內容 B' }] }), A.claude, 2, false, false, 0, false));
  add('不認得的 style', S.buildPrompt(M({ style: 'nope' }), A.claude, 2, false, false, 0, false));
  add('白板（文字版）', S.buildPrompt(M({ board: true, wb: { items: wbItems, seq: 2 } }), A.gemini, 2, false, false, 0, true));
  add('白板（附圖）', S.buildPrompt(M({ board: true, wb: { items: wbItems, seq: 2 } }), A.claude, 2, false, true, 0, true));
  add('白板開著但是空的', S.buildPrompt(M({ board: true }), A.claude, 2, false, false, 0, true));
  add('總結', S.buildPrompt(M(), A.claude, null, true, false, 0, false));
  add('總結（實作會議）', S.buildPrompt(M({ impl: implBase({ goal: '測試要過', check: 'npm test' }) }), A.claude, null, true, false, 0, false));
  add('修訂實作方案', S.buildPrompt(M({ impl: implBase() }), A.claude, null, true, false, 1, false, null, true));
  add('接續討論（1 輪）', S.buildPrompt(M(), A.gpt, null, false, false, 1, false, { r: 1, n: 1 }));
  add('接續討論多輪：第 1 輪', S.buildPrompt(M(), A.gpt, null, false, false, 2, false, { r: 1, n: 3 }));
  add('接續討論多輪：中間', S.buildPrompt(M(), A.gpt, null, false, false, 2, false, { r: 2, n: 3 }));
  add('接續討論多輪：最後一輪', S.buildPrompt(M(), A.gpt, null, false, false, 2, false, { r: 3, n: 3 }));
  add('主席指示', S.buildPrompt(M({ rounds: 3 }), A.claude, 2, false, false, 0, false, null, false, { directive: '請回應 GPT', issues: ['成本', '時程'] }));
  add('主席指示（最後一輪、directive 不是字串）', S.buildPrompt(M({ rounds: 2 }), A.claude, 2, false, false, 0, false, null, false, { directive: 5, issues: [] }));
  add('主席指示（總結時不加）', S.buildPrompt(M(), A.claude, null, true, false, 0, false, null, false, { directive: 'x', issues: ['y'] }));
  add('有摘要', S.buildPrompt(M({ summary: '- 早期摘要', cut: 3 }), A.claude, 2, false, false, 0, false));

  // ---- 帶入記憶 ----
  fs.mkdirSync(path.dirname(S.MEM_HOST_FILE), { recursive: true });
  fs.writeFileSync(S.MEM_HOST_FILE, '主持人偏好：簡短\n');
  fs.mkdirSync(S.MEM_PROJECTS, { recursive: true });
  fs.writeFileSync(path.join(S.MEM_PROJECTS, '專案甲.md'), '# 專案甲\n## 決議\n- 用 Node\n');
  const mem = M({ memHost: true, memoryRefs: ['專案甲'] });
  add('帶入記憶的發言', S.buildPrompt(mem, A.claude, 2, false, false, 0, false));

  // ---- 主席 ----
  const ctx = (over = {}) => ({ mode: 'round', round: 2, max: 3, done: 1, cont: 0, last: null, canStop: true, ...over });
  const host = [talk[3]];
  add('主席：每輪', S.chairPrompt(M(), ctx(), [], []));
  add('主席：每次發言、剛講完的人', S.chairPrompt(M(), ctx({ mode: 'turn', last: 'gpt' }), [], []));
  add('主席：每次發言、還沒有人講', S.chairPrompt(M(), ctx({ mode: 'turn', last: null }), [], []));
  add('主席：接續討論、主持人點名、待解問題、實作會議、記憶', S.chairPrompt({ ...mem, agenda: ['成本'], impl: implBase() }, ctx({ cont: 2, max: 2, done: 0, round: 1 }), host, ['gemini']));

  // ---- 實作與審查 ----
  const im = (over = {}) => M({ impl: implBase(over) });
  add('實作：初次（check，舊紀錄沒有 plan 欄位 → 用最後一則總結）', S.implPrompt(M({ transcript: talk, impl: implBase({ perm: 'check' }) }), 'impl'));
  add('實作：初次（auto，有目標、檢查指令、核准的方案）', S.implPrompt(im({ perm: 'auto', goal: '測試要過', check: 'npm test', plan: { text: '方案內容', by: 'Claude（總結）', at: '', approved: true } }), 'impl'));
  add('實作：plan 是 null（沒有總結）', S.implPrompt(im({ perm: 'full', plan: null }), 'impl'));
  add('實作：依審查修正', S.implPrompt(im({ perm: 'check', plan: null }), 'fix', { pass: 1, n: 1, text: '【Claude】\n請修正 X' }));
  add('實作：依檢查修正', S.implPrompt(im({ perm: 'auto', plan: null, check: 'npm test' }), 'checkfix', { n: 2, c: { ok: false, code: 1, ms: 1234, timedOut: false, cmd: 'npm test', out: 'FAIL', at: '' } }));
  add('實作：依檢查修正（逾時、沒有輸出）', S.implPrompt(im({ perm: 'auto', plan: null }), 'checkfix', { n: 1, c: { ok: false, code: null, ms: 5000, timedOut: true, cmd: 'x', out: '', at: '' } }));
  add('實作：依主持人要求修改（有參考資料、記憶）', S.implPrompt({ ...mem, files: [{ path: 'a.md', content: 'x' }], impl: implBase({ plan: null }) }, 'revise', { text: '改成 Y' }));
  const said = [...talk, { agent: 'gpt', speaker: 'GPT（實作）', text: '我改了 a.js', round: null, phase: 'impl' }];
  add('審查', S.reviewPrompt(M({ transcript: said, impl: implBase({ plan: null }) }), 'claude', 1, { text: 'diff --git a/a.js b/a.js\n+x', truncated: false }));
  add('審查（目標、檢查結果、diff 太長）', S.reviewPrompt(M({ transcript: said, impl: implBase({ plan: null, goal: '要快', lastCheck: { ok: true, code: 0, ms: 100, timedOut: false, cmd: 'npm test', out: 'ok'.repeat(2000), at: '' } }) }), 'gemini', 2, { text: 'diff', truncated: true }));
  add('審查（沒有 stat、沒有說明）', S.reviewPrompt(M({ impl: implBase({ plan: null, stat: null }) }), 'claude', 1, { text: '', truncated: false }));

  // ---- 會後整理記憶 ----
  add('記憶整理：有總結', S.memPrompt(M({ transcript: [...talk, { agent: null, speaker: '主持人', text: '設定', round: null, setting: 'model' }] })));
  add('記憶整理：沒有總結', S.memPrompt(M()));
  add('記憶整理：實作會議', S.memPrompt(M({ transcript: said, impl: implBase({ status: 'pending' }) })));

  checkGolden('prompts', out);
});
