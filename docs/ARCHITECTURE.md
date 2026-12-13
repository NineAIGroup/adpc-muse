# Architecture — adpc-muse

Setup/operations: `AGENT.md`. Decisions: `docs/DECISIONS.md`.
Proposal/evidence: `docs/PROPOSAL.md`.

## Components

```
┌─────────┐  linear CLI (existing auth, ~/workspace/linear-work)
│ Linear  │◄──────────────────────────────┐
└─────────┘                               │ shell out, --json
                                          │
┌──────────────────┐   queue events   ┌───┴────────────────────────┐
│ adpc-muse        │─────────────────►│ ~/.adpc-muse/state/       │
│ watcher (Node,   │   write logs     │  events.json               │
│ 5-min poll)      │                  │  watermarks.json           │
└──────────────────┘                  │  backlog_chat_map.json     │
   cannot create chats                │  watcher.json (pid)        │
   no Muse API                       └───────────▲────────────────┘
                                                  │ read queue only
                                       ┌──────────┴────────────────┐
                                       │ Muse hook               │
                                       │ empty → silent (no agent) │
                                       │ pending → wake + payload  │
                                       └──────────┬────────────────┘
                                                  ▼
                                       wake agent: chat.create /
                                       chat.send_message / map record /
                                       events ack
                                                  ▼
                                       per-issue chat (coordinator)
                                         └─ worker sub-agent(s)
```

1. **Watcher** (`adpc-muse watcher start|stop|status`, `--foreground` for
   systemd): plain Node daemon. Every 5 minutes runs one check cycle
   (same code as `check --once`). Start stops any existing instance, runs
   doctor first, refuses to start on doctor failure (queues
   `doctor_failure`). Stop is pid-file based and stale-safe; status is
   always JSON.
2. **Check cycle**: Rule A (new backlog) + Rule B (new comment) against
   Linear via the `linear` CLI; queues events, moves watermarks on queue.
   See `AGENT.md` for exact rules.
3. **State** (`~/.adpc-muse`, `ADPC_MUSE_HOME` override): `config.json`,
   `state/watcher.json` (pid), `state/events.json` (queue; id, type,
   issue id, payload, status pending/done), `state/watermarks.json`
   (issue → last queued comment id), `state/backlog_chat_map.json`
   (issue → chat id, plus `_LinearStatus`), `logs/`. Never committed.
4. **Hook** (`hooks/adpc-muse-events.hook.sh`, installed to
   `~/hooks/scripts/`): reads only `events.json`. No pending → `silent`;
   pending → `wake` with JSON payload (event ids/types/issue ids).
5. **Wake agent**: handles events per `docs/prompts/coordinator.md`
   template 1; acks after successful chat actions.
6. **Coordinator chat** per issue + **worker sub-agent(s)**: skills
   `adpc-muse-coordinator` / `adpc-muse-worker`, prompts in
   `docs/prompts/`.
7. **Doctor**: Node, linear bin/auth/me, config, state writable, JSON
   valid, watcher pid, bin symlink, skills (warn). Failure queues
   `doctor_failure`; creates no chats.
8. **Install**: state home, bin link, skills → `~/workspace/custom-skills/`,
   guest systemd **system** unit (canonical under home → `/etc/systemd/system/`,
   enable, `WantedBy=default.target`), legacy map import if new map empty.

## Data flow invariants

- At-least-once to chats: watermark moves on queue (no duplicate queueing),
  ack only after handling (unacked re-wakes).
- Map is source of truth for issue → chat; titles are display only.
- No secrets anywhere in adpc-muse: Linear auth belongs to the `linear`
  CLI; hook has no credentials; revival runs local commands only.
- Idle zero quota: watcher timer + hook file read; no model until wake.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Linear auth expired | Doctor/check fail; `doctor_failure` queued if watcher/doctor runs; watcher refuses to (re)start. |
| Watcher dead | Hook detects desired=running + dead pid, revives locally (install + systemctl start), silent on success; wake `watcher_dead` only on revival failure. desired=stopped never revived. |
| Hook disabled | Events queue and wait; nothing creates chats until re-enabled. |
| VM restart/replacement | Home survives; `/etc` unit may reset. System unit + default.target for boot; hook self-healing restores unit/watcher after replacement. Real reboot test still required as proof. |
| Mapped chat deleted | Map entry stale; comment events send to a dead chat. Repair map deliberately (`map record` new chat). |
| Duplicate wake | Possible if ack fails after chat action; coordinator should tolerate a repeated comment/new-issue notice. |

## Boundaries

- Polling only, both watcher (5 min) and hook (suggested 60 s): latency is
  inherent; only the latest comment per issue surfaces per cycle.
- No push into Muse exists for external processes; the queue + hook is
  the bridge. Anything claiming the watcher creates chats is wrong.
