// ---------- 會議流程：發言、主席安排、討論輪次、總結、（實作模式）核准方案後交給 impl.js ----------
'use strict';
const fs = require('fs');
const { AGENTS, displayPath, loadConfig, geminiVia, pickModels } = require('./config');
const { firstJson } = require('./util');
const { broadcast } = require('./state');
const { callAgent } = require('./agents');
const { apiOf } = require('./agents/api');
const { extractSvgs } = require('./board');
const { wbOwner, boardChanged, waitSnapshot } = require('./whiteboard');
const { buildPrompt, chairPrompt, latestSummary } = require('./prompts');
const { chairOn, cleanChair, cleanThreshold, cleanMinRounds, pct, chairName, chairNote, mentionsIn, withMentions, rotation, turnOrder, cleanDecision } = require('./chair');
const { planOf, implPublic } = require('./impl-record');
const { addUsage, saveTranscript, addEntry, apiNoter } = require('./transcript');
const { maybeCompress } = require('./compress');
const { runImpl } = require('./impl');
const { autoMemo } = require('./memo');

// cr：接續討論多輪時 { r, n }；planRevise：依主持人意見修訂實作方案；ci：主席的指示（見 buildPrompt）
async function speak(m, agentId, round, isSummary, cont = 0, cr = null, planRevise = false, ci = null) {
  const agent = AGENTS[agentId];
  await maybeCompress(m);
  if (m.abort.signal.aborted) return;
  const cfg = loadConfig();
  broadcast({ type: 'thinking', agent: agentId, round, summary: isSummary, ...(planRevise ? { plan: true } : {}), ...(cont ? { cont } : {}), ...(cr && cr.n > 1 ? { cr: cr.r, cn: cr.n } : {}) });
  const useBoard = !!m.board;   // 發言開始時的白板開關；講到一半切換，從下一位才生效
  let images = [], via;
  // Gemini 走訂閱（agy）時不能附圖：白板上有主持人手繪（文字版看不到）且有 API key（gemini.apiKey 或 api.gemini.key）才改走 API 看圖，否則照常送文字版白板
  if (agentId === 'gemini' && geminiVia(cfg) === 'agy')
    via = useBoard && (cfg.gemini.apiKey || apiOf(cfg, 'gemini')) && m.wb.items.some(it => it.kind === 'stroke') ? 'api' : 'agy';
  if (useBoard && m.wb.items.length && wbOwner() === m && via !== 'agy') {
    const snap = await waitSnapshot(4000, m.abort.signal);
    if (snap) images = [{ mime: 'image/png', data: snap.png }];
    if (m.abort.signal.aborted) return;
  }
  if (via === 'api' && !images.length) via = 'agy';   // 等不到白板圖就照常走訂閱
  if (via === 'api' && !m.geminiImgNoted) {
    m.geminiImgNoted = true;
    broadcast({ type: 'note', text: '白板上有主持人手繪，agy 看不到圖片：Gemini 在白板有手繪時改用 API key 發言（本場只提示一次）' });
  }
  const prompt = buildPrompt(m, agent, round, isSummary, images.length > 0, cont, useBoard, cr, planRevise, ci);
  const t0 = Date.now();
  const onNote = note => broadcast({ type: 'note', text: note });
  // 這場會議選的模型（每次發言前再對一次目前的清單，設定改過就退回預設）；Gemini 走 API 時會回傳實際用的模型
  const model = pickModels(cfg, m.models)[agentId];
  m.models = { ...m.models, [agentId]: model };   // 設定中途改過、舊模型不在清單時，記下實際用的，開頭那行和 JSON 才會一致
  const call = (p, imgs, v, cliOnly) => callAgent(agentId, { prompt: p, cfg, signal: m.abort.signal, model, onNote, images: imgs, web: m.web === true, via: v, apiNote: apiNoter(m), ...(cliOnly ? { cliOnly: true } : {}) });
  try {
    let res;
    try { res = await call(prompt, images, via); }
    catch (e) {
      // 為了看手繪改走 API 卻失敗（Google 忙碌等）：退回訂閱 agy、改送文字版白板，不要整輪跳過
      if (via !== 'api' || m.abort.signal.aborted) throw e;
      const failText = `Gemini API 失敗（${e.message}），改用訂閱 agy 發言（看不到白板手繪）`;
      // api.gemini.key 的路徑：跟其他 API 失敗一樣每場只提示一次、記進逐字稿；舊的 gemini.apiKey 路徑照原本每次提示
      if (apiOf(cfg, 'gemini') && !cfg.gemini.apiKey) apiNoter(m)('gemini', 'fail', failText);
      else onNote(failText);
      res = await call(buildPrompt(m, agent, round, isSummary, false, cont, useBoard, cr, planRevise, ci), [], 'agy', true);   // cliOnly：api.gemini.key 剛失敗過，這次不再試
    }
    const { text: raw, usage } = res;
    addUsage(m, agentId, usage);
    // 白板關著時不套用 ```svg，原文照登（AI 沒被告知白板規則，通常不會畫；真的附了也保留原碼給主持人看）
    const { text, svgs } = useBoard ? extractSvgs(raw) : { text: raw, svgs: [] };
    if (svgs.length) {
      if (svgs.some(x => x.replace)) m.wb.items = m.wb.items.filter(it => it.author !== agentId);
      for (const { svg } of svgs) m.wb.items.push({ id: 'b' + (++m.wb.seq), kind: 'svg', author: agentId, svg });
      if (wbOwner() === m) boardChanged();   // 開會中一定是這場的白板；存檔由下面的 addEntry 一起存
    }
    addEntry(m, { agent: agentId, speaker: isSummary ? `${agent.name}（總結）` : agent.name, text: text || '（在白板上畫了圖）',
                  drew: svgs.length || undefined, round: isSummary || cont ? null : round, ms: Date.now() - t0, usage,
                  model: typeof res.model === 'string' ? res.model : model, ...(res.api === true ? { api: true } : {}),
                  ...(cont ? { cont } : {}), ...(cr && cr.n > 1 ? { cr: cr.r } : {}), ...(typeof ci?.directive === 'string' && ci.directive ? { directive: ci.directive } : {}) });
  } catch (e) {
    if (m.abort.signal.aborted) return;
    broadcast({ type: 'error', agent: agentId, text: e.message });
  }
}

