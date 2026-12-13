# AGENT.md — adpc-muse single entry point

You are an agent setting up or operating **adpc-muse** on a Muse VM. This file
is the only entry point you need. Follow the steps in order; every step has a
verification. Do not claim a step is done until its verification passes. If a
verification fails, stop, report the exact failure, and use Troubleshooting.

Repo: private `foodprintcms/adpc-muse`. CLI bin name: `adpc-muse`.
Human docs: `README.md` (English), `README-zh.md` (Cantonese).
Architecture: `docs/ARCHITECTURE.md`. Decisions: `docs/DECISIONS.md`.
Persona/accounts/config/approvals: `docs/PERSONA-AND-ACCOUNTS.md`.
Wake/coordinator/worker prompt templates: `docs/prompts/`.

## What this is (read first)

adpc-muse watches Linear for work assigned to the agent and turns it into
Muse chats, without burning Muse quota while idle.

- A plain Node **watcher** polls Linear every 5 minutes by shelling out to the
  existing `linear` CLI. It cannot create Muse chats, send messages, or call
  any Muse API (there is no public Muse API/webhook for that). It only
  queues events in a local JSON file and writes logs.
- A Muse **hook** polls that local queue. Empty queue: the hook stays silent
  and no agent wakes, so idle cost is zero. Pending events: the hook wakes an
  agent with a payload, and that wake agent creates/sends chats, records the
  issue-to-chat map, and acks the events.
- Each issue gets its own chat. The chat agent is a **coordinator**, not a
  worker: it spawns worker sub-agent(s), forwards Linear comments, owns
  progress/quality/delivery, and verifies. Workers implement.
- **Capability routing:** workers have no live browser (`browser.browse`),
  chat create/send, artifact/space builds, purchases/sign-in/approval
  cards, connector connect, or send-on-behalf — coordinator-only, never
  delegate those. Coordinator runs the gated step, feeds the verified
  result to the worker. Worker hitting a gated step returns
  `NEEDS_COORDINATOR_TOOL`, not a blocker comment. Before any blocker,
  exhaust: canonicalize link (share vs canonical) → connector CLI after
  accounts check → social/public search → `browser.open`/search →
  coordinator live browser read-only → blocker with evidence. Small task
  (single gated step / <~5 min): coordinator does it directly. Full table:
  `docs/prompts/coordinator.md`, skills `adpc-muse-coordinator`/`-worker`.

This is a Muse-native adaptation of ADPC, not a rigid port from
Grok/OpenCode: Muse's chat agent and worker sub-agents differ in
capability by system design, so the coordinator must route by what a
worker can and cannot do before dispatching, and do coordinator-only
steps itself. See `docs/DECISIONS.md`.

Never claim the watcher creates chats. It does not. Only the wake agent does.

## Rules the watcher applies

- **Rule A (new backlog):** issue assignee = me, status **name** exactly
  `Backlog` (not status type — `Agent-idle` has type `backlog` and must be
  ignored), status not `Agent-*`, and issue not already in the map
  → queue a `new_backlog_issue` event.
- **Rule B (new comment):** issue assignee = me, status not in
  `Done` / `Canceled` / `Duplicate` / `Triage` / `InReview`, status not
  `Agent-*` (so `Todo`, `InProgress`, `ReadyForReview`, `ReviewAccepted`,
  `ReviewRejected`, `ReviewHaveFeedback`, `AssigneeHaveFeedback` are all
  comment-checked; `ReadyForReview` must be checked, reviewers comment
  there), and the latest comment's author is not the viewer (飛比同學) and
  its id differs from the stored watermark → queue an `issue_comment` event.
  The watermark moves when the event is queued; acking is separate and
  happens after handling.
- **doctor failure:** plain `doctor` only reports. `watcher start` (which
  runs doctor with `--queue-event-on-fail`) queues a `doctor_failure` event
  on failure and refuses to start. Doctor itself creates no chats; the wake
  agent routes the event to the `LinearStatus` chat.

## Status flow (keep status timely and truthful)

