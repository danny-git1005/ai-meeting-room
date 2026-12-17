# AI 會議室

讓 Claude、GPT、Gemini 在本機網頁上一起討論你給的主題。你以主持人身分隨時插話，最後可以指定一位做總結，或讓一位 AI 直接動手改程式。

## 需求

- Node.js（沒有其他套件，不用 `npm install`）
- 三個 CLI 先登入過：

| 與會者 | 工具 | 登入方式 |
|---|---|---|
| Claude | `claude` | 執行 `claude`，輸入 `/login` |
| GPT | `codex` | `codex login` |
| Gemini | `agy`（Antigravity CLI） | 登入 Google 帳號；也可以改用 API key（見「設定」） |

## 啟動

雙擊 `start.bat`（或執行 `node server.js`），然後打開 http://localhost:3456

`start.bat` 透過 `launcher.js` 執行伺服器：日誌寫到 `logs\server.log`，伺服器意外結束時會自動重啟。關掉這個視窗就是關掉伺服器。

## 功能

- **主席模式**（預設開）：由一位 AI 主持，它不發表意見，只安排下一位發言的人，並判斷大家有沒有共識；共識達到門檻就提前結束。主席出錯時自動改回輪流發言。
- **參考資料**：選資料夾或檔案，勾選的內容會附給三家 AI。
- **白板**（預設關）：你和 AI 都能在上面畫圖。開著的時候，AI 發言前會先看到白板。
- **上網搜尋**（預設關）：勾選後 AI 可以上網查資料並附上來源，但比較花 token、也比較慢。
- **記憶**：`memory/host.md` 放你的偏好，`memory/projects/*.md` 放各專案的決議和待辦。會後 AI 會整理出建議條目，**要你勾選才會存**。
- **會議紀錄**：存在 `transcripts/`。從左側打開舊會議就能接著討論。
- **省 token**：較早的發言會自動濃縮成摘要；GPT 預設走精簡模式；每則發言旁會顯示用量。
- 有深色和淺色主題；所有設定都有預設值，並記在瀏覽器裡。

## 快捷鍵與斜線指令

Enter 送出、Shift+Enter 換行、**Esc 停止會議**。在輸入框打 `/` 會列出可用的指令。

| 指令 | 作用 |
|---|---|
| `/model [家 模型]` | 查看或更換某一家的模型，下一次發言起生效 |
| `/chair [off\|round\|turn\|家 模型]` | 查看或修改主席設定 |
| `/compact [重點]` | 立刻把舊紀錄濃縮成摘要 |
| `/remember 文字` | 在主持人記憶加一條 |
| `/memory [on\|off]` | 查看記憶，或切換這場要不要帶入主持人記憶 |
| `/memo` | 整理這場會議要記住的內容 |
| `/help` | 列出所有指令 |

實作模式另外有 `/goal`、`/check`、`/tries`、`/perm`、`/run` 五個指令。

## 實作模式

討論完，由一位 AI（Claude 或 GPT）在獨立的 git 分支上改程式，其他 AI 審查，最後由你決定「採用」（合併）或「放棄」。**按下採用之前，原本的資料夾完全不會被改動。**

1. 討論並總結出實作方案。勾選「實作前先讓我核准方案」的話，會先停下來等你核准。
2. 在 `data/worktrees/<id>` 建立分支 `ai-meeting/<id>`，AI 在裡面實作並 commit。
3. 如果有設檢查指令（例如 `npm test`），就執行它；沒通過會自動修正。
4. 其他 AI 審查 diff，有人要求修改就再修一次。
5. 由你決定採用或放棄。

| 權限等級 | 說明 |
|---|---|
| 🔒 只跑檢查 | 只能改檔案，不能執行指令 |
| 🛡️ 自動把關（預設） | 可以執行指令，由 Claude 的自動模式或 codex 的沙盒把關 |
| 🔓 完全自由 | 不設任何限制：可以執行任何指令、讀寫整台電腦、上網。開始前會再跟你確認一次 |

> ⚠️ 檢查指令不在沙盒裡執行，而且跑的是 AI 改過的程式。「自動把關」是由 AI 判斷，不是沙盒。只在你信任的專案使用，採用前一定要先看過 diff。

## 設定

把 `config.example.json` 複製成 `config.local.json`（這個檔案已被 `.gitignore` 排除，不會進 git）。常用欄位：

| 欄位 | 說明 |
|---|---|
| `claude.model`、`gpt.model`、`gemini.agyModel` | 各家的預設模型 |
| `gemini.via` | `agy`（預設，走訂閱）或 `api` |
| `gemini.apiKey` | Gemini API key。`via` 設為 `api` 時必填，走 agy 時當備援。到 https://aistudio.google.com/apikey 申請 |
| `gemini.agyPath` | agy.exe 不在 `%LOCALAPPDATA%\agy\bin\` 時，填它的完整路徑 |
| `api.claude/gpt/gemini.key` | 填了就優先走官方 API（按用量計費，`model` 選填）；沒填或 API 失敗就走 CLI。不讀環境變數；實作者固定走 CLI |
| `gpt.lean` | GPT 精簡模式，預設開。codex 更新後如果出錯，改成 `false` |
| `timeoutSec` | 每次發言最多等幾秒 |
| `compress` | 舊紀錄濃縮設定：`enabled`、`keepRecent`（預設 4）、`model`（預設 haiku） |
| `chair.timeoutSec` | 主席每次決策的逾時，預設 90 秒 |
| `impl.timeoutSec`、`impl.checkTimeoutSec` | 實作者和檢查指令的逾時，預設 1200 秒和 300 秒 |
| `models` | 自訂可選的模型清單 |

> Gemini 走 agy 時：Google 沒有說明用腳本呼叫 agy 是否符合訂閱條款。如果介意，改成 `"gemini": { "via": "api" }`。

## 檔案

| 路徑 | 內容 |
|---|---|
| `server.js` | 後端 |
| `public/index.html` | 網頁 |
| `start.bat`、`launcher.js` | 啟動與自動重啟 |
| `transcripts/` | 會議紀錄（`.md` 和 `.json`） |
| `memory/` | 長期記憶 |
| `data/` | 草稿白板、實作工作區 |
| `logs/` | 伺服器日誌 |
| `workspace/` | AI CLI 執行時用的空資料夾 |
