// ---------- 長期記憶：會後整理（便宜模型）、存／略過記憶候選、/api/memory/… ----------
// 記憶檔案本身、驗證和放進提示詞的方式在 memory.js
'use strict';
const { loadConfig, displayPath } = require('./config');
const { firstJson, topicShort } = require('./util');
const { state, broadcast, sendRaw } = require('./state');
const { callAgent } = require('./agents');
const { memPrompt, latestSummary } = require('./prompts');
const { chairOn, cleanChair, chairName } = require('./chair');
const { addUsage, saveTranscript, addEntry, apiNoter } = require('./transcript');
const { readBody } = require('./http');
const {
  MEM_HOST_FILE, MEM_HOST_MAX, MEM_PROJECT_MAX, MEM_INJECT_MAX, MEM_ITEM_MAX, MEM_ITEMS_MAX, MEM_GROUPS, MEM_NAME_ERR,
  memName, memProjectPath, memRead, memVer, memWrite, memTrash, memExists, memList, memDate, memItemsLenient, memItemsStrict, memCount, memCandPublic, memNameFrom, memText,
} = require('./memory');

// 整理這場會議要記住的事：主席開著就用主席的模型，否則 Claude haiku；只輸出 JSON（role: 'memory'）
async function memExtract(m, manual) {
  const cfg = loadConfig(), ab = m.abort.signal;
  const who = chairOn(m) ? cleanChair(m.chair, false, cfg) : { agent: 'claude', model: 'haiku' };
  broadcast({ type: 'memoing', agent: who.agent, model: who.model, ...(manual ? { manual: true } : {}) });
  m.memExtracting = true;
  try {
    const res = await callAgent(who.agent, { prompt: memPrompt(m), cfg, timeoutSec: cfg.chair.timeoutSec, role: 'memory', signal: ab, model: who.model,
      onNote: note => broadcast({ type: 'note', text: `記憶整理：${note}` }), images: [], web: false, apiNote: apiNoter(m, '記憶整理：') });
    addUsage(m, 'memory', res.usage || { input: 0, cached: 0, output: 0 });
    const items = memItemsLenient(firstJson(res.text));
    if (ab.aborted) return;
    if (!memCount(items)) { broadcast({ type: 'note', text: '🧠 這場會議沒有整理出需要記住的決議、事實或待辦' }); return; }
    const suggest = (m.memoryRefs || []).find(memExists) || memNameFrom(m.topic);   // 預設存到這場帶入的第一份專案記憶，沒有就用主題當名稱
    m.memCandidates = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), status: 'pending', items, suggest, by: chairName(who), at: new Date().toISOString() };
    broadcast({ type: 'memcand', cand: memCandPublic(m.memCandidates) });
    saveTranscript(m);
  } catch (e) {
    if (ab.aborted) return;
    broadcast({ type: 'note', text: `🧠 整理記憶沒有成功（${String(e?.message || e).replace(/\s+/g, ' ').slice(0, 160)}），會議不受影響；之後可以打 /memo 再試一次` });
  } finally { m.memExtracting = false; }
}
async function autoMemo(m, from) {
  if (!m.memExtract || m.abort.signal.aborted) return;
  if (m.impl ? m.impl.status !== 'pending' : !latestSummary(m, from)) return;   // 一般會議：這次有總結；實作會議：實作跑完、等主持人決定
  await memExtract(m, false);
}

