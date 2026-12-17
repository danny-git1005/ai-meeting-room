// 受測程式的統一入口：測試只透過這裡拿函式，所以同一套測試可以跑在
//   - 重構前的原始 server.js（把整個檔案包成一個函式載入，取出裡面的函式；不會真的開伺服器）
//   - 重構後的 lib/ 模組
// 預設：有 lib/config.js 就測 lib/；設了 AIMR_ORIGINAL=<舊版 server.js 的路徑> 就測那個舊檔
//（例如 git show f8f199a:server.js > old-server.js 再 AIMR_ORIGINAL=old-server.js node --test，可以確認測試在原始程式上也是綠的）
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const { REPO } = require('./env');

const NAMES = ['AGENTS', 'STYLES', 'PORT', 'loadConfig', 'modelLists', 'pickModels', 'CALLERS', 'implCall', 'checkStatus',
  'buildPrompt', 'implPrompt', 'reviewPrompt', 'chairPrompt', 'memPrompt', 'transcriptText', 'entryText',
  'cleanDecision', 'firstJson', 'cleanChair', 'cleanThreshold', 'cleanMinRounds', 'cleanIssues', 'chairDefaults', 'mentionsIn', 'rotation', 'turnOrder', 'withMentions',
  'SLASH_RE', 'slashCommand', 'memName', 'memProjectPath', 'memoryParts', 'memoryLines', 'memoryText', 'memItemsLenient', 'memItemsStrict', 'cleanMemRefs', 'cleanMemCand',
  'MEM_INJECT_MAX', 'MEM_HOST_MAX', 'MEM_PROJECT_MAX', 'MEM_HOST_FILE', 'MEM_PROJECTS', 'IMPL_PERMS', 'cleanImpl',
  'sameOrigin', 'sameHost', 'meetingPath', 'extractSvgs', 'cleanSvg', 'cleanWb', 'verdictOf'];

const originalFile = () => process.env.AIMR_ORIGINAL ? path.resolve(process.env.AIMR_ORIGINAL) : null;
const moduleMode = () => !originalFile() && fs.existsSync(path.join(REPO, 'lib', 'config.js'));

// 舊版：整個 server.js 包成函式執行（__dirname 指到測試的暫存資料夾，所以設定、紀錄、記憶都在那裡），http 換成不會 listen 的假的
function loadOriginal(base, file) {
  const src = fs.readFileSync(file, 'utf8');
  const fakeHttp = { ...require('http'), createServer: h => ({ listen() {}, handler: h }) };
  const req = id => id === 'http' ? fakeHttp : require(id);
  const proc = new Proxy(process, { get(t, k) { if (k === 'on') return () => proc; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
  const fn = vm.runInThisContext(`(function (require, module, exports, __filename, __dirname, process) {\n${src}\n;return { ${NAMES.join(', ')} };\n})`, { filename: file });
  return fn(req, { exports: {} }, {}, path.join(base.app, 'server.js'), base.app, proc);
}

// 新版：先設好資料夾的環境變數再 require（lib/config.js 在載入時讀這些值）
function loadModules(base) {
  process.env.AI_MEETING_DATA_DIR = base.app;
  const L = p => require(path.join(REPO, 'lib', p));
  const config = L('config'), agents = L('agents'), prompts = L('prompts'), chair = L('chair'), memory = L('memory'),
    commands = L('commands'), impl = L('impl'), implRecord = L('impl-record'), http = L('http'), transcript = L('transcript'), board = L('board'),
    util = L('util'), review = prompts;
  // 跟 server.js 啟動時一樣：建好資料夾、寫好系統提示檔、建好不跑 hooks 的空資料夾
  config.ensureDirs(); agents.init(); impl.init();
  // 舊介面 CALLERS[agent](prompt, cfg, signal, model, onNote, images, web, via)：cfg.sysRole / cfg.timeoutSec 換成新介面的 role / timeoutSec
  const CALLERS = Object.fromEntries(Object.keys(config.AGENTS).map(a => [a, async (prompt, cfg, signal, model, onNote, images = [], web = false, via) => {
    const { sysRole, ...rest } = cfg;
    const r = await agents.callAgent(a, { prompt, cfg: rest, signal, model, onNote, images, web, via, role: sysRole, timeoutSec: cfg.timeoutSec });
    const { via: _v, ...out } = r;
    return out;
  }]));
  return {
    AGENTS: config.AGENTS, STYLES: config.STYLES, PORT: config.PORT, loadConfig: config.loadConfig, modelLists: config.modelLists, pickModels: config.pickModels,
    CALLERS, implCall: async (m, prompt) => { const { via: _v, ...out } = await impl.implCall(m, prompt); return out; }, checkStatus: agents.checkStatus,
    buildPrompt: prompts.buildPrompt, implPrompt: prompts.implPrompt, reviewPrompt: review.reviewPrompt, chairPrompt: prompts.chairPrompt, memPrompt: prompts.memPrompt,
    transcriptText: prompts.transcriptText, entryText: prompts.entryText,
    cleanDecision: chair.cleanDecision, firstJson: util.firstJson, cleanChair: chair.cleanChair, cleanThreshold: chair.cleanThreshold, cleanMinRounds: chair.cleanMinRounds,
    cleanIssues: chair.cleanIssues, chairDefaults: chair.chairDefaults, mentionsIn: chair.mentionsIn, rotation: chair.rotation, turnOrder: chair.turnOrder, withMentions: chair.withMentions,
    SLASH_RE: commands.SLASH_RE, slashCommand: commands.slashCommand,
    memName: memory.memName, memProjectPath: memory.memProjectPath, memoryParts: memory.memoryParts, memoryLines: memory.memoryLines, memoryText: memory.memoryText,
    memItemsLenient: memory.memItemsLenient, memItemsStrict: memory.memItemsStrict, cleanMemRefs: memory.cleanMemRefs, cleanMemCand: memory.cleanMemCand,
    MEM_INJECT_MAX: memory.MEM_INJECT_MAX, MEM_HOST_MAX: memory.MEM_HOST_MAX, MEM_PROJECT_MAX: memory.MEM_PROJECT_MAX, MEM_HOST_FILE: memory.MEM_HOST_FILE, MEM_PROJECTS: memory.MEM_PROJECTS,
    IMPL_PERMS: implRecord.IMPL_PERMS, cleanImpl: implRecord.cleanImpl,
    sameOrigin: http.sameOrigin, sameHost: http.sameHost, meetingPath: transcript.meetingPath,
    extractSvgs: board.extractSvgs, cleanSvg: board.cleanSvg, cleanWb: board.cleanWb, verdictOf: prompts.verdictOf,
  };
}

function loadSubject(base) {
  const S = moduleMode() ? loadModules(base) : loadOriginal(base, originalFile() || path.join(REPO, 'server.js'));
  for (const n of NAMES) if (S[n] === undefined) throw new Error(`受測程式少了 ${n}`);
  return S;
}

module.exports = { loadSubject, moduleMode, originalFile };
