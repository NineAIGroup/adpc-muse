# adpc-muse

Agent-driven project coordinator for Muse: watch Linear for work assigned
to the agent, and turn each issue into its own Muse chat — with zero Muse
quota burned while idle.

Private repo: `foodprintcms/adpc-muse`. CLI bin: `adpc-muse`.
Cantonese version: [README-zh.md](README-zh.md).
Agents setting this up: start at [AGENT.md](AGENT.md) (single entry point,
ordered steps, each with verification).

## Why

Assigning an issue to the agent in Linear should be enough to get work
started: a dedicated chat opens, a coordinator agent picks it up, spawns a
worker, and reviewer comments flow back into the same chat. Doing that with
a cron agent polling every few minutes would burn quota around the clock,
including when nothing is happening. adpc-muse splits the job so the
always-on part is plain Node with no model in the loop.

## How it works

```
Linear (assignee = agent)
   │  poll every 5 min via existing `linear` CLI (no keys read)
   ▼
adpc-muse watcher  (plain Node; cannot create chats, no Muse API)
   │  queues events: new_backlog_issue / issue_comment / doctor_failure
   ▼
~/.adpc-muse/state/events.json
   │  Muse hook polls the local queue only
   ├─ empty   → silent, no agent wakes, zero quota
   └─ pending → wake agent with event payload
                   │  creates/sends chats, records map, acks events
                   ▼
              per-issue chat = coordinator agent
                   │  spawns worker sub-agent(s), forwards comments,
                   │  owns progress / quality / delivery, verifies
                   ▼
              worker implements issue + sub-issues,
              reports evidence in Linear comments
```

Watcher rules:

- **New backlog:** assignee = me, status name exactly `Backlog` (not type;
  `Agent-idle` is type `backlog` and is ignored), not `Agent-*`, not already
  mapped to a chat → `new_backlog_issue` event.
- **New comment:** assignee = me, status not in
  `Done`/`Canceled`/`Duplicate`/`Triage`/`InReview`, not `Agent-*`, latest
  comment not from the viewer and not already watermarked →
  `issue_comment` event. Watermark moves when queued; ack after handling.
- **Doctor failure** queues `doctor_failure`, routed by the wake agent to a
  `LinearStatus` chat. Doctor itself creates no chats.

## Install (quickstart)

Prerequisites: Node ≥ 20, and the `linear` CLI authenticated in
`~/workspace/linear-work` (`linear --json me` succeeds there). adpc-muse
holds no Linear credentials; it shells out to that CLI.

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

Then install the Muse hook (`hooks/README.md`): copy the hook script to
`~/hooks/scripts/`, register via `hooks.add`, dry-run, enable. Verify idle
silence and the wake path with `adpc-muse events test`. Full verified
procedure: [AGENT.md](AGENT.md).

State lives in `~/.adpc-muse` (override `ADPC_MUSE_HOME`):
`config.json`, `state/{watcher,events,watermarks,backlog_chat_map}.json`,
`logs/`. On install, a legacy map at
`~/workspace/linear-work/backlog_chat_map.json` is imported if the new map
is empty. The map is the source of truth for issue → chat (never chat
titles). Example shape, placeholder ids only — never commit a real map:

```json
{ "NIN-000": "<chat-id>", "_LinearStatus": "<chat-id>" }
```

## Commands

| Command | Purpose |
| --- | --- |
| `adpc-muse watcher start\|stop\|status` | 5-minute poller. Start stops any existing instance, runs doctor first, refuses on doctor failure. Status is JSON. |
| `adpc-muse doctor [--json]` | Node, linear bin/auth/me, config, state writable, JSON valid, watcher pid, bin symlink, skills (warn). |
| `adpc-muse check --once` | Run one poll cycle now. |
| `adpc-muse map list\|record <ID> <chat_id>` | Issue → chat map. |
| `adpc-muse events list\|ack <id>\|test` | Event queue: inspect, ack after handling, inject test event. |
| `adpc-muse install` | State home, bin link, skills to `~/workspace/custom-skills/`, guest systemd system unit, legacy map import. |
| `adpc-muse --help\|--version\|--json` | Help, version, machine-readable output. |

