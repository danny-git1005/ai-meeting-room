// 設定與路徑：config.local.json 的載入與預設值、與會者、會議模式、各家可選的模型清單
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');   // 程式所在的資料夾
// 執行期的資料（設定檔、逐字稿、記憶、草稿白板、實作 worktree、CLI 的工作資料夾）都放在 DATA_ROOT 底下：
// 預設就是程式資料夾；設了環境變數 AI_MEETING_DATA_DIR 就整個換到那裡（測試用暫存資料夾，不會碰到真正的紀錄和設定）
const DATA_ROOT = process.env.AI_MEETING_DATA_DIR ? path.resolve(process.env.AI_MEETING_DATA_DIR) : ROOT;
const PORT = Number(process.env.PORT) || 3456;
const WORKSPACE = path.join(DATA_ROOT, 'workspace');       // CLI 執行的空資料夾，避免讀到專案檔
const TRANSCRIPTS = path.join(DATA_ROOT, 'transcripts');   // 每場會議的逐字稿
const DATA = path.join(DATA_ROOT, 'data');                 // 其他要保留的資料（草稿白板、實作 worktree）
const DRAFT_FILE = path.join(DATA, 'draft-board.json');
const WORKTREES = path.join(DATA, 'worktrees');
const MEMORY = path.join(DATA_ROOT, 'memory');
const CONFIG_FILE = path.join(DATA_ROOT, 'config.local.json');
const TMP = path.join(os.tmpdir(), 'ai-meeting-room');
const ATTACH_MAX_CHARS = 200000;   // 參考資料總字元上限（每次發言都會附上，太大會很花 token）
const ATTACH_MAX_FILES = 300;

function ensureDirs() {
  for (const d of [WORKSPACE, TRANSCRIPTS, DATA, TMP]) fs.mkdirSync(d, { recursive: true });
}
// 網頁和事件裡顯示的檔案位置（相對於資料資料夾，例如 transcripts\xxx.md）
const displayPath = file => path.relative(DATA_ROOT, file);

// ---------- 設定 ----------
function loadConfig() {
  const defaults = {
    timeoutSec: 240,
    claude: { model: 'opus' },             // 可填 opus / sonnet / haiku 或完整模型名稱
    gpt: { model: '' },                    // 空字串 = codex 預設模型
    // via：'agy' = 走訂閱（Antigravity CLI，agyModel）；'api' = 走 API key（model）。fallbackModel：API 主模型一直忙碌時改用
    gemini: { via: 'agy', agyModel: 'gemini-4-neon-medium', agyPath: '', apiKey: '', model: 'gemini-pro-latest', fallbackModel: '' },
    // 壓縮舊紀錄：只把最近 keepRecent 則發言原文送給 AI，更早的濃縮成摘要
    compress: { enabled: true, keepRecent: 4, model: 'haiku' },
    // 實作模式：實作者單次最多跑幾秒；allowCommands = Claude 實作時也能執行指令（Bash，例如跑測試；codex 本來就會在沙盒裡執行指令）
    impl: { timeoutSec: 1200, allowCommands: false, checkTimeoutSec: 300 },   // checkTimeoutSec：檢查指令最多跑幾秒
    // 主席模式：主席每次決策最多等幾秒（逾時就這次照固定順序，會議照常進行）
    chair: { timeoutSec: 90 },
  };
  let user = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try { user = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (e) { console.error('config.local.json 格式錯誤：', e.message); }
  }
  const cfg = {
    ...defaults, ...user,
    claude: { ...defaults.claude, ...(user.claude || {}) },
    gpt: { ...defaults.gpt, ...(user.gpt || {}) },
    gemini: { ...defaults.gemini, ...(user.gemini || {}) },
    compress: { ...defaults.compress, ...(user.compress || {}) },
    impl: { ...defaults.impl, ...(user.impl || {}) },
    chair: { ...defaults.chair, ...(user.chair && typeof user.chair === 'object' ? user.chair : {}) },
  };
  cfg.chair.timeoutSec = Math.min(Math.max(parseInt(cfg.chair.timeoutSec) || defaults.chair.timeoutSec, 10), 600);
  cfg.impl.timeoutSec = Math.max(60, parseInt(cfg.impl.timeoutSec) || defaults.impl.timeoutSec);
  cfg.impl.checkTimeoutSec = Math.max(5, parseInt(cfg.impl.checkTimeoutSec) || defaults.impl.checkTimeoutSec);
  if (!cfg.gemini.apiKey && process.env.GEMINI_API_KEY) cfg.gemini.apiKey = process.env.GEMINI_API_KEY;
  if (!cfg.claude.model) cfg.claude.model = defaults.claude.model;   // 留空時用預設（opus）
  if (!cfg.compress.model) cfg.compress.model = defaults.compress.model;
  if (!cfg.gemini.agyModel) cfg.gemini.agyModel = defaults.gemini.agyModel;
  return cfg;
}
const geminiVia = cfg => cfg.gemini.via === 'api' ? 'api' : 'agy';

const AGENTS = {
  claude: { id: 'claude', name: 'Claude', maker: 'Anthropic' },
  gpt:    { id: 'gpt',    name: 'GPT',    maker: 'OpenAI' },
  gemini: { id: 'gemini', name: 'Gemini', maker: 'Google' },
};