| Status | Meaning / who moves it |
| --- | --- |
| `Backlog` | Assigned to the agent, not yet picked up. Watcher Rule A fires. |
| `InProgress` | Coordinator picked it up (Backlog → InProgress) and a worker is on it. Also: agent handling `ReviewHaveFeedback` moves it back here. |
| `ReadyForReview` | Worker finished and self-verified. Never `Done` on self-test; an independent verifier/reviewer decides. |
| `InReview` | Reviewer is reviewing. Watcher ignores comments here (Rule B excludes it). |
| `ReviewHaveFeedback` | Reviewer → agent feedback. Agent handling it → `InProgress`. |
| `AssigneeHaveFeedback` | Agent → reviewer feedback: post a Linear comment, then set this status. |
| `ReviewAccepted` / `ReviewRejected` | Reviewer outcomes. Rejection addressed → back to `ReadyForReview`. |
| `Done` / `Canceled` / `Duplicate` | Final. Watcher ignores. |
| `Triage` | Needs triage first. Watcher ignores. |
| `Todo` | **Unused in this workflow. Do not transition issues to Todo.** |
| `Agent-idle` / `Agent-working` | Whole-agent state, future use only. Watcher ignores all `Agent-*`. |

Questions, replies, approvals: Linear comments on the issue, not chat.
Update status immediately when reality changes, not in batches.

## Setup (ordered, each step verified)

### 1. Clone the private repo

```bash
git clone https://github.com/foodprintcms/adpc-muse.git ~/workspace/adpc-muse
cd ~/workspace/adpc-muse
```

Verify: `git -C ~/workspace/adpc-muse remote -v` shows
`foodprintcms/adpc-muse`, and `AGENT.md` exists at the repo root.
If clone fails on auth, stop and report; do not try another account.

### 2. Install dependencies, build, test

```bash
cd ~/workspace/adpc-muse
npm ci
npm run build
npm test
```

Verify: all three exit 0. `npm test` passing is required before install;
report the failing test name and output if not.

### 3. Ensure the `linear` CLI is authenticated

adpc-muse never reads Linear keys. It shells out to the existing `linear`
CLI, whose auth lives in `~/workspace/linear-work`.

```bash
cd ~/workspace/linear-work && linear --json me
```

Verify: exit 0 and the viewer is the expected agent account (飛比同學).
If this fails, fix `linear` auth first (that is a separate setup); adpc-muse
cannot work without it. Do not copy credentials anywhere.

### 4. Install adpc-muse

```bash
cd ~/workspace/adpc-muse
./dist/bin/adpc-muse.js install
# If ~/.local/bin is not on PATH (Muse VM shell default), use:
export PATH="$HOME/.local/bin:$PATH"
adpc-muse --version
adpc-muse --help
```

`install` creates the state home `~/.adpc-muse` (override with
`ADPC_MUSE_HOME`): `config.json`,
`state/{watcher,desired,events,watermarks,backlog_chat_map}.json`, `logs/`;
links the `adpc-muse` bin; copies skills to `~/workspace/custom-skills/`;
generates the guest systemd **system** unit (canonical copy
`~/.adpc-muse/systemd/adpc-muse-watcher.service` under home, installed copy
`/etc/systemd/system/adpc-muse-watcher.service`, `daemon-reload` + `enable`,
`WantedBy=default.target`, absolute paths — never `%h`); and imports the
legacy map
`~/workspace/linear-work/backlog_chat_map.json` if the new map is empty.

Verify: `adpc-muse --version` prints a version; `~/.adpc-muse/state/`
contains the JSON files; `systemctl is-enabled adpc-muse-watcher` prints
`enabled` (or install reported exactly why not); `adpc-muse map list` shows the imported
entries (on the original VM: `NIN-440`, `NIN-455`) or an empty map on a
fresh VM. The map is the source of truth for issue → chat; never infer it
from chat titles. Example map shape (placeholder ids, never commit real ones):

```json
{ "NIN-000": "<chat-id>", "_LinearStatus": "<chat-id>" }
```

### 5. Run doctor

```bash
adpc-muse doctor
adpc-muse doctor --json
```

