// 安全相關：實作權限的 fail-closed、sameOrigin／sameHost、紀錄路徑、白板 SVG 清理、從紀錄讀回的實作狀態
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { setup, makeMeeting, UNIT_PORT } = require('../test-support/setup');
const { readCalls, clearCalls } = require('../test-support/env');
const { makeNormalizer } = require('../test-support/normalize');

const { base, S, done } = setup('security');
after(done);
const N = makeNormalizer(base);

async function implArgs(implementer, perm) {
  const wt = path.join(base.B, 'wt-' + implementer);
  fs.mkdirSync(wt, { recursive: true });
  const m = makeMeeting(base, { participants: ['claude', 'gpt'], impl: { implementer, perm, worktree: wt, branch: 'ai-meeting/x' } });
  if (perm === undefined) delete m.impl.perm;
  clearCalls(base);
  const r = await S.implCall(m, '請實作');
  const calls = readCalls(base).filter(c => c.args[0] !== 'mcp');
  assert.strictEqual(calls.length, 1);
  return { args: N.walk(calls[0].args), stdin: calls[0].stdin, r };
}

test('IMPL_PERMS：只有 check／auto／full 三種', () => {
  assert.deepStrictEqual(Object.keys(S.IMPL_PERMS), ['check', 'auto', 'full']);
});

test('實作權限 fail-closed：不認得的等級（或沒有等級）一律照最嚴格的 check 執行', async () => {
  for (const who of ['claude', 'gpt']) {
    const strict = await implArgs(who, 'check');
    for (const p of ['weird', 'FULL', '__proto__', 'toString', undefined]) {
      const x = await implArgs(who, p);
      assert.deepStrictEqual(x.args, strict.args, `${who} perm=${p}`);
      assert.strictEqual(x.stdin, strict.stdin, `${who} perm=${p}`);
    }
    if (who === 'claude') {
      assert.ok(strict.args.includes('--restricted'));
      assert.strictEqual(strict.args[strict.args.indexOf('--permission-mode') + 1], 'acceptEdits');
      assert.strictEqual(strict.args[strict.args.indexOf('--disallowedTools') + 1], 'Bash,WebFetch,WebSearch');
    } else {
      assert.strictEqual(strict.args[strict.args.indexOf('--sandbox') + 1], 'workspace-write');
      assert.ok(strict.args.includes('sandbox_workspace_write.network_access=false'));
      assert.ok(strict.args.includes('web_search=disabled'));
      assert.ok(strict.args.includes('mcp_servers.foo-server.enabled=false'));
      assert.ok(!strict.args.some(a => a.includes('off_server') || a.includes('bad name')));
    }
  }
});

test('從紀錄讀回的實作狀態：不認得的權限等級當作舊紀錄（沒有 perm）', () => {
  const id = '20261217-1200_x';
  const x = { repo: base.B, implementer: 'claude', status: 'pending', perm: 'weird', branch: 'ai-meeting/20261217-1200_x' };
  const im = S.cleanImpl(x, id);
  assert.strictEqual(Object.hasOwn(im, 'perm'), false);
  assert.strictEqual(im.status, 'planned');   // 沒有 base／worktree，不能當成等主持人決定
  assert.strictEqual(S.cleanImpl({ ...x, implementer: 'gemini' }, id), null);
  assert.strictEqual(S.cleanImpl({ ...x, repo: 'relative/path' }, id), null);
  assert.strictEqual(S.cleanImpl({ ...x, branch: 'ai-meeting/other' }, id).branch, '');
  assert.strictEqual(S.cleanImpl({ ...x, branch: 'main' }, id).branch, '');
  assert.strictEqual(S.cleanImpl({ ...x, perm: 'auto', check: 'a\nb' }, id).check, '');
  assert.strictEqual(S.cleanImpl({ ...x, perm: 'auto', tries: 9 }, id).tries, 5);
  assert.strictEqual(S.cleanImpl({ ...x, maxFixes: 9 }, id).maxFixes, 3);
});

