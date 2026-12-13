# adpc-muse

俾 Muse 用嘅 agent-driven project coordinator：睇住 Linear 有冇派俾
agent 嘅工作，將每個 issue 變成一個專屬 Muse chat——冇嘢發生嗰陣，
唔燒任何 Muse quota。

Private repo：`foodprintcms/adpc-muse`。CLI 名：`adpc-muse`。
英文版：[README.md](README.md)。
Agent 要 setup 嘅話，由 [AGENT.md](AGENT.md) 開始（單一入口，逐步嚟，
每步有驗證）。

## 點解要整呢樣嘢

喺 Linear 將 issue assign 俾 agent，應該就足夠開工：自動開一個專屬
chat，coordinator agent 接手，派 worker sub-agent 做嘢，reviewer 嘅
留言又會送返入同一個 chat。如果用 cron agent 每幾分鐘 poll 一次，
全日都會燒 quota，冇嘢發生都照燒。adpc-muse 將工作拆開：長開嗰部分
係純 Node，冇 model 喺入面。

## 點運作

```
Linear（assignee = agent）
   │  每 5 分鐘經現有 `linear` CLI poll（唔讀任何 key）
   ▼
adpc-muse watcher（純 Node；開唔到 chat，冇 Muse API 可 call）
   │  將事件排隊：new_backlog_issue / issue_comment / doctor_failure
   ▼
~/.adpc-muse/state/events.json
   │  Muse hook 只 poll 呢個本地 queue
   ├─ 空嘅   → silent，冇 agent 醒，零 quota
   └─ 有事件 → wake agent，附事件 payload
                   │  開／send chat、記錄 map、ack 事件
                   ▼
              每個 issue 一個 chat = coordinator agent
                   │  派 worker sub-agent、轉交留言、
                   │  管進度／質素／交付、做驗證
                   ▼
              worker 實作 issue + sub-issues，
              證據寫入 Linear 留言
```

Watcher 規則：

- **新 backlog：** assignee = 我、status 名 exactly `Backlog`（唔係
  type；`Agent-idle` 嘅 type 都係 `backlog`，要忽略）、唔係 `Agent-*`、
  未 map 去 chat → `new_backlog_issue` 事件。
- **新留言：** assignee = 我、status 唔喺
  `Done`/`Canceled`/`Duplicate`/`Triage`/`InReview`、唔係 `Agent-*`、
  最新留言唔係 viewer（飛比同學）留嘅、又唔係已記錄嘅 watermark →
  `issue_comment` 事件。Watermark 喺事件入 queue 嗰陣就移；ack 係分開
  嘅，處理完先 ack。
- **Doctor 失敗**會 queue 一個 `doctor_failure` 事件，由 wake agent
  送去 `LinearStatus` chat。Doctor 本身唔會開 chat。

## 安裝（快速版）

前提：Node ≥ 20，同埋 `linear` CLI 已經喺 `~/workspace/linear-work`
登入好（喺嗰度行 `linear --json me` 成功）。adpc-muse 自己唔持有
Linear 憑證，只係 call 嗰個 CLI。

```bash
git clone https://github.com/foodprintcms/adpc-muse.git ~/workspace/adpc-muse
cd ~/workspace/adpc-muse
npm ci && npm run build && npm test
./dist/bin/adpc-muse.js install
export PATH="$HOME/.local/bin:$PATH"  # Muse VM shell PATH may omit ~/.local/bin
adpc-muse doctor
adpc-muse watcher start
adpc-muse watcher status
```

跟住裝 Muse hook（睇 `hooks/README.md`）：將 hook script copy 去
`~/hooks/scripts/`，用 `hooks.add` 註冊，dry-run 過先 enable。用
`adpc-muse events test` 驗證 idle 嗰陣真係 silent、有事件嗰陣真係
wake。完整逐步驗證版：[AGENT.md](AGENT.md)。

State 放喺 `~/.adpc-muse`（可用 `ADPC_MUSE_HOME` 改）：
`config.json`、`state/{watcher,events,watermarks,backlog_chat_map}.json`、
`logs/`。Install 嗰陣，如果新 map 係空嘅，會 import 舊 map
`~/workspace/linear-work/backlog_chat_map.json`。Map 係 issue → chat
嘅 source of truth（唔好靠 chat title 估）。格式例子（placeholder id，
真 map 永遠唔好 commit）：

```json
{ "NIN-000": "<chat-id>", "_LinearStatus": "<chat-id>" }
```

## 指令

| 指令 | 用途 |
| --- | --- |
| `adpc-muse watcher start\|stop\|status` | 每 5 分鐘 poll 嘅 watcher。Start 會先停舊 instance、先行 doctor，doctor 唔過就唔起。Status 出 JSON。 |
| `adpc-muse doctor [--json]` | 檢查 Node、linear bin/auth/me、config、state 可寫、JSON 有效、watcher pid、bin symlink、skills（只 warn）。 |
| `adpc-muse check --once` | 即刻行一次 poll。 |
| `adpc-muse map list\|record <ID> <chat_id>` | Issue → chat map。 |
| `adpc-muse events list\|ack <id>\|test` | 事件 queue：睇、處理完 ack、入一個 test 事件。 |
| `adpc-muse install` | State home、bin link、skills 去 `~/workspace/custom-skills/`、guest systemd system unit、import 舊 map。 |
| `adpc-muse --help\|--version\|--json` | Help、版本、machine-readable 輸出。 |

