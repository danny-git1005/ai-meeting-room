// 白板的資料格式（純函式）：主持人的筆跡（stroke）和 AI 畫的 SVG 圖層（svg）的驗證、清理，以及從 AI 發言取出 ```svg
'use strict';

const BOARD_W = 1200, BOARD_H = 900;   // 白板座標系
const BOARD_MAX_ITEMS = 3000;
const emptyWb = () => ({ items: [], seq: 0 });

const clampN = (v, lo, hi) => { v = Number(v); return Number.isFinite(v) ? Math.min(Math.max(Math.round(v * 10) / 10, lo), hi) : lo; };
function cleanStroke(it, wb) {
  if (!it || !Array.isArray(it.pts)) return null;
  const c = /^#[0-9a-fA-F]{6}$/.test(it.c) ? it.c : '#222222';
  const w = Math.min(Math.max(Number(it.w) || 4, 1), 80);
  const pts = it.pts.slice(0, 5000).filter(Array.isArray)
    .map(p => [clampN(p[0], 0, BOARD_W), clampN(p[1], 0, BOARD_H), clampN(p[2] ?? 0.5, 0, 1)]);
  if (!pts.length) return null;
  return { id: 'b' + (++wb.seq), kind: 'stroke', author: 'host', c, w, pts };
}
// 從檔案讀回的白板再檢查一次格式，壞掉的項目丟掉；舊的 JSON 沒有白板就是空白
function cleanWb(d) {
  const wb = emptyWb();
  if (!d || !Array.isArray(d.items)) return wb;
  for (const it of d.items.slice(0, BOARD_MAX_ITEMS)) {
    if (!it || typeof it.id !== 'string' || it.id.length > 40) continue;
    if (it.kind === 'stroke') { const s = cleanStroke(it, wb); if (s) wb.items.push({ ...s, id: it.id }); }
    else if (it.kind === 'svg' && typeof it.svg === 'string' && typeof it.author === 'string') {
      const c = cleanSvg(it.svg);
      if (c) wb.items.push({ id: it.id, kind: 'svg', author: it.author.slice(0, 40), svg: c.svg });
    }
  }
  wb.seq = Math.max(parseInt(d.seq) || 0, ...wb.items.map(it => parseInt(it.id.slice(1)) || 0));
  return wb;
}
// 從 AI 發言取出 ```svg 區塊（或裸的 <svg>…</svg>），回傳去掉圖之後的文字和圖
function extractSvgs(text) {
  const svgs = [];
  const take = raw => { const c = cleanSvg(raw); if (c) svgs.push(c); return ''; };
  let t = text.replace(/```[a-z]*\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(<svg[\s\S]*?<\/svg>)\s*```/gi, (_, raw) => take(raw));
  t = t.replace(/<svg[\s\S]*?<\/svg>/gi, raw => take(raw));
  // 清掉圖被拿走後剩下的空程式碼區塊（可能只剩 <?xml?> 或註解）
  t = t.replace(/```[a-z]*\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*```/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text: t, svgs };
}
// AI 的 SVG 在瀏覽器裡是當成 <img> 算圖，本來就不會執行程式或載入外部資源；這裡再把明顯危險的部分拿掉
function cleanSvg(raw) {
  if (raw.length > 80000) return null;
  const replace = /^<svg[^>]*\bdata-replace\s*=\s*["']?true/i.test(raw);
  let svg = raw.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]*[^\s>\/])/gi, '')
    .replace(/\s(?:xlink:)?href\s*=\s*("(?!#)[^"]*"|'(?!#)[^']*'|(?![#"'])[^\s>]*[^\s>\/])/gi, '');
  // 根元素統一成 1200×900 的畫布
  svg = svg.replace(/^<svg\b([^>]*)>/i, (_, attrs) => {
    attrs = attrs.replace(/\s(width|height|xmlns|data-replace)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    if (!/\bviewBox\s*=/i.test(attrs)) attrs += ` viewBox="0 0 ${BOARD_W} ${BOARD_H}"`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${BOARD_W}" height="${BOARD_H}"${attrs}>`;
  });
  return { svg, replace };
}

module.exports = { BOARD_W, BOARD_H, BOARD_MAX_ITEMS, emptyWb, cleanStroke, cleanWb, extractSvgs, cleanSvg };
