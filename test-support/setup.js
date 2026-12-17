// 單元測試共用的準備：暫存資料夾 + 假 CLI + 測試設定檔 + 載入受測程式
'use strict';
const path = require('path');
const { makeBase, useStubEnv, assertStubbed, writeConfig, cleanup } = require('./env');
const { loadSubject } = require('./subject');

const UNIT_PORT = '45999';   // 單元測試不開伺服器，只是讓 sameOrigin 之類的比對有固定的埠

function setup(tag, cfgOver) {
  const base = makeBase(tag);
  useStubEnv(base);
  assertStubbed(base);
  writeConfig(base, cfgOver);
  process.env.PORT = UNIT_PORT;
  const S = loadSubject(base);
  return { base, S, done: () => cleanup(base) };
}

// 一場最小的會議物件（欄位跟 /api/start 建出來的一樣）
let seq = 0;
function makeMeeting(base, over = {}) {
  const id = `20261217-1200_unit_${++seq}`;
  return {
    wb: { items: [], seq: 0 }, id, createdAt: '2026-12-17T04:00:00.000Z', conts: 0,
    topic: '要不要把 server.js 拆成模組？', participants: ['claude', 'gpt'], files: [], board: false, web: false,
    rounds: 2, style: 'discuss', length: 250, lang: '繁體中文', summarizer: 'claude', models: { claude: 'opus', gpt: '', gemini: 'gemini-4-neon-medium' },
    transcript: [{ agent: null, speaker: '主持人', text: '要不要把 server.js 拆成模組？', round: null }], events: [], running: false, abort: new AbortController(),
    summary: '', cut: 1, usage: {},
    chair: { agent: 'claude', model: 'haiku' }, chairMode: 'off', consensusThreshold: 0.8, minRounds: 1, agenda: [], chairNotes: [],
    memHost: false, memoryRefs: [], memExtract: false, memCandidates: null,
    startedAt: '2026/12/17 下午12:00:00', file: path.join(base.app, 'transcripts', `${id}.md`),
    ...over,
  };
}

module.exports = { setup, makeMeeting, UNIT_PORT };
