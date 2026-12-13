# Guest systemd SYSTEM unit

Boot autostart uses the guest **system** manager, not the user manager:
`systemctl --user` fails in this VM ("Failed to connect to bus: No medium
found"), while the system manager runs and reaches `default.target`
(minimal Hatch target — not `multi-user.target`, not a login session).

`adpc-muse install` renders the unit with **absolute paths** for the actual
home/repo/state (`%h` is wrong for the system manager), writes the
canonical copy under home, installs it, and enables it:

- Canonical (persistent, under home): `~/.adpc-muse/systemd/adpc-muse-watcher.service`
- Installed (ephemeral): `/etc/systemd/system/adpc-muse-watcher.service`
- `systemctl daemon-reload && systemctl enable adpc-muse-watcher`
- `WantedBy=default.target`, foreground `ExecStart`, `Restart=on-failure`,
  `RestartSec=10`, start limits, `TimeoutStopSec=15`,
  `KillMode=control-group`, `Environment=ADPC_MUSE_HOME=...` and PATH
  including `~/.local/bin`.

Operate / verify:

```bash
systemctl status adpc-muse-watcher
systemctl is-enabled adpc-muse-watcher
adpc-muse watcher status        # pid / desired / lastrun from adpc-muse itself
adpc-muse watcher checkpoint --stage before-restart
```

## Replacement recovery (the honest part)

`/etc` resets on VM replacement, so the installed unit alone does **not**
establish recovery. Home persists: state, desired flag, canonical unit,
repo, and the hook registration. Recovery path:

1. Hook ticks (60s): `desired=running` + watcher dead → local revival,
   zero Muse quota: `adpc-muse install` (restores `/etc` unit + enable),
   then `systemctl start`, else daemon `adpc-muse watcher start`.
2. Revival failure → hook wakes an agent with a `watcher_dead` payload.
3. `desired=stopped` (intentional `adpc-muse watcher stop`, saved before
   stopping) is never revived.

Supervision (`Restart=` after a crash, manager intact) and replacement
recovery (unit gone, prerequisites restored) are different failure modes;
test each separately. A real reboot/replacement remains unverified until
actually run — checkpoint first (`state/restart-test.json`), compare
pid/desired/lastrun after.

A user unit is fallback documentation only, for environments where a user
manager demonstrably works; it is not installed by `adpc-muse install`.