Doctor checks: Node version, `linear` bin present + auth + `me`, config
present, state dir writable, all state JSON valid, watcher pid state, bin
symlink, skills installed (warning only). Plain doctor creates no chats
and queues nothing; `watcher start` queues `doctor_failure` on failure.

Verify: exit 0 and every check `ok` (skills may warn before step 4's copy is
picked up — re-run after install). If doctor fails, do not start the
watcher; fix the named check first.

### 6. One manual check

```bash
adpc-muse check --once
adpc-muse events list
```

Verify: exit 0. On a correctly mapped VM, already-mapped backlog issues and
`Agent-*` issues queue nothing. Any event queued must match Rule A/B above;
if an unexpected event appears, inspect it before acking — do not ack blind.

### 7. Start the watcher

```bash
systemctl start adpc-muse-watcher   # supervised (preferred)
adpc-muse watcher status
# or, unsupervised daemon: adpc-muse watcher start
```

`watcher start` records `desired=running`, stops any existing instance
first, runs doctor, and refuses to start (non-zero exit, `doctor_failure`
event queued) if doctor fails. `watcher stop` records `desired=stopped`
**before** stopping, so recovery never revives an intentional stop. The
watcher then polls every 5 minutes. Status JSON includes `desired`.

Verify: `watcher status` reports running with a live pid. Status is always
JSON. Then `adpc-muse watcher stop` and confirm status reports stopped,
then start it again if this VM should keep watching.

### 8. Install the Muse hook

The hook is what turns queued events into chats. Follow `hooks/README.md`:
copy `hooks/adpc-muse-events.hook.sh` to `~/hooks/scripts/`, register with
the Muse `hooks.add` tool (id `adpc-muse-events`, poll interval 60s
suggested, prompt = the wake instructions in `docs/prompts/coordinator.md`),
`hooks.dry_run` first, inspect the decision, then `hooks.enable`.

Verify idle silence: with no pending events and the watcher alive (or
`desired=stopped`), dry-run returns decision `silent` and no agent wakes.
That is the zero-quota guarantee — check it, don't assume it. The hook is
also self-healing: `desired=running` + dead watcher → local revival
(`adpc-muse install` restores the ephemeral `/etc` unit, then
`systemctl start`, else daemon start) with no agent run; only revival
failure wakes an agent (`watcher_dead` payload).

### 9. Verify the wake path with a test event

```bash
adpc-muse events test
adpc-muse events list
```

Verify: a `test` event is pending; the hook's next poll (or a dry-run)
returns `wake` with the event id in the payload; the wake agent acks it
(`adpc-muse events ack <id>`) and creates **no** chat for a test event.
After ack, `events list` shows it done and the hook is silent again.

### 10. Skills

Installed to `~/workspace/custom-skills/` by `install` (or copy manually):

- `adpc-muse` — operate watcher/doctor/map/events/check in natural language.
- `adpc-muse-coordinator` — the per-issue chat agent's role.
- `adpc-muse-worker` — the worker sub-agent's standing orders.

Verify: the three `SKILL.md` files exist under `~/workspace/custom-skills/`.

## Wake flow (what the woken agent does)

Payload lists pending event ids/types/issue ids. For each event, in order:

1. `new_backlog_issue`: create a fresh chat titled `{ID} - {title}`
   (`chat.create`), record it (`adpc-muse map record <ID> <chat_id>`), then
   send the coordinator prompt from `docs/prompts/coordinator.md` with the
   issue fields filled in (`chat.send_message`). The coordinator moves the
   issue `Backlog → InProgress` when it picks it up.
2. `issue_comment`: send the comment + handling instruction to the mapped
   chat; if unmapped, create + record the chat first. Coordinator forwards
   to its worker; `ReviewHaveFeedback` handling → `InProgress`; agent
   feedback to reviewer → Linear comment + `AssigneeHaveFeedback`.
3. `doctor_failure`: create or reuse the `LinearStatus` chat (map key
   `_LinearStatus`), send the failure detail there.
