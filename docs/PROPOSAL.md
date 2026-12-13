# Proposal: adpc-muse

Status: confirmed by user 2026-12-13. Coordinator-led, worker-implemented.
Verified change flow: Explore (done, below) -> Propose (this file) -> Apply
(workers A/B) -> Review/Verify (coordinator, live) -> Fix -> Archive
(GitHub private repo push + read-back, or exact blocker) -> Follow up.

## Explore evidence (2026-12-13)
- `~/workspace/adpc-muse` did not exist. GitHub `foodprintcms/adpc-muse`:
  search total_count 0; get_file_contents 404. Repo must be created.
- Node v24.22.1, npm 10.9.4. Existing linear-cli is TypeScript/commander.
- Linear viewer: 飛比同學 <viewer-id>, team NIN.
  Auth in ~/workspace/linear-work, api-key file storage.
- Statuses (14): Triage, Backlog, Todo, InProgress, Done, Canceled,
  Duplicate, InReview, ReviewRejected, Agent-idle, Agent-working,
  ReviewHaveFeedback, ReadyForReview, ReviewAccepted,
  AssigneeHaveFeedback (15 lines observed incl. new status; list is source).
- `linear --json issue list --assignee me --status Backlog` returns BOTH
  status name Backlog (NIN-455) and Agent-idle (NIN-440, type backlog).
  Rule A must filter client-side: status === "Backlog", ignore Agent-*.
- `linear --json comment list --issue NIN-455` returns data[] (empty here).
- Existing map: NIN-440 -> 00000000-0000-4000-8000-000000000440,
  NIN-455 -> 00000000-0000-4000-8000-000000000455.
- systemd user bus unavailable in this VM ("Failed to connect to bus").
  Install must report that honestly, not claim enable succeeded.

## Design
- TypeScript CLI `adpc-muse`, Node >=20, commander, tsc, vitest.
  Commands: watcher start|stop|status, doctor, check --once,
  map list|record, events list|ack|test, install, --help, --version, --json.
- State home: ~/.adpc-muse (ADPC_MUSE_HOME override):
  config.json, state/{watcher,events,watermarks,backlog_chat_map}.json, logs/.
  Never committed. Import old map on install if new map empty.
- Linear only via shelling out to linear CLI. No keys/credentials read.
- Rule A: assignee=me, status name exactly Backlog, ignore Agent-*,
  unmapped -> event new_backlog_issue.
- Rule B: assignee=me, status not in Done/Canceled/Duplicate/Triage/
  InReview, not Agent-*; latest comment author != viewer and id !=
  watermark -> event issue_comment; watermark moves when queued.
  Events have id, status pending/done, ack via `events ack <id>`.
- Zero idle quota: watcher is plain Node, cannot create Muse chats.
  It only polls + queues events. Muse hook reads local queue only:
  silent when empty, wake with payload when pending. Wake agent creates/
  sends chats, records map, acks. Doctor failure queues doctor_failure
  for LinearStatus chat; doctor itself creates no chats.
- watcher start: stop existing first, doctor first, fail = no start,
  non-zero exit, doctor_failure event. Daemonize or --foreground.
  status always JSON. stop kills pid-file instance, stale-safe.
- Coordinator chat agent spawns worker sub-agent(s); worker follows
  adapted standing orders. Questions/replies via Linear comments.
  Status flow documented in AGENT.md (Backlog->InProgress->ReadyForReview,
  ReviewHaveFeedback->InProgress->comment+AssigneeHaveFeedback, etc.).
  Todo unused. Agent-idle/working future only, watcher ignores Agent-*.

## Workers
- A: src/, package.json, tsconfig, vitest config, test/ (mock linear fixture).
- B: AGENT.md, README.md, README-zh.md, skills/, docs/prompts/,
  docs/DECISIONS.md, hooks/, systemd/, .gitignore.
- Coordinator: review, live verify (doctor/check/watcher cycle/temp home),
  fix, GitHub create+push+read-back or blocker, start watcher if doctor ok.

## Definition of done
npm test + build pass; live doctor/check/watcher cycle pass; idle check
queues no duplicates for NIN-440 (ignored) / NIN-455 (mapped skip);
clean-home install verified; GitHub private repo pushed+read back or
exact blocker; skills/AGENT.md/READMEs present.
