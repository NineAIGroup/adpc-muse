---
name: adpc-muse
description: Operate the adpc-muse Linear watcher in natural language — check watcher status, start/stop watcher, run doctor, check for new backlog or comments, inspect/record the issue-to-chat map, list/ack/test events, install. Triggers include "check watcher status", "start watcher", "stop watcher", "doctor", "any new backlog", "any new comments", "adpc-muse", "Linear watcher".
---

# adpc-muse — operate the watcher

adpc-muse watches Linear for issues assigned to the agent and queues events
locally; a Muse hook wakes an agent when events are pending, and that wake
agent creates/sends chats. Full setup/operations: `~/workspace/adpc-muse/AGENT.md`.

Hard rule: **never claim the watcher creates chats.** The watcher is plain
Node polling Linear via the `linear` CLI and queueing events in
`~/.adpc-muse/state/events.json`. It cannot create Muse chats or send
messages (no public Muse API/webhook). Only a woken agent does that.

## Commands (exact)

```bash
adpc-muse watcher start        # desired=running, stops existing, doctor first, refuses if doctor fails
adpc-muse watcher stop         # desired=stopped saved BEFORE stopping; hook never revives it
systemctl start adpc-muse-watcher   # supervised start (guest system unit, preferred)
systemctl status adpc-muse-watcher
adpc-muse watcher checkpoint --stage before-restart  # state/restart-test.json
adpc-muse watcher status       # always JSON
adpc-muse doctor               # health checks; add --json for machine output
adpc-muse check --once         # one poll cycle now (Rules A/B), queue events
adpc-muse map list
adpc-muse map record <ISSUE_ID> <chat_id>
adpc-muse events list
adpc-muse events ack <event_id>
adpc-muse events test          # inject a test event (wake path check)
adpc-muse install
adpc-muse --help / --version / --json
```

State home: `~/.adpc-muse` (override `ADPC_MUSE_HOME`):
`config.json`, `state/{watcher,desired,events,watermarks,backlog_chat_map}.json`,
`logs/`. The map is the source of truth for issue → chat; never infer from
chat titles.

## Natural language → action

- "check watcher status" / "is the watcher running" → `watcher status`;
  report running/stopped, pid, last check if shown. Read back, don't guess.
- "start/stop watcher" → supervised `systemctl start adpc-muse-watcher`
  (or `watcher start` daemon) / `watcher stop`, then `watcher status` to
  verify running + `desired` before reporting. If start refuses, report
  the doctor failure verbatim; do not force it.
- "watcher dead / after restart / VM replaced" → `watcher status`,
  `doctor`, `systemctl status adpc-muse-watcher`; if desired=running and
  dead, `adpc-muse install` (restores ephemeral `/etc` unit from the
  canonical copy under home) then `systemctl start adpc-muse-watcher`,
  verify status. The hook normally does this locally with zero quota and
  wakes an agent only on revival failure (`watcher_dead`). Never revive
  `desired=stopped`. Boot unit is the guest SYSTEM manager
  (`WantedBy=default.target`, absolute paths); `systemctl --user` does not
  work in this VM.
- "doctor" / "is Linear connected" → `doctor`; report each failing check.
  Plain doctor creates no chats and queues nothing; watcher start queues
  `doctor_failure` on doctor failure.
- "any new backlog / comments" → `check --once` then `events list`.
  Summarise pending events by type and issue id. Do not ack events you have
  not handled; acking is the wake agent's job after chat actions succeed.
- "which chat is NIN-xxx" → `map list`, look it up. Not in map = not yet
  opened (or map lost); say so plainly.
- "record map / link issue to chat" → `map record <ID> <chat_id>`, then
  `map list` read-back to verify.
- "test the wake path" → `events test`, `events list` to confirm pending,
  and note the hook should wake and the wake agent acks with no chat
  created for a test event.
- "install / set up adpc-muse" → follow `AGENT.md` steps in order, each
  with its verification; do not skip build/test/doctor/hook dry-run.

## Watcher rules (for explaining behaviour)

- Rule A: assignee = me, status name exactly `Backlog`, not `Agent-*`,
  unmapped → `new_backlog_issue` event.
- Rule B: assignee = me, status not in
  `Done`/`Canceled`/`Duplicate`/`Triage`/`InReview`, not `Agent-*`
  (`Todo`, `InProgress`, `ReadyForReview`, `ReviewAccepted`,
  `ReviewRejected`, `ReviewHaveFeedback`, `AssigneeHaveFeedback` included),
  latest comment author != viewer (飛比同學) and id != watermark →
  `issue_comment` event. Watermark moves when queued; ack after handling.
- Poll interval 5 minutes. Idle cost zero: no model runs until the hook
  sees pending events.

## Verification habit

Every action ends with a read-back: status after start/stop, map list after
record, events list after ack/test/check, doctor output quoted for
failures. Report exact command + exit code for anything that failed.