test('sameOrigin：沒有 Origin，或是本機這個埠', () => {
  const o = origin => S.sameOrigin({ headers: origin === undefined ? {} : { origin } });
  assert.strictEqual(String(S.PORT), UNIT_PORT);
  assert.strictEqual(o(undefined), true);
  assert.strictEqual(o(`http://localhost:${UNIT_PORT}`), true);
  assert.strictEqual(o(`http://127.0.0.1:${UNIT_PORT}`), true);
  for (const v of ['http://localhost:1', 'http://evil.example', 'null', `https://localhost:${UNIT_PORT}`, `http://localhost:${UNIT_PORT}.evil.example`, `http://[::1]:${UNIT_PORT}`])
    assert.strictEqual(o(v), false, v);
});

test('sameHost：Host 要是本機這個埠（擋 DNS rebinding）', () => {
  const h = host => S.sameHost({ headers: host === undefined ? {} : { host } });
  assert.strictEqual(h(`localhost:${UNIT_PORT}`), true);
  assert.strictEqual(h(`127.0.0.1:${UNIT_PORT}`), true);
  assert.strictEqual(h(`LOCALHOST:${UNIT_PORT}`), true);
  for (const v of [undefined, '', 'localhost', `evil.example:${UNIT_PORT}`, `localhost:${UNIT_PORT}0`, `127.0.0.1.evil:${UNIT_PORT}`])
    assert.strictEqual(h(v), false, String(v));
});

test('meetingPath：不接受路徑字元與 ..', () => {
  const T = path.join(base.app, 'transcripts');
  assert.strictEqual(S.meetingPath('20261217-1200_主題', '.md'), path.join(T, '20261217-1200_主題.md'));
  for (const v of ['', null, undefined, '..', '../x', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a|b', 'a\u0000b', 'a\nb', 'x'.repeat(201), 'a..b'])
    assert.strictEqual(S.meetingPath(v, '.md'), null, JSON.stringify(v));
});

test('cleanSvg／extractSvgs：拿掉 script、事件屬性、外部連結，根元素統一成 1200×900', () => {
  const c = S.cleanSvg('<svg width="10" height="10" data-replace="true"><script>alert(1)</script><foreignObject><b>x</b></foreignObject><rect onclick="x()" onload=y /><a href="http://evil">a</a><use xlink:href="#ok"/><use href=\'javascript:1\'/></svg>');
  assert.strictEqual(c.replace, true);
  assert.strictEqual(c.svg, '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900"><rect /><a>a</a><use xlink:href="#ok"/><use/></svg>');
  assert.strictEqual(S.cleanSvg('<svg>' + 'x'.repeat(80000) + '</svg>'), null);
  const e = S.extractSvgs('看圖：\n```svg\n<?xml version="1.0"?>\n<svg viewBox="0 0 10 10"><rect/></svg>\n```\n\n\n\n結束 <svg><circle/></svg>');
  assert.strictEqual(e.text, '看圖：\n\n結束');
  assert.deepStrictEqual(e.svgs.map(s => s.svg), ['<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 10 10"><rect/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900"><circle/></svg>']);
});

test('cleanWb：從檔案讀回的白板丟掉壞掉的項目', () => {
  const wb = S.cleanWb({ seq: 3, items: [{ id: 'b1', kind: 'stroke', pts: [[1, 2], [99999, -5, 2]], c: 'red', w: 500 }, { id: 'b9', kind: 'svg', author: 'claude', svg: '<svg></svg>' },
    { id: 5, kind: 'stroke', pts: [] }, { id: 'b2', kind: 'nope' }, null] });
  assert.deepStrictEqual(wb, { seq: 9, items: [{ id: 'b1', kind: 'stroke', author: 'host', c: '#222222', w: 80, pts: [[1, 2, 0.5], [1200, 0, 1]] },
    { id: 'b9', kind: 'svg', author: 'claude', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900"></svg>' }] });
  assert.deepStrictEqual(S.cleanWb(null), { items: [], seq: 0 });
});

test('verdictOf：取最後一個「結論：通過／需要修改」', () => {
  assert.strictEqual(S.verdictOf('blah\n結論：通過'), 'pass');
  assert.strictEqual(S.verdictOf('結論：通過\n...\n**結論：需要修改**'), 'fix');
  assert.strictEqual(S.verdictOf('結論: 「通過」'), 'pass');
  assert.strictEqual(S.verdictOf('沒有結論'), null);
});