// 實作模式：方案定案（核准，或沒開核准時總結完就定案）。implContext 優先用 im.plan，不再從紀錄找「最後一則總結」（修 W8）
function fixPlan(m, plan) { m.impl.plan = plan; saveTranscript(m); }
// 實作前核准方案：停在 awaiting，網頁顯示方案卡片（核准／修改／放棄）。keepOld：這次沒產生新方案（修訂失敗或被停止）時沿用上一版
function proposePlan(m, t, keepOld = false) {
  const im = m.impl;
  if (t || !keepOld) im.proposed = planOf(t);
  im.status = 'awaiting';
  broadcast({ type: 'impl', impl: implPublic(im) });
  saveTranscript(m);
}
// 討論結束後：總結 →（實作模式）停下來等核准方案，或直接定案開始實作
async function wrapUp(m) {
  const from = m.transcript.length;
  if (m.summarizer && !m.abort.signal.aborted) await speak(m, m.summarizer, null, true);
  if (!m.impl || m.abort.signal.aborted) return;
  const t = latestSummary(m, from);   // 總結失敗就沒有方案（實作者照整段討論做），不拿以前的舊總結
  if (m.impl.approvePlan) return proposePlan(m, t);
  fixPlan(m, planOf(t));
  await runImpl(m);
}
// 等核准時主持人按「修改方案」後送出的意見：總結者（沒有總結者就由實作者）修訂方案，再停下來等核准
async function revisePlan(m) {
  const who = m.summarizer || m.impl.implementer, from = m.transcript.length;
  await speak(m, who, null, true, 0, null, true);
  proposePlan(m, m.abort.signal.aborted ? null : latestSummary(m, from), true);
}

