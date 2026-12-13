import { execFile } from "node:child_process";
import { Command } from "commander";
import { loadConfig, VERSION, type Config } from "./config.js";
import { runDoctor } from "./doctor.js";
import { runInstall } from "./install.js";
import { runCheck } from "./poll.js";
import {
  ensureInitialized, loadEvents, loadMap, queueEvent, saveDesired, saveEvents, saveMap,
} from "./store.js";
import { runWatcherForeground, startWatcherDaemon, stopWatcher, watcherStatus, writeRestartCheckpoint } from "./watcher.js";

/** Best-effort guest system service control. Never throws; a missing unit
 *  or unavailable systemctl must not block daemon-mode start/stop. */
function systemctlBestEffort(args: string[]): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile("systemctl", args, { timeout: 20_000 }, (err) => resolvePromise(!err));
  });
}
async function stopSystemServiceIfActive(cfg: Config): Promise<void> {
  // Only the real guest unit; custom systemdSystemDir (tests) must never
  // touch the live service.
  if (cfg.systemdSystemDir !== "/etc/systemd/system") return;
  const active = await systemctlBestEffort(["is-active", "--quiet", "adpc-muse-watcher.service"]);
  if (active) await systemctlBestEffort(["stop", "adpc-muse-watcher.service"]);
}

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("adpc-muse")
    .description(
      "Linear watcher for Muse. Plain Node: polls Linear via the linear CLI and queues " +
      "local events only. It cannot create Muse chats and uses zero Muse quota while idle; " +
      "a Muse hook/agent picks up pending events, creates chats, records the map, and acks.",
    )
    .version(VERSION);

  const ctx = (): { cfg: Config; configError: string | null } => {
    const loaded = loadConfig();
    return { cfg: loaded.config, configError: loaded.configError };
  };

  // ---- watcher ----
  const watcher = program.command("watcher").description("Manage the polling watcher daemon");
  watcher
    .command("start")
    .description("Stop any existing watcher, run doctor (fail = queue doctor_failure, do not start), then daemonize")
    .option("--foreground", "run in foreground (systemd / debugging) instead of daemonizing")
    .option("--json", "print watcher status JSON")
    .action(async (opts) => {
      const { cfg, configError } = ctx();
      ensureInitialized(cfg);
      const isDaemonChild = process.env.ADPC_MUSE_DAEMON_CHILD === "1";
      if (!isDaemonChild) {
        saveDesired(cfg, "running");
        // Avoid a systemd-supervised copy racing the new instance.
        // --foreground is the service ExecStart itself, so skip there.
        if (!opts.foreground) await stopSystemServiceIfActive(cfg);
        await stopWatcher(cfg);
        const doctor = await runDoctor(cfg, { configError, queueEventOnFail: true });
        if (!doctor.ok) {
          const failed = doctor.checks.filter((c) => !c.ok && c.level === "error");
          if (opts.json) printJson({ ok: false, started: false, doctor });
          else {
            process.stderr.write("doctor failed; watcher not started. doctor_failure event queued.\n");
            for (const c of failed) process.stderr.write(`  [${c.name}] ${c.detail}\n`);
          }
          process.exitCode = 1;
          return;
        }
      }
      if (opts.foreground) {
        await runWatcherForeground(cfg);
        return;
      }
      const status = await startWatcherDaemon(cfg);
      if (opts.json) printJson(status);
      else process.stdout.write(`watcher started pid=${status.pid} interval=${status.intervalSeconds}s log=${status.logFile}\n`);
    });
  watcher
    .command("stop")
    .description("Stop the watcher and record desired=stopped first (idempotent; hook will not revive it)")
    .option("--json", "print watcher status JSON")
    .action(async (opts) => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      // Save the stop decision BEFORE stopping, so hook/systemd recovery
      // can never revive an intentionally stopped watcher.
      saveDesired(cfg, "stopped");
      await stopSystemServiceIfActive(cfg);
      const { stoppedPid } = await stopWatcher(cfg);
      const status = watcherStatus(cfg);
      if (opts.json) printJson(status);
      else process.stdout.write(stoppedPid ? `watcher stopped pid=${stoppedPid}\n` : "watcher already stopped\n");
    });
  watcher
    .command("status")
    .description("Watcher status (always JSON on stdout, even when stopped)")
    .option("--json", "JSON output (default for status)")
    .action(() => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      printJson(watcherStatus(cfg));
    });

  watcher
    .command("checkpoint")
    .description("Write state/restart-test.json (pid/desired/stage) for post-reboot comparison")
    .option("--stage <stage>", "stage label, e.g. before-restart", "manual")
    .option("--json", "print JSON")
    .action((opts) => {
      const { cfg } = ctx();
      printJson(writeRestartCheckpoint(cfg, String(opts.stage)));
    });

  // ---- doctor ----
  program
    .command("doctor")
    .description(
      "Check node, linear bin/auth/me, config, state, watcher, bin symlink, skills. " +
      "Plain doctor only reports; --queue-event-on-fail (used by watcher start) also queues " +
      "a doctor_failure event for the LinearStatus chat.",
    )
    .option("--json", "print JSON {ok, checks, viewer}")
    .option("--queue-event-on-fail", "queue a doctor_failure event if error-level checks fail")
    .action(async (opts) => {
      const { cfg, configError } = ctx();
      const result = await runDoctor(cfg, { configError, queueEventOnFail: Boolean(opts.queueEventOnFail) });
      if (opts.json) printJson(result);
      else {
        for (const c of result.checks) {
          process.stdout.write(`${c.ok ? "ok  " : c.level === "warn" ? "warn" : "FAIL"} ${c.name}: ${c.detail}\n`);
        }
        process.stdout.write(result.ok ? "doctor: ok\n" : "doctor: FAILED\n");
      }
      if (!result.ok) process.exitCode = 1;
    });

  // ---- check ----
  program
    .command("check")
    .description("Run one read-only poll cycle now (no Linear mutations) and queue any new events")
    .option("--once", "run a single poll cycle and exit")
    .option("--json", "print JSON summary")
    .action(async (opts) => {
      const { cfg } = ctx();
      const summary = await runCheck(cfg);
      if (opts.json) printJson(summary);
      else {
        process.stdout.write(
          `checked ${summary.checkedAt} viewer=${summary.viewer.name}\n` +
          `ruleA backlog=[${summary.ruleA.backlog.join(",")}] queued=[${summary.ruleA.queued.join(",")}] ` +
          `skippedMapped=[${summary.skippedMapped.join(",")}] ignoredAgent=[${summary.ignoredAgent.join(",")}]\n` +
          `ruleB checked=[${summary.ruleB.checked.join(",")}] queued=[${summary.ruleB.queued.join(",")}]\n` +
          `eventsQueued=[${summary.eventsQueued.join(",")}]\n`,
        );
      }
    });

  // ---- map ----
  const map = program.command("map").description("Issue -> chat mapping (state/backlog_chat_map.json)");
  map
    .command("list")
    .description("List mapped issues")
    .option("--json", "print JSON")
    .action((opts) => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      const file = loadMap(cfg);
      if (opts.json) printJson(file);
      else {
        const entries = Object.values(file.chats);
        if (!entries.length) process.stdout.write("(no mappings)\n");
        for (const e of entries) process.stdout.write(`${e.issue_id} -> ${e.chat_id}  ${e.issue_title}\n`);
      }
    });
  map
    .command("record")
    .description("Record issue -> chat mapping")
    .argument("[issue]", "issue identifier, e.g. NIN-455")
    .argument("[chatId]", "Muse chat id")
    .option("--issue <id>", "issue identifier")
    .option("--chat-id <id>", "Muse chat id")
    .option("--title <title>", "issue title")
    .option("--chat-title <title>", "chat title")
    .option("--url <url>", "issue url")
    .option("--json", "print JSON")
    .action((issueArg, chatArg, opts) => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      const issue = opts.issue ?? issueArg;
      const chatId = opts.chatId ?? chatArg;
      if (!issue || !chatId) {
        process.stderr.write("usage: adpc-muse map record <issue> <chatId> [--title T] [--chat-title T] [--url U]\n");
        process.exitCode = 2;
        return;
      }
      const file = loadMap(cfg);
      const existing = file.chats[issue];
      const entry = {
        issue_id: issue,
        issue_title: opts.title ?? existing?.issue_title ?? "",
        chat_id: chatId,
        chat_title: opts.chatTitle ?? existing?.chat_title ?? `${issue}${opts.title ? ` - ${opts.title}` : ""}`,
        issue_url: opts.url ?? existing?.issue_url ?? "",
        mapped_at: new Date().toISOString(),
      };
      file.chats[issue] = entry;
      saveMap(cfg, file);
      if (opts.json) printJson(entry);
      else process.stdout.write(`${issue} -> ${chatId}\n`);
    });

  // ---- events ----
  const events = program.command("events").description("Local event queue (state/events.json)");
  events
    .command("list")
    .description("List queued events")
    .option("--pending", "only pending events")
    .option("--json", "print JSON")
    .action((opts) => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      const file = loadEvents(cfg);
      const list = opts.pending ? file.events.filter((e) => e.status === "pending") : file.events;
      if (opts.json) printJson({ version: file.version, events: list });
      else {
        if (!list.length) process.stdout.write("(no events)\n");
        for (const e of list) {
          process.stdout.write(`${e.id} ${e.status} ${e.type} ${e.issue?.identifier ?? ""} ${e.createdAt}\n`);
        }
      }
    });
  events
    .command("ack")
    .description("Mark an event done")
    .argument("<id>", "event id")
    .option("--json", "print JSON")
    .action((id, opts) => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      const file = loadEvents(cfg);
      const event = file.events.find((e) => e.id === id);
      if (!event) {
        process.stderr.write(`unknown event id: ${id}\n`);
        process.exitCode = 1;
        return;
      }
      event.status = "done";
      event.ackedAt = new Date().toISOString();
      saveEvents(cfg, file);
      if (opts.json) printJson(event);
      else process.stdout.write(`acked ${id}\n`);
    });
  events
    .command("test")
    .description("Queue a clearly-marked test event (ackable; creates no chat)")
    .option("--json", "print JSON")
    .action((opts) => {
      const { cfg } = ctx();
      ensureInitialized(cfg);
      const { event } = queueEvent(cfg, {
        type: "test",
        message: "TEST event from `adpc-muse events test` — no chat should be created for this",
      });
      if (opts.json) printJson(event);
      else process.stdout.write(`queued test event ${event.id}\n`);
    });

  // ---- install ----
  program
    .command("install")
    .description(
      "Create state/config, import legacy map if empty, symlink bin to ~/.local/bin/adpc-muse, " +
      "copy skills/, generate the guest systemd SYSTEM unit (canonical copy under home, " +
      "installed to /etc/systemd/system + enable when writable; reports honestly otherwise), " +
      "report hook template. Idempotent; never overwrites config/map data.",
    )
    .option("--json", "print JSON summary with per-step ok/warn/skipped")
    .action(async (opts) => {
      const { cfg } = ctx();
      const result = await runInstall(cfg);
      if (opts.json) printJson(result);
      else {
        for (const s of result.steps) process.stdout.write(`${s.status.padEnd(7)} ${s.name}: ${s.detail}\n`);
      }
    });

  return program;
}

export async function main(argv: string[] = process.argv): Promise<void> {
  await buildProgram().parseAsync(argv);
}
