// 主席：回傳 JSON 的寬鬆解析（firstJson）與清理（cleanDecision），以及主席設定的驗證、發言順序
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const { setup, makeMeeting } = require('../test-support/setup');

const { base, S, done } = setup('chair');
after(done);
const m = makeMeeting(base, { participants: ['claude', 'gpt'] });

test('firstJson：容許前後有文字、``` 區塊、字串裡的括號和跳脫字元', () => {
  assert.deepStrictEqual(S.firstJson('好的：{"a": 1} 以上'), { a: 1 });
  assert.deepStrictEqual(S.firstJson('```json\n{"a": "}"}\n```'), { a: '}' });
  assert.deepStrictEqual(S.firstJson('{"a": "x\\"}"}'), { a: 'x"}' });
  assert.deepStrictEqual(S.firstJson('{"a": {"b": [1, {"c": 2}]}}'), { a: { b: [1, { c: 2 }] } });
  assert.deepStrictEqual(S.firstJson('{壞掉的} 然後 {"b": 2}'), { b: 2 });
  assert.strictEqual(S.firstJson('沒有 JSON'), null);
  assert.strictEqual(S.firstJson(null), null);
  assert.strictEqual(S.firstJson('{"a": 1'), null);
});

test('cleanDecision：不是物件就丟錯', () => {
  for (const v of [null, undefined, [], 'x', 3]) assert.throws(() => S.cleanDecision(m, v), /主席沒有回傳 JSON 物件/);
});

test('cleanDecision：next 只留這場的與會者、不分大小寫、去重', () => {
  const d = S.cleanDecision(m, { next: [' GPT ', 'gemini', 'gpt', 'claude', 5, null] });
  assert.deepStrictEqual(d.next, ['gpt', 'claude']);
  assert.deepStrictEqual(S.cleanDecision(m, { next: 'gpt' }).next, []);
});

test('cleanDecision：directive 只留與會者的字串、去頭尾空白、每則 ≤ 400 字', () => {
  const d = S.cleanDecision(m, { directive: { GPT: '  回應成本  ', gemini: '不是與會者', claude: 5, '': 'x' } });
  assert.deepStrictEqual(d.directive, { gpt: '回應成本' });
  assert.strictEqual(S.cleanDecision(m, { directive: { claude: 'x'.repeat(500) } }).directive.claude.length, 400);
  assert.deepStrictEqual(S.cleanDecision(m, { directive: ['gpt'] }).directive, {});
  assert.deepStrictEqual(S.cleanDecision(m, { directive: { claude: '   ' } }).directive, {});
});

test('cleanDecision：consensus 接受小數、字串、百分比，夾在 0～1', () => {
  const c = v => S.cleanDecision(m, { consensus: v }).consensus;
  assert.strictEqual(c(0.7), 0.7);
  assert.strictEqual(c('0.6'), 0.6);
  assert.strictEqual(c('70%'), 0.7);
  assert.strictEqual(c('80 %'), 0.8);
  assert.strictEqual(c(70), 0.7);
  assert.strictEqual(c(1.5), 0.015);   // 1～100 之間一律當百分比（照原本的行為）
  assert.strictEqual(c(150), 1);
  assert.strictEqual(c(-1), 0);
  assert.strictEqual(c('abc'), null);
  assert.strictEqual(c(''), null);
  assert.strictEqual(c(true), null);
  assert.strictEqual(c(undefined), null);
});

test('cleanDecision：open_issues ≤ 5 條 × 200 字，stop 只認 true／"true"，reason ≤ 300 字', () => {
  const d = S.cleanDecision(m, { open_issues: [' a ', '', 3, 'b'.repeat(300), 'c', 'd', 'e', 'f'], stop: 'true', reason: ' 理由 ' });
  assert.deepStrictEqual(d.open_issues, ['a', 'b'.repeat(200), 'c', 'd', 'e']);
  assert.strictEqual(d.stop, true);
  assert.strictEqual(d.reason, '理由');
  assert.strictEqual(S.cleanDecision(m, { stop: 'yes' }).stop, false);
  assert.strictEqual(S.cleanDecision(m, { reason: 5 }).reason, '');
  assert.strictEqual(S.cleanDecision(m, { reason: 'r'.repeat(400) }).reason.length, 300);
  assert.deepStrictEqual(S.cleanDecision(m, { open_issues: 'x' }).open_issues, []);
});

