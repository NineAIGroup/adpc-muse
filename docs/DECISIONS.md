# Decisions — adpc-muse

Decision log. Proposal and explore evidence: `docs/PROPOSAL.md`.
Confirmed by user 2026-12-13 unless noted.

## Naming
- Repo and CLI bin both `adpc-muse`; private repo `foodprintcms/adpc-muse`.
  One name everywhere: no separate package/CLI names to keep in sync.
- `README.md` English main file; `README-zh.md` written Cantonese,
  equivalent content. Agent docs English main. Single agent entry point:
  `AGENT.md` at repo root.

## Language / stack
- TypeScript, Node ≥ 20, commander, tsc, vitest — matches the existing
  `linear-cli` stack on the VM (Node v24 observed), so no new runtime.
- Model note: Muse Spark is the model; there is no separate coding
  model to route to. Coordinator/worker split is about attention and
  verification, not model tiers.

## State home
- `~/.adpc-muse` (override `ADPC_MUSE_HOME`): `config.json`,
  `state/{watcher,events,watermarks,backlog_chat_map}.json`, `logs/`.
  Under home so it survives VM restart/replacement; never committed.
- Legacy map `~/workspace/linear-work/backlog_chat_map.json` is imported
  on install only if the new map is empty (never overwrites live mapping).

## Map is source of truth
- Issue → chat mapping lives in `backlog_chat_map.json`, recorded via
  `adpc-muse map record`. Never infer mapping from chat titles: titles get
  renamed, chats get archived; the map is explicit. If a mapped chat is
  deleted/archived, remove/repair the map entry deliberately, then the
  issue can re-fire.
- `_LinearStatus` is a reserved map key for the doctor-failure chat.

## Rule A: status name, not type
- `linear issue list --status Backlog` returns both status name `Backlog`
  and `Agent-idle` (type `backlog`). Rule A therefore filters client-side:
  status name exactly `Backlog`, ignore all `Agent-*`. Verified in explore
  (NIN-455 Backlog vs NIN-440 Agent-idle).

## Rule B: exclude list, not include list
- Comment-check every assigned status except
  `Done`/`Canceled`/`Duplicate`/`Triage`/`InReview` and `Agent-*`.
  Included by construction: `Todo`, `InProgress`, `ReadyForReview`,
  `ReviewAccepted`, `ReviewRejected`, `ReviewHaveFeedback`,
  `AssigneeHaveFeedback`. `ReadyForReview` must be included (reviewers
  comment there); `InReview` excluded (reviewer actively working, comments
  surface when status moves). New statuses default to checked, which fails
  loud rather than silent.

## Watermark on queue, ack separate
- The comment watermark moves when the event is queued, so the same comment
  is not re-queued every poll while awaiting handling.
- Ack is separate and happens after the wake agent's chat action succeeds.
  Unacked = retry on next wake. This gives at-least-once delivery to chats
  without duplicate queueing.

## Hook architecture / zero quota
- Watcher is plain Node: polls Linear via the `linear` CLI, queues events,
  logs. It cannot create Muse chats or send messages; there is no public
  Muse API/webhook/SSH push into Muse — external systems can only leave
  data where Muse polls. So: watcher writes a local queue, a Muse hook
  polls the queue, silent when empty (no agent, no quota), wake with
  payload when pending. Wake agent creates/sends chats, records map, acks.
- Hook script reads only the local events file: no secrets, no connector
  credentials, no network. Matches Muse hook constraints (hooks have no
  connector credentials; detector must be lightweight).
- Plain doctor reports only (no event spam); `watcher start` runs it with
  `--queue-event-on-fail`, queueing `doctor_failure`. Doctor creates no chats. Same
  path as everything else, routed to the `LinearStatus` chat.

## Coordinator / worker split
- Per-issue chat agent is coordinator, not worker: spawns worker
  sub-agent(s), stays free for user/main/new comments, forwards comments,
  owns progress/quality/deliverable, verifies. Worker implements issue +
  sub-issues under standing orders, spawns nothing further (depth 1).
- Reason: a chat agent buried in implementation cannot respond to the user
  or to reviewer feedback, and self-verification by the implementer is
  weak. Split keeps responsiveness and gives an independent check.

## Status flow choices
- `Backlog` = assignee picks up; picked up → `InProgress`. `Todo` unused:
  do not transition to Todo (kept in Rule B's checked set only because the
  exclude-list design defaults to checked).
- Worker done → `ReadyForReview`, never `Done` on self-test.
- `ReviewHaveFeedback` reviewer → agent; agent handling → `InProgress`;
  agent feedback to reviewer → Linear comment + `AssigneeHaveFeedback`.
  Two distinct feedback channels, hence both are comment-checked.
