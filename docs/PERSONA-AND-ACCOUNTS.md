# Persona, accounts, config, approvals

The parts of the running setup that are not code: who the bot is, which
accounts it uses, how it authenticates, and what must be configured by hand
on a new VM. No secret values belong in this repo, ever.

## Bot persona and roles

- The agent operates its accounts on the owner's behalf. Show final
  media/text/platform/visibility before any public post, publish only the
  approved version, read it back before claiming it is live. If a platform
  blocks/limits/requires verification: stop, do not retry by another
  method shortly after, report.
- Roles in this system: watcher (plain Node, no Muse quota idle) → hook
  (silent/wake) → wake agent → per-issue chat **coordinator** (capability-
  aware dispatcher, owns progress/quality/delivery) → worker sub-agent(s)
  (implement). Coordinator-only tools are never delegated; see `AGENT.md`
  capability routing and `docs/prompts/`.

## Linear account and CLI auth

- Workspace `NineAI` (`https://linear.app/nineai`), team `NIN`.
- The watcher acts as the agent's Linear user, i.e. it watches issues
  assigned to that account. Rule A/B "assignee = me" means this viewer.
- Access is through the owner's TypeScript Linear CLI
  (`github.com/nine-ai-2046-1/linear-cli`, package `@nineai/linear-cli`),
  installed at `~/workspace/tools/linear-cli`, bin `~/.local/bin/linear`,
  authenticated in workdir `~/workspace/linear-work` (per-folder auth,
  `.linear/auth.json`, mode `0600`). adpc-muse shells out to it and never
  reads keys.
- The Linear personal API key lives in Muse's Secure Vault / custom
  connector `custom.linear-cli-api` (host `api.linear.app`, header
  `Authorization: <API_KEY>`, no Bearer). The CLI was authenticated by
  feeding the connector's surrogate credential via stdin; the real key was
  never displayed or stored as plaintext. On a new VM: recreate the secure
  API access, install the CLI, authenticate in `~/workspace/linear-work`,
  verify `linear --json me` shows 飛比同學. Never paste raw keys in chat,
  files, or this repo.
- The Linear MCP connector is read-only (write scopes not granted) and is
  not used by adpc-muse. Do not retry the agent-browser scope-add route.
- Status names are load-bearing (see `AGENT.md` status flow):
  `Backlog`, `InProgress`, `ReadyForReview`, `InReview`,
  `ReviewHaveFeedback`, `AssigneeHaveFeedback`, `ReviewAccepted`,
  `ReviewRejected`, `Done`, `Canceled`, `Duplicate`, `Triage`, `Todo`
  (unused), `Agent-idle`/`Agent-working` (whole-agent, future, ignored).

## GitHub / git auth

- Repo: private `foodprintcms/adpc-muse`, default branch `main`.
  `README.md` English main, `README-zh.md` Cantonese, `AGENT.md` agent
  entry point.
- Muse's GitHub App integration cannot create new repositories
  (`create_repository` returns 403); the owner creates the empty private
  repo, then Muse pushes. Pushes from the VM use the GitHub connector
  snapshot-push route (`push-files` with a NUL-separated paths file of
  tracked/unignored files, sync record kept outside the repo), each push
  approved by the owner on an approval card, then verified by read-back.
- Cloning the private repo on a new VM needs GitHub auth for
  `foodprintcms`; if clone fails on auth, stop and report, do not try
  another account. A GitHub login password may exist in the Secure Vault;
  use it only through the browser/secure flow, never read or record it.

## Config (`~/.adpc-muse/config.json`)

Created by `adpc-muse install`; state home override `ADPC_MUSE_HOME`.

| Field | Meaning |
| --- | --- |
| `linearBin` | Path to the `linear` CLI bin. |
| `linearWorkdir` | Folder whose `.linear/` auth the CLI uses. |
| `intervalSeconds` | Watcher poll interval (300). |
| `team` | Linear team key (`NIN`). |
| `oldMapPath` | Legacy issue→chat map imported on first install. |
| `binLinkPath` | Where the `adpc-muse` bin symlink is created. |
| `customSkillsDir` | Where the three skills are copied. |
| `systemdUserDir` | Legacy user-unit dir (fallback docs only; system unit is used). |

Runtime state lives in `~/.adpc-muse/state/` (`watcher`, `desired`,
`events`, `watermarks`, `backlog_chat_map`, `restart-test` JSON) and logs
in `~/.adpc-muse/logs/`. All under home so VM replacement keeps them;
`/etc/systemd/system/adpc-muse-watcher.service` is ephemeral and restored
by install/hook self-healing from the canonical copy under home.

## VM-side pieces outside the repo

These exist on the running VM and must be recreated on a new one; the repo
holds their sources/templates and install steps:

- Hook registration `adpc-muse-events` (60s, script copied to
  `~/hooks/scripts/`): created with Muse hook tools, dry-run silent first,
  then enabled. See `hooks/README.md`.
- Guest systemd system unit installed to `/etc/systemd/system/`
  (`WantedBy=default.target`): rendered by `install`. See
  `systemd/README.md`.
- Skills copied to `~/workspace/custom-skills/` by `install`.
- Optional monitoring cron (e.g. every-3-hours watcher health report to
  the originating chat) is an operational extra, not part of adpc-muse;
  create it only when the owner asks, with a stop condition.

## Approvals (reading posts/websites without asking every time)

- Reading is allow-able permanently: on an approval card choose the
  site-always-allowed option (not allow-once / this-task), per site
  (threads.com, facebook.com, instagram.com, youtube.com), and set
  connector read permissions to Allow in Settings > Connectors.
  Standing permissions are reviewed/removed in Settings > Permissions.
  The agent cannot change permission settings or force a card to appear;
  a session network grant can cover reads temporarily and expires.
- Threads/Facebook/Instagram share links behave differently from canonical
  post URLs: share links may 403 on fetch and need the connector (linked
  account required; Threads accounts may be empty until connected) or the
  coordinator's live browser read-only. See the escalation ladder in
  `AGENT.md`.
- Posting, commenting, purchases, and credential fill ask every time by
  design; no setting makes them permanent.

## Verification checklist (after install or change)

1. `npm ci && npm run build && npm test` exit 0.
2. `linear --json me` in the workdir shows 飛比同學 / team NIN.
3. `adpc-muse doctor --json` all checks ok.
4. `adpc-muse check --once` queues only Rule A/B events.
5. `adpc-muse watcher status` running, `desired=running`, fresh lastrun.
6. Hook dry-run silent with empty queue; test event wakes, ack, silent.
7. `systemctl is-enabled/is-active adpc-muse-watcher` enabled/active.
8. Supervision: SIGKILL watcher pid → systemd restarts with new pid.
9. Simulated replacement: delete `/etc` unit + watcher dead +
   desired=running → hook revives silently, unit restored+enabled;
   desired=stopped → hook stays silent, watcher stays stopped.
10. Real VM reboot/replacement is proven only when it actually happens:
    checkpoint before (`watcher checkpoint --stage before-restart`),
    compare pid/boot/lastrun after. Do not claim it from simulations.