// ---------- 主席決策（規則和資料格式在 chair.js） ----------
// ctx = { mode, round, max, done, cont, last, canStop }；回傳 { order, directive, issues, end }，停止時回傳 null
async function chairDecide(m, ctx) {
  const cfg = loadConfig(), ab = m.abort.signal;
  const c = m.chair = cleanChair(m.chair, false, cfg);
  const turn = ctx.mode === 'turn';
  const hostNew = m.transcript.slice(m.chairSeen ?? 1).filter(t => t && !t.agent && !t.phase && !t.setting && typeof t.text === 'string');
  const mentions = mentionsIn(m, hostNew.map(t => t.text));
  const replan = !!m.chairReplan;
  m.chairReplan = false; m.chairSeen = m.transcript.length;
  const names = o => o.map(a => AGENTS[a].name).join(' → ');
  const base = { agent: c.agent, model: c.model, round: ctx.round, ...(turn ? { turn: true } : {}), ...(ctx.cont ? { cont: ctx.cont } : {}),
                 ...(replan ? { replan: true } : {}), ...(mentions.length ? { mentions } : {}) };
  broadcast({ type: 'chairing', ...base });
  const t0 = Date.now();
  let d, err = null, usage;
  try {
    // role: 'chair'：用主席自己的系統提示（只輸出 JSON），不用與會者那份
    const res = await callAgent(c.agent, { prompt: chairPrompt(m, ctx, hostNew, mentions), cfg, timeoutSec: cfg.chair.timeoutSec, role: 'chair', signal: ab, model: c.model,
      onNote: note => broadcast({ type: 'note', text: `主席：${note}` }), images: [], web: false, apiNote: apiNoter(m, '主席：') });
    usage = res.usage || { input: 0, cached: 0, output: 0 };
    addUsage(m, 'chair', usage);
    d = cleanDecision(m, firstJson(res.text));
  } catch (e) {
    if (ab.aborted) return null;
    err = String(e?.message || e).replace(/\s+/g, ' ').slice(0, 200) || '未知錯誤';
  }
  if (ab.aborted) return null;
  const ms = Date.now() - t0;
  if (err) {
    // 主席失敗：照固定順序（主持人 @點名的人排前面），沿用上次的待解問題，不提前結束
    let order = withMentions(turn ? rotation(m, ctx.last) : m.participants, mentions);
    if (turn) order = turnOrder(m, order, ctx.last, mentions);
    const text = `🪑 主席（${chairName(c)}）這次沒有給出可用的安排（${err}），${turn ? `下一位照固定順序：${AGENTS[order[0]].name}` : `第 ${ctx.round} 輪照固定順序：${names(order)}`}`;
    broadcast({ type: 'chair', ...base, fallback: true, error: err, next: turn ? [order[0]] : order, ms, text });
    chairNote(m, text); saveTranscript(m);
    return { order, directive: {}, issues: m.agenda || [], end: false };
  }
  let order = withMentions(d.next.length ? d.next : turn ? rotation(m, ctx.last) : m.participants, mentions);
  if (turn) order = turnOrder(m, order, ctx.last, mentions);
  m.agenda = d.open_issues;
  const th = cleanThreshold(m.consensusThreshold);
  const agreed = d.consensus !== null && d.consensus >= th;
  const wants = d.stop || agreed;
  // 提前結束：要達到最少輪數；主持人剛 @點名的人還沒回應時不結束
  const end = wants && ctx.canStop && !mentions.length;
  const shown = turn ? [order[0]] : order;
  const directive = Object.fromEntries(shown.filter(a => d.directive[a]).map(a => [a, d.directive[a]]));
  const tail = [d.consensus !== null ? `共識 ${pct(d.consensus)}` : '', d.reason].filter(Boolean).join('｜');
  let text;
  if (end) text = (agreed ? '🪑 主席判定已有共識，提前結束討論' : '🪑 主席判定討論已經沒有新進展，提前結束討論') + (tail ? `（${tail}）` : '');
  else {
    text = `🪑 主席（${chairName(c)}）：${turn ? `下一位 ${AGENTS[order[0]].name}` : `${ctx.round === 1 && ctx.cont ? '這一輪' : '下一輪'} ${names(order)}`}` + (tail ? `｜${tail}` : '') +
      (wants ? (mentions.length ? '（主持人點名的人還沒回應，繼續討論）' : '（還沒到最少輪數，繼續討論）') : '') +
      Object.entries(directive).map(([a, x]) => `\n- 請 ${AGENTS[a].name}：${x}`).join('') +
      (d.open_issues.length ? `\n- 待解問題：${d.open_issues.join('；')}` : '');
  }
  broadcast({ type: 'chair', ...base, next: end ? [] : shown, directive: end ? {} : directive, consensus: d.consensus, open_issues: d.open_issues,
              stop: d.stop, reason: d.reason, ...(end ? { early: true, by: agreed ? 'consensus' : 'stop' } : {}), ...(!d.next.length ? { defaulted: true } : {}),
              ms, usage, text });
  chairNote(m, text); saveTranscript(m);
  return { order, directive: d.directive, issues: d.open_issues, end };
}
// 討論階段。主席關閉：跟以前完全一樣（固定順序、每人都講、講滿 max 輪）。
// 主席開著：第 1 輪照原本順序（接續討論則先請主席安排），之後每輪結束（round）或每次發言後（turn）由主席決定；
// 主席判定有共識或 stop 且已達最少輪數就提前結束（之後照常總結／實作）。/chair 改節奏從下一輪起生效。
async function discuss(m, cont = 0, max = m.rounds) {
  const ab = m.abort.signal;
  const say = (id, r, ci) => cont ? speak(m, id, null, false, cont, { r, n: max }, false, ci) : speak(m, id, r, false, 0, null, false, ci);
  const minR = Math.min(cleanMinRounds(m.minRounds), max);
  m.chairSeen = cont ? Math.min(m.chairSeen ?? Infinity, m.transcript.length - 1) : m.transcript.length;   // 接續：主持人剛送的那則算新訊息
  m.chairReplan = false;
  const ciOf = (plan, id) => ({ directive: plan?.directive[id] || '', issues: plan?.issues || [] });
  let plan = null, last = null;
  if (cont && chairOn(m)) {
    plan = await chairDecide(m, { mode: m.chairMode, round: 1, max, done: 0, cont, last: null, canStop: false });
    if (!plan) return;
  }
  for (let r = 1; r <= max; r++) {
    const mode = chairOn(m) ? m.chairMode : 'off';
    if (mode === 'off') plan = null;
    if (mode === 'turn') {
      const N = m.participants.length;
      for (let k = 0; k < N; k++) {
        if (ab.aborted) return;
        const id = plan ? plan.order[0] : last ? rotation(m, last)[0] : m.participants[0];
        await say(id, r, chairOn(m) ? ciOf(plan, id) : null);
        last = id;
        if ((r === max && k === N - 1) || ab.aborted) break;   // 最後一次發言之後不用再決定
        if (!chairOn(m)) { plan = null; continue; }
        const done = k === N - 1 ? r : r - 1;
        plan = await chairDecide(m, { mode: 'turn', round: k === N - 1 ? r + 1 : r, max, done, cont, last, canStop: done >= minR });
        if (!plan || plan.end) return;
      }
    } else {
      for (const id of plan ? plan.order : m.participants) {
        if (ab.aborted) return;
        await say(id, r, mode === 'off' ? null : ciOf(plan, id));
        last = id;
      }
    }
    if (r === max || ab.aborted) break;
    if (mode === 'turn') continue;   // turn：這一輪最後一位講完時已經決定過了
    if (!chairOn(m)) { plan = null; continue; }
    plan = await chairDecide(m, { mode: m.chairMode, round: r + 1, max, done: r, cont, last, canStop: r >= minR });
    if (!plan || plan.end) return;
  }
}