- `Agent-idle`/`Agent-working` describe the whole agent, not an issue;
  future use only. Watcher ignores all `Agent-*`.

## Linear access
- Only by shelling out to the existing `linear` CLI (auth in
  `~/workspace/linear-work`). adpc-muse reads/stores no keys. Auth expiry
  surfaces as doctor failure, not silent misbehaviour.

## systemd / auto-start (revised 2026-12-13)
- User manager unavailable in this VM (`systemctl --user`: "Failed to
  connect to bus"); a user unit was the wrong mechanism. Guest **system**
  manager works and reaches `default.target`.
- `adpc-muse install` renders a system unit with absolute paths (never
  `%h`), canonical copy `~/.adpc-muse/systemd/`, installed copy
  `/etc/systemd/system/`, daemon-reload + enable, `WantedBy=default.target`,
  foreground, `Restart=on-failure`. Service context needs egress proxy/CA
  env: `EnvironmentFile=-/etc/environment` + `NODE_USE_ENV_PROXY=1`
  (without it, Linear fetch fails in service context — observed).
- `/etc` is ephemeral on replacement; desired state
  (`state/desired.json`, stop saved before stopping) + self-healing hook
  is the replacement-recovery path. Supervision != replacement recovery;
  real reboot/replacement unverified until run. Checkpoint:
  `state/restart-test.json` via `watcher checkpoint --stage before-restart`.

## Verification log (2026-12-13, coordinator)
- npm run build exit 0; npm test 11/11 passed.
- Clean temp ADPC_MUSE_HOME: install imported NIN-440/NIN-455, doctor ok,
  live check queued 0 (NIN-455 skippedMapped, NIN-440 ignoredAgent),
  events test -> hook wake (real hook runtime) -> ack -> hook silent.
- Real home: install ok (systemd warn: user bus unavailable), doctor ok,
  check queued 0, watcher started pid recorded in ~/.adpc-muse/state/
  watcher.json, first check ok, next run +300s. Hook adpc-muse-events
  dry_run silent (pending 0), then enabled, delivery main, 60s poll.
- GitHub: user created empty private foodprintcms/adpc-muse; snapshot push
  main 8633254 verified by read-back.
- Auto-start fix verification (2026-12-13): npm test 15/15; systemd system
  service active; SIGKILL supervision restart with new pid; simulated
  replacement (unit deleted + watcher dead, desired=running) hook dry-run
  silent restarted=true, unit reinstalled+enabled; intentional stop hook
  dry-run silent, watcher stayed stopped. Real VM reboot not yet run.

## Capability routing lesson (NIN-490, 2026-12-13)
- Watcher flow worked end to end on a new Backlog issue (NIN-490, a Threads
  share link): chat created, Backlog -> InProgress, worker spawned.
- Wasted rounds: worker had no linked Threads account (connector
  `post --url` needs account-id), share link fetch returned HTTP 403,
  search found no copy, worker posted a blocker; coordinator then asked
  the worker to use the live browser, which a generic worker sub-agent
  cannot do (no `browser.browse` tool). Coordinator finally ran the live
  browser read-only itself, resolved share -> canonical post, worker
  wrote the deliverable comment, ReadyForReview. Contrast: a canonical
  Threads post URL in a normal chat was answered via social/public search
  with no browser. Share vs canonical links behave differently.
- Decision: capability routing table + escalation ladder +
  `NEEDS_COORDINATOR_TOOL` return + small-task direct rule, in
  coordinator/worker prompts and skills and AGENT.md. Prompt routing
  mitigates the runtime tool asymmetry; it does not give workers a
  browser. Blocker comments require evidence every ladder route was tried.

## Muse-native adaptation, not a rigid ADPC port (2026-12-13)
- User direction: the original ADPC design came from Grok/OpenCode-style
  harnesses, where dispatcher and worker sessions are closer in capability.
  Muse is different by system design: the chat agent holds the gated
  tools (live browser, chat create/send, artifacts/spaces, approvals,
  connector consent, send-on-behalf), generic worker sub-agents do not.
- Therefore adpc-muse does not rigidly copy the original coordinator/
  worker split. The Muse coordinator is a capability-aware dispatcher:
  before dispatching, it must know what a worker can and cannot do, route
  worker-capable work to workers, and do coordinator-only steps itself.
  "Coordinator, not worker" means own progress/quality/delivery and stay
  free for comments on long/parallel work; it is not a rule that the
  coordinator must never execute a step, and small tasks are done directly.
- Any future ADPC feature ported here must be re-checked against Muse
  tool asymmetry first, and the adaptation recorded in this file, rather
  than assumed to transfer unchanged from Grok/OpenCode.