## Status 流程

| Status | 意思 |
| --- | --- |
| `Backlog` | 已 assign，未接手。Watcher Rule A 會觸發。 |
| `InProgress` | Coordinator 接咗，worker 做緊。處理 `ReviewHaveFeedback` 都返嚟呢度。 |
| `ReadyForReview` | Worker 做完 + 自己驗證過。自己 test 過唔可以 set `Done`。 |
| `InReview` | Reviewer 睇緊；watcher 唔 check 呢個 status 嘅留言。 |
| `ReviewHaveFeedback` | Reviewer → agent。Agent 處理時轉 `InProgress`。 |
| `AssigneeHaveFeedback` | Agent → reviewer：留 Linear comment + set 呢個 status。 |
| `ReviewAccepted` / `ReviewRejected` | Reviewer 嘅結果。 |
| `Done` / `Canceled` / `Duplicate` | 最終狀態。 |
| `Triage` | 要先 triage；watcher 忽略。 |
| `Todo` | 唔用。唔好將 issue 轉去 Todo。 |
| `Agent-idle` / `Agent-working` | 成個 agent 嘅狀態，將來先用；watcher 忽略所有 `Agent-*`。 |

問題、回覆、批准，一律經 Linear 留言。Status 要即時反映真實狀態。
每個 issue chat 嘅 agent 係 coordinator（派 worker、保持得閒覆用戶同
新留言、驗證交付）；worker 按 `docs/prompts/worker.md` 同
`adpc-muse-worker` skill 嘅 standing orders 實作。能力分工好重要：
worker 冇 live browser、開／send chat、起 artifact、批准卡呢啲工具，
嗰啲係 coordinator 專屬，要 coordinator 自己做完，將核實咗嘅結果交返
worker（`NEEDS_COORDINATOR_TOOL` 升級、連結提取 ladder、細任務直接做
嘅規則，寫喺 `docs/prompts/coordinator.md`）。

## 零 quota、私隱、秘密

- Idle 嗰陣只有 Node timer 同一個讀本地檔案嘅 hook。冇事件，就冇
  model 行。Watcher 開唔到 Muse chat、send 唔到訊息，亦冇公開
  Muse API／webhook 俾佢 call。只有被 wake 嘅 agent 先開／send
  chat、記錄 map、ack 事件。
- adpc-muse 唔讀、唔存任何秘密。Linear 存取靠現有 `linear` CLI 喺
  `~/workspace/linear-work` 嘅登入。Hook script 只讀
  `~/.adpc-muse/state/events.json`——唔上網、冇 connector 憑證。
- State、logs、真 chat map 全部放 home，唔入 git（`.gitignore` 已
  涵蓋；例子只用 placeholder id）。

## 限制（老實講）

- Polling 有延遲：watcher 最多 5 分鐘 + hook interval。每個 cycle
  每個 issue 只浮最新一條留言。
- Hook disable 咗或者 VM down 咗，事件就喺 queue 度等。
- Watcher 報告唔到自己死咗；hook 會偵測（desired state + pid 仲喺唔喺
  度），先本地復活（唔食 Muse 用量），復活失敗先 wake agent。
  `desired=stopped` 永遠唔會被復活。
- 開機自動起用 guest systemd **system** manager
  （`/etc/systemd/system/adpc-muse-watcher.service`、`WantedBy=default.target`、
  絕對路徑；canonical copy 喺 `~/.adpc-muse/systemd/`）。User manager
  喺 Muse VM 用唔到（`systemctl --user` bus 連唔上，實測過），所以唔用
  user unit。`/etc` 喺 VM replacement 會重置，self-healing hook 會還原
  unit。Supervision（`Restart=`）唔等於 replacement recovery，真
  reboot/replacement 測試先係最終證明；測試前先
  `adpc-muse watcher checkpoint --stage before-restart`。
- Linear 登入過期會變成 doctor 失敗——前提係有人行 doctor，或者
  watcher 仲生存緊去 queue 個事件。

## 目錄結構

- `AGENT.md` — agent setup／操作入口。
- `src/`、`test/` — TypeScript CLI（commander、vitest）。
- `skills/` — `adpc-muse`、`adpc-muse-coordinator`、`adpc-muse-worker`
  （裝去 `~/workspace/custom-skills/`）。
- `hooks/` — Muse hook script + 安裝指南。
- `systemd/` — guest system unit 範本（install 會 render 絕對路徑）。
- `docs/` — `PROPOSAL.md`、`DECISIONS.md`、`ARCHITECTURE.md`、`prompts/`。
