// 把每次執行都會不一樣的東西（暫存路徑、時間、commit、亂數 id、耗時）換成固定的記號，才能跟 golden 檔逐字比對
'use strict';
const path = require('path');

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function makeNormalizer(base) {
  const B = base.B;
  const forms = [...new Set([B, B.replace(/\\/g, '/'), B.replace(/\\/g, '\\\\'), B.toLowerCase(), B.replace(/\\/g, '/').toLowerCase()])]
    .sort((a, b) => b.length - a.length);
  const reB = new RegExp(forms.map(escapeRe).join('|'), 'gi');
  const str = s => s
    .replace(reB, '<B>')
    .replace(/<B>([\\/][^"'\s]*)/g, (_, rest) => '<B>' + rest.replace(/\\\\?/g, '/'))      // 路徑分隔符統一成 /
    .replace(/codex-(impl-)?\d{10,}-[a-z0-9]+/g, 'codex-$1<TAG>')
    .replace(/\d{8}-\d{4}_/g, '<STAMP>_')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<ISO>')
    .replace(/\d{4}\/\d{1,2}\/\d{1,2} ?[上下]午\d{1,2}:\d{2}:\d{2}/g, '<LOCALTIME>')
    .replace(/\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/g, '<TIME>')
    .replace(/\d{4}-\d{2}-\d{2}/g, '<DATE>')
    .replace(/\d{8}-\d{6}(-\d+)?\.md/g, '<TRASHSTAMP>.md')
    .replace(/\b[0-9a-f]{40}\b/g, '<SHA>')
    .replace(/\b[0-9a-f]{7}\b/g, '<SHA7>')
    .replace(/\d+\.\d 秒/g, '<SEC> 秒');
  const VOLATILE_KEYS = new Set(['ms', 'ts', 'mtime', 'key', 'size', 'savedAt']);
  const walk = (v, k) => {
    if (typeof v === 'string') {
      if (k === 'mtime' || k === 'base' && /^\d+(\.\d+)?-\d+$/.test(v)) return '<MTIME>';
      if ((k === 'id' || k === 'candId') && /^[a-z0-9]{9,24}$/.test(v)) return '<RID>';
      return str(v);
    }
    if (typeof v === 'number' && VOLATILE_KEYS.has(k)) return '<N>';
    if (Array.isArray(v)) return v.map(x => walk(x));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [kk, vv] of Object.entries(v)) o[kk] = VOLATILE_KEYS.has(kk) && vv != null && typeof vv !== 'object' ? '<' + kk.toUpperCase() + '>' : walk(vv, kk);
      return o;
    }
    return v;
  };
  return { str, walk };
}

module.exports = { makeNormalizer };