4. `test`: ack only, no chat.
5. Ack each handled event: `adpc-muse events ack <id>`. Ack only after the
   chat action succeeded; an unacked event will wake again, which is the
   intended retry. Never ack an event you did not handle.

## Commands

| Command | Purpose |
| --- | --- |
| `adpc-muse watcher start\|stop\|status` | Manage the 5-minute poller (`--foreground` for systemd). |
| `adpc-muse doctor [--json] [--queue-event-on-fail]` | Health checks; plain doctor reports only, flag queues `doctor_failure`. |
| `adpc-muse check --once` | One poll cycle now (Rules A/B), queue events. |
| `adpc-muse map list\|record <ID> <chat_id>` | Issue → chat map (source of truth). |
| `adpc-muse events list\|ack <id>\|test` | Inspect / ack / inject a test event. |
| `adpc-muse install` | State home, bin link, skills, guest systemd system unit, legacy map import. |
| `adpc-muse watcher checkpoint --stage <s>` | Write `state/restart-test.json` for post-reboot comparison. |
| `adpc-muse --help\|--version\|--json` | Help, version, machine-readable output. |

## Stop / uninstall

```bash
adpc-muse watcher stop   # desired=stopped first; also stops the system service
# disable the hook via Muse hooks tools (hooks.disable / hooks.remove)
systemctl disable adpc-muse-watcher.service                # optional, full uninstall
rm /etc/systemd/system/adpc-muse-watcher.service           # optional
systemctl daemon-reload
```

State in `~/.adpc-muse` is kept unless you delete it; deleting it loses the
map and watermarks (issues may re-fire as new). Verify stop with
`adpc-muse watcher status` reporting stopped.

## Troubleshooting

- **Doctor: linear auth fails** — run step 3 manually in
  `~/workspace/linear-work`. adpc-muse uses that CLI's auth; it holds no
  keys of its own.
- **Watcher won't start** — by design if doctor fails. Read the doctor
  output / `doctor_failure` event; fix that check, then start again.
- **Events queue but no chats appear** — the hook is not installed/enabled,
  or its delivery chat is wrong. Check `hooks.list`, dry-run it, confirm
  `wake` on a test event (step 9).
- **Same issue keeps firing** — map missing or ack not done. `map list`,
  `events list`; record the map, ack handled events.
- **Comment event repeats** — watermark only moves when queued; if the
  event was never queued the poller retries. Check `~/.adpc-muse/logs/`.
- **systemd `--user` fails ("Failed to connect to bus")** — observed in the
  Muse VM; the user manager is unavailable, so do not use a user unit.
  The guest **system** manager works and boots `default.target`; the unit
  is a system unit with `WantedBy=default.target` and absolute paths.
  `/etc` is ephemeral and resets on VM replacement: the canonical unit
  lives under home and the self-healing hook (or `adpc-muse install`)
  restores the `/etc` copy. `@reboot` cron alone is not reliable.
- **Stale pid** — `watcher stop`/`status` are stale-safe; if status says
  running but the pid is dead, `watcher start` replaces it.

## Honest limits

- Polling, not push: up to ~5 minutes (watcher) + hook interval latency.
  Changes between polls collapse to the latest comment per issue.
- No Muse API: if the hook is disabled or the VM is down, events wait in
  the queue; nothing creates chats until a wake agent runs.
- The watcher cannot detect its own death. The hook does: desired state +
  pid liveness, local revival first, agent wake only on revival failure.
  If the hook itself is disabled, nothing revives a dead watcher.
- Boot autostart = guest system unit + `default.target`; replacement
  recovery = hook self-healing restoring the ephemeral `/etc` unit.
  Process supervision (systemd `Restart=`) is not replacement recovery,
  and neither is proven for a real reboot/replacement until that test is
  actually run. Before such a test: `adpc-muse watcher checkpoint
  --stage before-restart`; after: compare pid/desired/lastrun against
  `~/.adpc-muse/state/restart-test.json`.
- Linear access is exactly as good as the `linear` CLI's auth; if that
  expires, doctor fails and a `doctor_failure` event is queued — but if the
  watcher is also down, nobody queues it. Reconciliation matters.
