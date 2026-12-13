import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { paths, type Config } from "./config.js";
import { LinearClient, type Viewer } from "./linear.js";
import { ensureInitialized, loadDesired, loadWatcher, queueEvent } from "./store.js";
import { pidAlive, pidLooksLikeWatcher } from "./watcher.js";

export interface DoctorCheck { name: string; ok: boolean; level: "error" | "warn"; detail: string }
export interface DoctorResult { ok: boolean; checks: DoctorCheck[]; viewer?: Viewer }

export async function runDoctor(
  cfg: Config,
  opts: { configError?: string | null; queueEventOnFail?: boolean } = {},
): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, ok: boolean, level: "error" | "warn", detail: string) =>
    checks.push({ name, ok, level, detail });
  const p = paths(cfg);

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("node", nodeMajor >= 20, "error", `node ${process.versions.node} (need >=20)`);

  let linearOk = false;
  try {
    accessSync(cfg.linearBin, constants.X_OK);
    linearOk = true;
    add("linear-bin", true, "error", cfg.linearBin);
  } catch {
    add("linear-bin", false, "error", `not executable: ${cfg.linearBin}`);
  }

  add("config", !opts.configError, "error",
    opts.configError ? `invalid config.json: ${opts.configError}` : p.configPath);

  try {
    const init = ensureInitialized(cfg);
    accessSync(p.stateDir, constants.W_OK);
    add("state-dir", true, "error",
      `${p.stateDir}${init.importedMapEntries.length ? ` (imported map: ${init.importedMapEntries.join(", ")})` : ""}`);
  } catch (err) {
    add("state-dir", false, "error", err instanceof Error ? err.message : String(err));
  }

  for (const [name, path] of [
    ["map-json", p.mapPath],
    ["events-json", p.eventsPath],
    ["watermarks-json", p.watermarksPath],
  ] as const) {
    try {
      JSON.parse(readFileSync(path, "utf8"));
      add(name, true, "error", path);
    } catch (err) {
      add(name, false, "error", `${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let viewer: Viewer | undefined;
  if (linearOk) {
    const client = new LinearClient(cfg);
    try {
      const auth = await client.authStatus();
      add("linear-auth", /Authenticated\s*:\s*yes/i.test(auth) || auth.length > 0, "error",
        auth.split("\n")[0] || "auth status ok");
    } catch (err) {
      add("linear-auth", false, "error", err instanceof Error ? err.message : String(err));
    }
    try {
      viewer = await client.me();
      add("linear-me", true, "error", `${viewer.name} <${viewer.email ?? ""}> (${viewer.id})`);
    } catch (err) {
      add("linear-me", false, "error", err instanceof Error ? err.message : String(err));
    }
    try {
      const statuses = await client.statusList();
      add("linear-statuses", statuses.length > 0, "warn",
        `${statuses.length} statuses for team ${cfg.team}: ${statuses.map((s) => s.name).join(", ")}`);
    } catch (err) {
      add("linear-statuses", false, "warn", err instanceof Error ? err.message : String(err));
    }
  } else {
    add("linear-auth", false, "error", "skipped: linear bin missing");
    add("linear-me", false, "error", "skipped: linear bin missing");
  }

  const watcher = loadWatcher(cfg);
  if (!watcher || !watcher.pid) {
    add("watcher", loadDesired(cfg) !== "running", "warn", loadDesired(cfg) === "running" ? "watcher not running but desired=running" : "watcher cleanly stopped (no pid)");
  } else if (pidAlive(watcher.pid) && pidLooksLikeWatcher(watcher.pid)) {
    add("watcher", true, "warn", `watcher running pid ${watcher.pid}`);
  } else if (pidAlive(watcher.pid)) {
    add("watcher", false, "warn", `pid ${watcher.pid} alive but cmdline does not look like adpc-muse watcher (stale?)`);
  } else {
    add("watcher", false, "warn", `stale pid ${watcher.pid} (not alive); watcher status will report running=false`);
  }

  const desired = loadDesired(cfg);
  const watcherAlive = Boolean(watcher?.pid && pidAlive(watcher.pid) && pidLooksLikeWatcher(watcher.pid));
  add("desired-state", !(desired === "running" && !watcherAlive), "warn",
    desired === "running"
      ? (watcherAlive ? "desired=running and watcher alive" : "desired=running but watcher NOT alive (hook self-healing / systemctl start should revive it)")
      : "desired=stopped (intentional stop; hook must not revive)");
  add("systemd-system-unit", existsSync(p.systemdSystemPath), "warn",
    existsSync(p.systemdSystemPath)
      ? `${p.systemdSystemPath} (canonical ${p.systemdCanonicalPath})`
      : `missing ${p.systemdSystemPath} (/etc resets on VM replacement; run adpc-muse install to restore; canonical ${p.systemdCanonicalPath} ${existsSync(p.systemdCanonicalPath) ? "present" : "also missing"})`);

  add("bin-symlink", existsSync(cfg.binLinkPath), "warn",
    existsSync(cfg.binLinkPath) ? cfg.binLinkPath : `missing: ${cfg.binLinkPath} (run adpc-muse install)`);

  let skills: string[] = [];
  try {
    skills = readdirSync(cfg.customSkillsDir).filter((n) => n.startsWith("adpc-muse"));
  } catch { /* dir may not exist */ }
  add("skills", skills.length > 0, "warn",
    skills.length ? `${cfg.customSkillsDir}: ${skills.join(", ")}` : `no adpc-muse* skills in ${cfg.customSkillsDir} (run adpc-muse install)`);

  const ok = checks.every((c) => c.ok || c.level === "warn");
  if (!ok && opts.queueEventOnFail) {
    // Queued for the LinearStatus chat to pick up; doctor itself creates no chats.
    queueEvent(
      cfg,
      {
        type: "doctor_failure",
        message: "adpc-muse doctor failed; watcher not started",
        detail: { checks: checks.filter((c) => !c.ok) },
      },
      (e) => e.type === "doctor_failure",
    );
  }
  return { ok, checks, viewer };
}
