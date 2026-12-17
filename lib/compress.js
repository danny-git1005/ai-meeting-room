// ---------- 壓縮舊紀錄：紀錄太長時，把較早的發言併進摘要（transcript[1..cut) 已併入 m.summary） ----------
// opts.force：/compact 手動要求（focus = 主持人指定要保留的重點）；進行中排定的 /compact 存在 m.pendingCompact，下一次呼叫 AI 之前執行
'use strict';
const { loadConfig } = require('./config');
const { broadcast } = require('./state');
const { callAgent } = require('./agents');
const { compressPrompt } = require('./prompts');
const { addUsage, apiNoter } = require('./transcript');

async function maybeCompress(m, opts = {}) {
  const cfg = loadConfig();
  let force = opts.force === true, focus = String(opts.focus || '');
  if (!force && m.pendingCompact) { force = true; focus = m.pendingCompact.focus || ''; m.pendingCompact = null; }
  if (!force && !cfg.compress.enabled) return;
  const keep = Math.max(1, parseInt(cfg.compress.keepRecent) || 4);
  const end = force ? Math.max(m.cut, m.transcript.length - 1) : m.transcript.length - keep;
  if (!force && end - m.cut < m.participants.length) return;
  if (force && end <= m.cut && !(focus && m.summary)) { broadcast({ type: 'note', text: '目前沒有可以壓縮的較早紀錄' }); return; }
  const chunk = m.transcript.slice(m.cut, end);
  const prompt = compressPrompt(m, chunk, focus);
  broadcast({ type: 'compressing', count: chunk.length, ...(force ? { manual: true } : {}) });
  try {
    const { text, usage } = await callAgent('claude', { prompt, cfg, signal: m.abort.signal, model: cfg.compress.model, apiNote: apiNoter(m, '整理舊紀錄：') });
    if (!text) throw new Error('摘要是空的');
    m.summary = text; m.cut = end;
    addUsage(m, 'compress', usage);
    broadcast({ type: 'compressed', count: chunk.length, usage });
  } catch (e) {
    if (m.abort.signal.aborted) return;
    broadcast({ type: 'note', text: `整理舊紀錄失敗，這次改送完整紀錄（${e.message}）` });
  }
}

module.exports = { maybeCompress };