const STYLES = {
  discuss:   '這是一場開放式討論。請提出有根據的觀點，具體回應其他人的論點：同意就補充，不同意就說明理由。',
  debate:    '這是一場辯論。請明確表態、為立場辯護，並針對其他人論證的弱點提出反駁，但保持就事論事。',
  brainstorm:'這是一場腦力激盪。請大量提出新點子，並在別人的點子上延伸或組合，先不急著批評。',
  critique:  '這是一場審查會議。請找出方案中的風險、漏洞與盲點，並提出具體的改進建議。',
};

// ---------- 模型選單 ----------
// 每家可選的主力模型（網頁與會者旁的下拉選單）；config 的 models.claude／gpt／gemini（[{ id, label }]）可以覆寫。
// id 會接在 CLI 參數後面（shell: true），所以只接受清單裡的、且只能有英數字和 . _ : - [ ]
const MODEL_LISTS = {
  claude: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }, { id: 'haiku', label: 'Haiku 5.5' }],
  gpt: [{ id: '', label: '預設（codex 設定）' }, { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
        { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' }, { id: 'gpt-6-luna', label: 'GPT-6-Luna' }],
  gemini: [{ id: 'gemini-4-neon-medium', label: 'Neon 中' }, { id: 'gemini-4-neon-high', label: 'Neon 高' }, { id: 'gemini-4-neon-low', label: 'Neon 低' },
           { id: 'gemini-4-hydrogen-medium', label: 'Hydrogen 中' }, { id: 'gemini-4-carbon-medium', label: 'Carbon 中' }],
};
const SAFE_MODEL = /^[\w.:\[\]-]{0,80}$/;   // [ ] 是為了 Claude 的 sonnet[1m] 這類寫法（cmd 不會特別處理方括號）
const modelName = id => id || '預設（codex 設定）';
// 回傳 { lists, defaults }：Gemini 走 API（via: 'api'）時只列 API 模型（gemini.model + fallbackModel），agy 清單不適用
function modelLists(cfg) {
  const clean = (list, def) => {
    const out = [];
    for (const x of Array.isArray(list) ? list : []) {
      const id = String((typeof x === 'string' ? x : x?.id) ?? '').trim();
      if (!SAFE_MODEL.test(id) || out.some(o => o.id === id)) continue;
      out.push({ id, label: String(x?.label || modelName(id)).slice(0, 40) });
    }
    return out.length ? out : def;
  };
  const u = cfg.models || {}, api = geminiVia(cfg) === 'api';
  const lists = { claude: clean(u.claude, MODEL_LISTS.claude), gpt: clean(u.gpt, MODEL_LISTS.gpt),
    gemini: api ? clean([cfg.gemini.model, cfg.gemini.fallbackModel].filter(Boolean), []) : clean(u.gemini, MODEL_LISTS.gemini) };
  const defaults = { claude: cfg.claude.model, gpt: cfg.gpt.model || '', gemini: api ? cfg.gemini.model : cfg.gemini.agyModel };
  for (const k of Object.keys(lists)) {
    if (lists[k].some(x => x.id === defaults[k])) continue;
    // 設定檔的預設模型不在清單裡：補在最前面（格式不安全就改用清單第一個）
    if (SAFE_MODEL.test(defaults[k] || '')) lists[k] = [{ id: defaults[k], label: modelName(defaults[k]) }, ...lists[k]];
    else defaults[k] = lists[k][0]?.id ?? '';
  }
  return { lists, defaults };
}
// 驗證網頁送來（或舊紀錄存的）各家模型：不在清單裡就用預設
function pickModels(cfg, want) {
  const { lists, defaults } = modelLists(cfg), out = {};
  for (const k of Object.keys(AGENTS)) {
    const v = want && typeof want[k] === 'string' ? want[k] : null;
    out[k] = v !== null && lists[k].some(x => x.id === v) ? v : defaults[k];
  }
  return out;
}
// 這場會議實際會用到的（與會者 + 總結者）模型
function usedModels(m) {
  const ids = [...new Set([...m.participants, ...(m.summarizer ? [m.summarizer] : [])])];
  return Object.fromEntries(ids.map(a => [a, m.models[a]]));
}
const modelsLine = m => Object.entries(usedModels(m)).map(([a, id]) => `${AGENTS[a].name} ${modelName(id)}`).join('、');
// 清單裡的模型，選單顯示「標籤（id）」
const modelLabel = (lists, a, id) => { const x = lists[a].find(o => o.id === id); return x && x.label !== modelName(id) ? `${x.label}（${modelName(id)}）` : modelName(id); };
// /model、/chair 的錯誤訊息裡列出某一家可選的模型
const modelChoices = (lists, a) => lists[a].map(x => `${x.id || 'default'}${x.label && x.label !== x.id ? `（${x.label}）` : ''}`).join('、');
// 主持人打的模型名稱（不分大小寫）→ 清單裡的 id；找不到是 null（空字串 id 只能用 default 選）
const findModel = (lists, a, want) => lists[a].find(x => x.id.toLowerCase() === want.toLowerCase() && x.id)?.id ?? null;

module.exports = {
  ROOT, DATA_ROOT, PORT, WORKSPACE, TRANSCRIPTS, DATA, DRAFT_FILE, WORKTREES, MEMORY, CONFIG_FILE, TMP, ATTACH_MAX_CHARS, ATTACH_MAX_FILES,
  ensureDirs, displayPath, loadConfig, geminiVia, AGENTS, STYLES, MODEL_LISTS, SAFE_MODEL, modelName, modelLists, pickModels, usedModels, modelsLine,
  modelLabel, modelChoices, findModel,
};