## Status flow

| Status | Meaning |
| --- | --- |
| `Backlog` | Assigned, not picked up. Watcher fires Rule A. |
| `InProgress` | Coordinator picked it up; worker on it. Handling `ReviewHaveFeedback` also returns here. |
| `ReadyForReview` | Worker done + self-verified. Never `Done` on self-test. |
| `InReview` | Reviewer reviewing; watcher comment-check excludes it. |
| `ReviewHaveFeedback` | Reviewer → agent. Agent handling → `InProgress`. |
| `AssigneeHaveFeedback` | Agent → reviewer: Linear comment + this status. |
| `ReviewAccepted` / `ReviewRejected` | Reviewer outcomes. |
| `Done` / `Canceled` / `Duplicate` | Final. |
| `Triage` | Needs triage; watcher ignores. |
| `Todo` | Unused. Do not transition to Todo. |
| `Agent-idle` / `Agent-working` | Whole-agent state, future only; watcher ignores `Agent-*`. |

Questions/replies/approvals go in Linear comments. Status stays timely and
truthful. The per-issue chat agent is a coordinator (spawns workers, stays
free for the user and new comments, verifies delivery); workers implement
under standing orders in `docs/prompts/worker.md` and the
`adpc-muse-worker` skill. Capability routing matters: workers have no live
browser, chat create/send, artifact builds, or approval surfaces — those
are coordinator-only steps the coordinator runs itself, feeding verified
results to the worker (`NEEDS_COORDINATOR_TOOL` escalation, link-extraction
ladder, and a small-task direct rule are in `docs/prompts/coordinator.md`).

## Zero quota, privacy, secrets

- Idle = a Node timer + a hook reading a local file. No model runs until an
  event is pending. The watcher cannot create Muse chats or send messages;
  there is no public Muse API/webhook for it to call. Only the woken agent
  creates/sends chats, records the map, and acks.
- No secrets are read or stored by adpc-muse. Linear access is the existing
  `linear` CLI's own auth in `~/workspace/linear-work`. The hook script
  reads only local state under `~/.adpc-muse/state/` — no connector
  credentials.
- State, logs, and the real chat map live under home, never in git
  (`.gitignore` covers them; examples use placeholder ids).

## Limits (honest)

- Polling latency: up to ~5 min watcher + hook interval. Only the latest
  comment per issue is surfaced per cycle.
- If the hook is disabled or the VM is down, events wait in the queue.
- The watcher cannot report its own death; the hook detects it (desired
  state + pid liveness), revives it locally first (zero quota), and wakes
  an agent only if revival fails. `desired=stopped` is never revived.
- Boot autostart uses the guest systemd **system** manager
  (`/etc/systemd/system/adpc-muse-watcher.service`, `WantedBy=default.target`,
  absolute paths; canonical copy under `~/.adpc-muse/systemd/`). The user
  manager is unavailable in the Muse VM (`systemctl --user` bus failure
  observed), so no user unit. `/etc` resets on VM replacement; the
  self-healing hook restores the unit. Supervision (`Restart=`) is not
  replacement recovery, and a real reboot/replacement test is still the
  only proof. Checkpoint before such a test:
  `adpc-muse watcher checkpoint --stage before-restart`.
- Linear auth expiry surfaces as doctor failure — provided something runs
  doctor or the watcher is alive to queue it.

## Layout

- `AGENT.md` — agent setup/operations entry point.
- `src/`, `test/` — TypeScript CLI (commander, vitest).
- `skills/` — `adpc-muse`, `adpc-muse-coordinator`, `adpc-muse-worker`
  (install to `~/workspace/custom-skills/`).
- `hooks/` — Muse hook script + install guide.
- `systemd/` — guest system unit template (install renders absolute paths).
- `docs/` — `PROPOSAL.md`, `DECISIONS.md`, `ARCHITECTURE.md`, `PERSONA-AND-ACCOUNTS.md`, `prompts/`.