// cont > 0：會議結束後主持人追加訊息，每人照順序再講 contRounds 輪（第 cont 次繼續討論；主席開著時由主席安排、可能提早結束），不再自動總結
// revise（實作模式、改動等主持人決定時）：不討論，直接請實作者照主持人的訊息修改 → 審查
// extra.planNote：等核准方案時的修改意見 → 修訂方案；extra.approved：主持人核准了方案 → 開始實作
async function runMeeting(m, cont = 0, contRounds = 1, revise = null, extra = {}) {
  try {
    // 會後整理記憶（autoMemo）：討論總結完（實作會議則是第一次實作跑完）才整理；接續討論、修改要求不會自動整理（可以打 /memo）
    if (extra.approved) { await runImpl(m); return await autoMemo(m, 0); }
    if (cont) {
      if (revise !== null) return await runImpl(m, revise);
      if (extra.planNote) return await revisePlan(m);
      await discuss(m, cont, contRounds);
      // 還沒開始實作（上次在討論中停掉，或正在等核准方案）：討論內容變了，重新總結後再核准／實作，不用接續之前的舊方案（W8）
      const st = m.impl?.status;
      if ((st === 'planned' || st === 'awaiting') && !m.abort.signal.aborted) { const from = m.transcript.length; await wrapUp(m); await autoMemo(m, from); }
      return;
    }
    await discuss(m);
    if (!m.abort.signal.aborted) { const from = m.transcript.length; await wrapUp(m); await autoMemo(m, from); }
  } finally {
    if (m.pendingCompact) { m.pendingCompact = null; broadcast({ type: 'note', text: '排定的 /compact 沒有執行到（會議已經結束），需要的話再打一次 /compact' }); }
    // 先存好白板圖再標記結束，避免這幾秒內開了新會議、舊會議的 done 混進新會議
    if (m.board && m.wb.items.length && wbOwner() === m) {
      const snap = await waitSnapshot(3000);
      if (snap) {
        try { fs.writeFileSync(m.file.replace(/\.md$/, '_白板.png'), snap.png); m.boardPng = m.file.replace(/\.md$/, '_白板.png'); }
        catch (e) { console.error('存白板圖失敗：', e.message); }
      }
    }
    m.running = false;
    broadcast({ type: 'done', stopped: m.abort.signal.aborted, file: displayPath(m.file), totals: m.usage });
    saveTranscript(m);
  }
}

module.exports = { speak, runMeeting };
