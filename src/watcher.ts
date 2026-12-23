import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths, VERSION, type Config } from "./config.js";
import { ensureInitialized, loadDesired, loadWatcher, saveDesired, saveWatcher, writeJsonAtomic, type DesiredState, type WatcherFile } from "./store.js";

/**
 * Watcher daemon: plain Node polling + local event queue only.
 * It cannot create Muse chats and consumes zero Muse quota while idle.
 */

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Verify via /proc cmdline when available; true if unverifiable-but-alive
 *  only when /proc is absent. Mismatch => false (never kill strangers). */
export function pidLooksLikeWatcher(pid: number): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    return cmdline.includes("adpc-muse") && cmdline.includes("watcher");
  } catch {
    return !existsSync("/proc/self/cmdline");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function defaultWatcher(cfg: Config): WatcherFile {
  const p = paths(cfg);
  return {
    pid: null,
    createdAt: null,
    lastRunAt: null,
    nextRunAt: null,
    running: false,
    intervalSeconds: cfg.intervalSeconds,
    version: VERSION,
    logFile: p.logFile,
    stateDir: p.stateDir,
  };
}

export interface WatcherStatus {
  pid: number | null;
  created: string | null;
  createdAt: string | null;
  lastrun: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  running: boolean;
  desired: DesiredState;
  intervalSeconds: number;
  version: string;
  logFile: string;
  stateDir: string;
}

export function watcherStatus(cfg: Config): WatcherStatus {
  const w = loadWatcher(cfg) ?? defaultWatcher(cfg);
  const alive = Boolean(w.pid && pidAlive(w.pid) && pidLooksLikeWatcher(w.pid));
  const running = Boolean(w.running && alive);
  return {
    pid: running ? w.pid : null,
    created: w.createdAt,
    createdAt: w.createdAt,
    lastrun: w.lastRunAt,
    lastRunAt: w.lastRunAt,
    nextRunAt: running ? w.nextRunAt : null,
    running,
    desired: loadDesired(cfg),
    intervalSeconds: w.intervalSeconds ?? cfg.intervalSeconds,
    version: w.version ?? VERSION,
    logFile: w.logFile ?? paths(cfg).logFile,
    stateDir: w.stateDir ?? paths(cfg).stateDir,
  };
}

/**
 * Stop pid-file instance if it is really our watcher. Idempotent.
 * Does NOT change desired state: `watcher stop` saves desired=stopped
 * before calling this; `watcher start` stops the old instance first and
 * must not record an intentional stop.
 */
export async function stopWatcher(cfg: Config): Promise<{ stoppedPid: number | null }> {
  ensureInitialized(cfg);
  const w = loadWatcher(cfg);
  let stoppedPid: number | null = null;
  if (w?.pid && pidAlive(w.pid)) {
    if (pidLooksLikeWatcher(w.pid)) {
      stoppedPid = w.pid;
      try { process.kill(w.pid, "SIGTERM"); } catch { /* already gone */ }
      for (let i = 0; i < 30 && pidAlive(w.pid); i++) await sleep(100);
      if (pidAlive(w.pid) && pidLooksLikeWatcher(w.pid)) {
        try { process.kill(w.pid, "SIGKILL"); } catch { /* ignore */ }
        for (let i = 0; i < 20 && pidAlive(w.pid); i++) await sleep(100);
      }
    }
    // pid alive but not ours: stale file, do not kill, just clean state below.
  }
  const base = w ?? defaultWatcher(cfg);
  saveWatcher(cfg, { ...base, pid: null, running: false, nextRunAt: null });
  try { unlinkSync(paths(cfg).lockPath); } catch { /* no lock */ }
  return { stoppedPid };
}

function log(cfg: Config, msg: string): void {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try { appendFileSync(paths(cfg).logFile, line); } catch { /* log best-effort */ }
  if (process.env.ADPC_MUSE_FOREGROUND_LOG === "1") process.stderr.write(line);
}

/** Foreground loop (also the daemon child body and systemd ExecStart). */
export async function runWatcherForeground(cfg: Config): Promise<void> {
  ensureInitialized(cfg);
  saveDesired(cfg, "running");
  const p = paths(cfg);
  // Lifetime lock file (pid inside); removed on clean exit.
  writeFileSync(p.lockPath, `${process.pid}\n`, "utf8");
  const createdAt = new Date().toISOString();
  const writeState = (patch: Partial<WatcherFile>) => {
    const cur = loadWatcher(cfg) ?? defaultWatcher(cfg);
    saveWatcher(cfg, {
      ...cur,
      pid: process.pid,
      createdAt: cur.createdAt && cur.pid === process.pid ? cur.createdAt : createdAt,
      running: true,
      intervalSeconds: cfg.intervalSeconds,
      version: VERSION,
      logFile: p.logFile,
      stateDir: p.stateDir,
      ...patch,
    });
  };
  writeState({ lastRunAt: null, nextRunAt: createdAt });
  log(cfg, `watcher started pid=${process.pid} interval=${cfg.intervalSeconds}s (plain Node; queues events only, zero Muse quota)`);

  let stopping = false;
  const onSignal = () => {
    stopping = true;
    const cur = loadWatcher(cfg) ?? defaultWatcher(cfg);
    saveWatcher(cfg, { ...cur, pid: null, running: false, nextRunAt: null });
    try { unlinkSync(p.lockPath); } catch { /* ignore */ }
    log(cfg, `watcher stopping pid=${process.pid}`);
    process.exit(0);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  const { runCheck } = await import("./poll.js");
  while (!stopping) {
    try {
      const summary = await runCheck(cfg);
      log(cfg, `check ok eventsQueued=${summary.eventsQueued.length} skippedMapped=${summary.skippedMapped.join(",") || "-"} ignoredAgent=${summary.ignoredAgent.join(",") || "-"}${summary.ruleB.errors.length ? ` commentErrors=${summary.ruleB.errors.map((e) => e.issue).join(",")}` : ""}`);
    } catch (err) {
      log(cfg, `check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const next = new Date(Date.now() + cfg.intervalSeconds * 1000).toISOString();
    writeState({ lastRunAt: new Date().toISOString(), nextRunAt: next });
    // Sleep in slices so SIGTERM is prompt even with long intervals.
    const deadline = Date.now() + cfg.intervalSeconds * 1000;
    while (!stopping && Date.now() < deadline) await sleep(Math.min(1000, deadline - Date.now()));
  }
}

/** Path to built bin, derived from this module (dist/watcher.js -> dist/bin/). */
export function binPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "bin", "adpc-muse.js");
}

/** Daemonize: spawn detached foreground child, wait for its state file. */
export async function startWatcherDaemon(cfg: Config): Promise<WatcherStatus> {
  ensureInitialized(cfg);
  saveDesired(cfg, "running");
  const p = paths(cfg);
  const fd = openSync(p.logFile, "a");
  const child = spawn(
    process.execPath,
    [binPath(), "watcher", "start", "--foreground"],
    {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, ADPC_MUSE_HOME: cfg.home, ADPC_MUSE_DAEMON_CHILD: "1" },
    },
  );
  closeSync(fd);
  child.unref();
  if (!child.pid) throw new Error("failed to spawn watcher daemon");
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const status = watcherStatus(cfg);
    if (status.running && status.pid === child.pid) return status;
    if (!pidAlive(child.pid)) break;
  }
  throw new Error(`watcher daemon pid ${child.pid} did not report running; see ${p.logFile}`);
}

/** Durable checkpoint so an agent after a real reboot/replacement can
 *  compare pid/desired/stage against the pre-restart record. */
export function writeRestartCheckpoint(cfg: Config, stage: string): Record<string, unknown> {
  ensureInitialized(cfg);
  const status = watcherStatus(cfg);
  const checkpoint = {
    stage,
    recordedAt: new Date().toISOString(),
    pid: status.pid,
    running: status.running,
    desired: status.desired,
    createdAt: status.createdAt,
    lastRunAt: status.lastRunAt,
    nextRunAt: status.nextRunAt,
    intervalSeconds: status.intervalSeconds,
    version: status.version,
  };
  writeJsonAtomic(paths(cfg).restartTestPath, checkpoint);
  return checkpoint;
}