const ok = body => ({ code: 200, body }), err = (code, error) => ({ code, body: { error } });
// 存記憶候選：伺服器重新驗證名稱、條數、字數，加在專案記憶最後面（## 日期 會議主題，底下分決議／事實／待辦）
function memSaveCandidates(m, b) {
  const c = m.memCandidates;
  if (!c) return err(409, '這場會議沒有等待決定的記憶');
  if (b.candId != null && b.candId !== c.id) return err(409, '這份整理結果已經被新的取代了，請用最新的那張卡片');
  if (c.status !== 'pending') return err(409, c.status === 'saved' ? '這份記憶已經存過了' : '這份記憶已經略過了');
  if (m.memExtracting) return err(409, '正在整理記憶，等它跑完再存');
  const target = memName(b.target);
  if (!target) return err(400, MEM_NAME_ERR);
  const items = memItemsStrict(b.items);
  if (!items) return err(400, `要存的項目格式不正確（每類最多 ${MEM_ITEMS_MAX} 條、每條最多 ${MEM_ITEM_MAX} 字）`);
  const count = memCount(items);
  if (!count) return err(400, '沒有勾選任何項目（不想存的話按「略過」）');
  const file = memProjectPath(target), old = memRead(file);
  const block = [`## ${memDate(new Date())} ${topicShort(m).replace(/\s+/g, ' ')}`, '',
    ...Object.entries(MEM_GROUPS).filter(([k]) => items[k].length).flatMap(([k, label]) => [`### ${label}`, ...items[k].map(s => `- ${s}`), ''])].join('\n');
  const text = (old === null || !old.trim() ? `# ${target}\n\n` : old.replace(/\s*$/, '\n\n')) + block;
  if (text.length > MEM_PROJECT_MAX) return err(400, `專案記憶「${target}」存進去會有 ${text.length} 字，超過上限 ${MEM_PROJECT_MAX} 字；請先在左側 🧠 記憶把它整理（刪減）一下，或存到新的記憶`);
  memWrite(file, text);
  Object.assign(c, { status: 'saved', target, saved: items, savedAt: new Date().toISOString() });
  broadcast({ type: 'memcand', cand: memCandPublic(c) });
  addEntry(m, { agent: null, speaker: '主持人', round: null, setting: 'memsave', text: `🧠 主持人把 ${count} 項存進專案記憶「${target}」${old === null ? '（新的記憶）' : ''}` });
  sendRaw({ type: 'memchanged', kind: 'project', name: target });
  return { code: 200, body: { ok: true, target, chars: text.length } };
}
function memSkipCandidates(m, b) {
  const c = m.memCandidates;
  if (!c) return err(409, '這場會議沒有等待決定的記憶');
  if (b.candId != null && b.candId !== c.id) return err(409, '這份整理結果已經被新的取代了，請用最新的那張卡片');
  if (c.status === 'skipped') return { code: 200, body: { ok: true, already: true } };
  if (c.status !== 'pending') return err(409, '這份記憶已經存過了');
  c.status = 'skipped';
  broadcast({ type: 'memcand', cand: memCandPublic(c) });
  saveTranscript(m);
  return { code: 200, body: { ok: true } };
}
// /api/memory/…：主持人記憶的讀寫、專案記憶的列表／讀寫／刪除（搬到 .trash）、存／略過記憶候選
async function memoryApi(req, url) {
  const p = url.pathname, M = req.method;
  if (p === '/api/memory/host') {
    if (M === 'GET') { const t = memRead(MEM_HOST_FILE) ?? ''; return ok({ text: t, chars: t.length, max: MEM_HOST_MAX, mtime: memVer(MEM_HOST_FILE) }); }
    if (M !== 'PUT' && M !== 'POST') return err(405, '不支援這個操作');
    const b = await readBody(req), e = memText(b, MEM_HOST_MAX, '主持人記憶');
    if (e) return err(400, e);
    if (Object.hasOwn(b, 'base') && b.base !== memVer(MEM_HOST_FILE)) return err(409, '主持人記憶在別的地方被改過了（例如 /remember 或另一個分頁），請先按「重新載入」再改');
    memWrite(MEM_HOST_FILE, b.text);
    sendRaw({ type: 'memchanged', kind: 'host' });
    return ok({ ok: true, chars: b.text.length, mtime: memVer(MEM_HOST_FILE) });
  }
  if (p === '/api/memory/projects') {
    if (M !== 'GET') return err(405, '不支援這個操作');
    return ok({ items: memList(), max: MEM_PROJECT_MAX, hostMax: MEM_HOST_MAX, injectMax: MEM_INJECT_MAX });
  }
  if (p === '/api/memory/save-candidates' || p === '/api/memory/skip-candidates') {
    if (M !== 'POST') return err(405, '不支援這個操作');
    const b = await readBody(req), m = state.meeting;
    if (!m || m.legacy || typeof b.meetingId !== 'string' || m.id !== b.meetingId) return err(409, '請先打開這場會議');
    return p.endsWith('save-candidates') ? memSaveCandidates(m, b) : memSkipCandidates(m, b);
  }
  const mm = /^\/api\/memory\/projects\/([^/]+)$/.exec(p);
  if (!mm) return err(404, '找不到這個記憶操作');
  let raw;
  try { raw = decodeURIComponent(mm[1]); } catch { return err(400, MEM_NAME_ERR); }
  const name = memName(raw), file = name && memProjectPath(name);
  if (!file) return err(400, MEM_NAME_ERR);
  if (M === 'GET') {
    const t = memRead(file);
    if (t === null) return err(404, `找不到專案記憶「${name}」`);
    return ok({ name, text: t, chars: t.length, max: MEM_PROJECT_MAX, mtime: memVer(file) });
  }
  if (M === 'PUT') {
    const b = await readBody(req), e = memText(b, MEM_PROJECT_MAX, `專案記憶「${name}」`);
    if (e) return err(400, e);
    if (b.create === true && memVer(file) !== null) return err(409, `已經有叫「${name}」的專案記憶了`);
    if (Object.hasOwn(b, 'base') && b.base !== memVer(file)) return err(409, `專案記憶「${name}」在別的地方被改過了（例如剛存了會後整理的記憶），請先重新載入再改`);
    memWrite(file, b.text);
    sendRaw({ type: 'memchanged', kind: 'project', name });
    return ok({ ok: true, name, chars: b.text.length, mtime: memVer(file) });
  }
  if (M === 'DELETE') {
    if (memVer(file) === null) return err(404, `找不到專案記憶「${name}」`);
    // 不真的刪：搬到 memory/.trash/<名稱>-<時間>.md（搬不動就整個失敗，原檔不動）
    const dest = memTrash(name, file);
    sendRaw({ type: 'memchanged', kind: 'project', name, deleted: true });
    return ok({ ok: true, trash: displayPath(dest) });
  }
  return err(405, '不支援這個操作');
}

module.exports = { memExtract, autoMemo, memoryApi };
