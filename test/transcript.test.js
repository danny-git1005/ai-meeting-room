// 送給 AI 的會議紀錄（transcriptText）：主題 → 較早內容的摘要 → 摘要範圍內的主持人原話 → 最近的發言原文
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const { setup, makeMeeting } = require('../test-support/setup');

const { base, S, done } = setup('transcript');
after(done);

const T = [
  { agent: null, speaker: '主持人', text: '主題：要不要拆模組', round: null },
  { agent: 'claude', speaker: 'Claude', text: '我贊成拆。', round: 1 },
  { agent: null, speaker: '主持人', text: '請考慮測試。', round: null },
  { agent: null, speaker: '檢查指令', text: '`npm test` ✅ 通過', round: null, phase: 'check' },
  { agent: 'gpt', speaker: 'GPT', text: '先寫測試。', round: 1, drew: 2 },
  { agent: 'claude', speaker: 'Claude（總結）', text: '總結：先測試再拆。', round: null },
];

test('entryText：發言者、內容、畫圖數', () => {
  assert.strictEqual(S.entryText(T[1]), '【Claude】\n我贊成拆。');
  assert.strictEqual(S.entryText(T[4]), '【GPT】\n先寫測試。\n（在白板上畫了 2 張圖）');
});

test('沒有摘要：全部原文照順序', () => {
  const m = makeMeeting(base, { transcript: T, cut: 1, summary: '' });
  assert.strictEqual(S.transcriptText(m), T.map(S.entryText).join('\n\n'));
});

test('有摘要：主題、摘要、摘要範圍內主持人的原話（不含檢查指令結果）、最近原文', () => {
  const m = makeMeeting(base, { transcript: T, cut: 4, summary: '- Claude 贊成拆' });
  assert.strictEqual(S.transcriptText(m), [
    '【主持人】\n主題：要不要拆模組',
    '【較早討論的摘要】\n- Claude 贊成拆',
    '【主持人】\n請考慮測試。',
    '（以下是最近的發言原文）',
    '【GPT】\n先寫測試。\n（在白板上畫了 2 張圖）',
    '【Claude（總結）】\n總結：先測試再拆。',
  ].join('\n\n'));
});

test('有摘要但摘要範圍內沒有主持人的話', () => {
  const m = makeMeeting(base, { transcript: T, cut: 2, summary: 'S' });
  assert.strictEqual(S.transcriptText(m), ['【主持人】\n主題：要不要拆模組', '【較早討論的摘要】\nS', '（以下是最近的發言原文）', ...T.slice(2).map(S.entryText)].join('\n\n'));
});