test('cleanDecision：完整範例', () => {
  const j = S.firstJson('```json\n{"next": ["gpt", "claude"], "directive": {"gpt": "請回應 Claude 對成本的質疑"}, "consensus": 0.6, "open_issues": ["成本"], "stop": false, "reason": "還有分歧"}\n```');
  assert.deepStrictEqual(S.cleanDecision(m, j), { next: ['gpt', 'claude'], directive: { gpt: '請回應 Claude 對成本的質疑' }, consensus: 0.6, open_issues: ['成本'], stop: false, reason: '還有分歧' });
});

test('主席設定：門檻、最少輪數、主席人選', () => {
  assert.strictEqual(S.cleanThreshold(0.5), 0.5);
  assert.strictEqual(S.cleanThreshold('0.9'), 0.9);
  assert.strictEqual(S.cleanThreshold(0.49), 0.8);
  assert.strictEqual(S.cleanThreshold(null), 0.8);
  assert.strictEqual(S.cleanThreshold(true), 0.8);
  assert.strictEqual(S.cleanMinRounds(3), 3);
  assert.strictEqual(S.cleanMinRounds('2'), 2);
  assert.strictEqual(S.cleanMinRounds(0), 1);
  assert.strictEqual(S.cleanMinRounds(11), 1);
  assert.strictEqual(S.cleanMinRounds(2.5), 1);
  assert.deepStrictEqual(S.chairDefaults(), { claude: 'haiku', gpt: '', gemini: 'gemini-4-neon-low' });
  assert.deepStrictEqual(S.cleanChair(null), { agent: 'claude', model: 'haiku' });
  assert.deepStrictEqual(S.cleanChair({ agent: 'gpt' }), { agent: 'gpt', model: '' });
  assert.deepStrictEqual(S.cleanChair({ agent: 'claude', model: 'sonnet' }), { agent: 'claude', model: 'sonnet' });
  assert.deepStrictEqual(S.cleanChair({ agent: 'gemini', model: 'nope' }), { agent: 'gemini', model: 'gemini-4-neon-low' });
  assert.strictEqual(S.cleanChair({ agent: 'gemini', model: 'nope' }, true), null);
  assert.strictEqual(S.cleanChair({ agent: 'x' }, true), null);
  assert.strictEqual(S.cleanChair({ agent: '__proto__' }, true), null);
  assert.deepStrictEqual(S.cleanChair({ agent: 'x' }), { agent: 'claude', model: 'haiku' });
});

test('@點名與發言順序', () => {
  const m3 = makeMeeting(base, { participants: ['claude', 'gpt', 'gemini'] });
  assert.deepStrictEqual(S.mentionsIn(m, ['@GPT 你說', '@claude 呢', '@gemini 不在', '@gpts 不算']), ['gpt', 'claude']);
  assert.deepStrictEqual(S.rotation(m3, 'gpt'), ['gemini', 'claude', 'gpt']);
  assert.deepStrictEqual(S.rotation(m3, null), ['claude', 'gpt', 'gemini']);
  assert.deepStrictEqual(S.turnOrder(m3, ['gpt', 'claude', 'gemini'], 'gpt', []), ['claude', 'gpt', 'gemini']);
  assert.deepStrictEqual(S.turnOrder(m3, ['gpt', 'claude', 'gemini'], 'gpt', ['gpt']), ['gpt', 'claude', 'gemini']);
  assert.deepStrictEqual(S.withMentions(['claude', 'gpt', 'gemini'], ['gemini']), ['gemini', 'claude', 'gpt']);
  assert.deepStrictEqual(S.withMentions(['claude', 'gpt'], []), ['claude', 'gpt']);
});
