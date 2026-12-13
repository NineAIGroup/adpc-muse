import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const VERSION = "0.1.0";

export interface Config {
  home: string;
  linearBin: string;
  linearWorkdir: string;
  intervalSeconds: number;
  team: string;
  /** Path to legacy backlog_chat_map.json to import once; null disables. */
  oldMapPath: string | null;
  binLinkPath: string;
  customSkillsDir: string;
  systemdUserDir: string;
  /** Guest SYSTEM unit dir. /etc is ephemeral; canonical copy lives under home. */
  systemdSystemDir: string;
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(expandHome(env.ADPC_MUSE_HOME || "~/.adpc-muse"));
}

export function defaultConfig(home: string): Config {
  return {
    home,
    linearBin: expandHome("~/.local/bin/linear"),
    linearWorkdir: expandHome("~/workspace/linear-work"),
    intervalSeconds: 300,
    team: "NIN",
    oldMapPath: expandHome("~/workspace/linear-work/backlog_chat_map.json"),
    binLinkPath: expandHome("~/.local/bin/adpc-muse"),
    customSkillsDir: expandHome("~/workspace/custom-skills"),
    systemdUserDir: expandHome("~/.config/systemd/user"),
    systemdSystemDir: "/etc/systemd/system",
  };
}

/** Serializable form written to config.json (home is implicit). */
export function configFileContents(cfg: Config): Record<string, unknown> {
  return {
    linearBin: cfg.linearBin,
    linearWorkdir: cfg.linearWorkdir,
    intervalSeconds: cfg.intervalSeconds,
    team: cfg.team,
    oldMapPath: cfg.oldMapPath,
    binLinkPath: cfg.binLinkPath,
    customSkillsDir: cfg.customSkillsDir,
    systemdUserDir: cfg.systemdUserDir,
    systemdSystemDir: cfg.systemdSystemDir,
  };
}

export interface LoadedConfig {
  config: Config;
  configPath: string;
  configExists: boolean;
  configError: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const home = stateHome(env);
  const configPath = join(home, "config.json");
  const cfg = defaultConfig(home);
  let configError: string | null = null;
  const configExists = existsSync(configPath);
  if (configExists) {
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      if (typeof raw.linearBin === "string") cfg.linearBin = expandHome(raw.linearBin);
      if (typeof raw.linearWorkdir === "string") cfg.linearWorkdir = expandHome(raw.linearWorkdir);
      if (typeof raw.intervalSeconds === "number" && raw.intervalSeconds > 0) {
        cfg.intervalSeconds = Math.floor(raw.intervalSeconds);
      }
      if (typeof raw.team === "string" && raw.team) cfg.team = raw.team;
      if (raw.oldMapPath === null || raw.oldMapPath === false) cfg.oldMapPath = null;
      else if (typeof raw.oldMapPath === "string") cfg.oldMapPath = expandHome(raw.oldMapPath);
      if (typeof raw.binLinkPath === "string") cfg.binLinkPath = expandHome(raw.binLinkPath);
      if (typeof raw.customSkillsDir === "string") cfg.customSkillsDir = expandHome(raw.customSkillsDir);
      if (typeof raw.systemdUserDir === "string") cfg.systemdUserDir = expandHome(raw.systemdUserDir);
      if (typeof raw.systemdSystemDir === "string") cfg.systemdSystemDir = expandHome(raw.systemdSystemDir);
    } catch (err) {
      configError = err instanceof Error ? err.message : String(err);
    }
  }
  // Env overrides (useful for tests / systemd units).
  if (env.ADPC_MUSE_LINEAR_BIN) cfg.linearBin = expandHome(env.ADPC_MUSE_LINEAR_BIN);
  if (env.ADPC_MUSE_LINEAR_WORKDIR) cfg.linearWorkdir = expandHome(env.ADPC_MUSE_LINEAR_WORKDIR);
  if (env.ADPC_MUSE_INTERVAL_SECONDS) {
    const n = Number(env.ADPC_MUSE_INTERVAL_SECONDS);
    if (Number.isFinite(n) && n > 0) cfg.intervalSeconds = Math.floor(n);
  }
  if (env.ADPC_MUSE_SYSTEMD_SYSTEM_DIR) cfg.systemdSystemDir = expandHome(env.ADPC_MUSE_SYSTEMD_SYSTEM_DIR);
  if (env.ADPC_MUSE_OLD_MAP_PATH !== undefined) {
    cfg.oldMapPath = env.ADPC_MUSE_OLD_MAP_PATH ? expandHome(env.ADPC_MUSE_OLD_MAP_PATH) : null;
  }
  return { config: cfg, configPath, configExists, configError };
}

export function paths(cfg: Config) {
  const stateDir = join(cfg.home, "state");
  const logDir = join(cfg.home, "logs");
  return {
    home: cfg.home,
    configPath: join(cfg.home, "config.json"),
    stateDir,
    logDir,
    logFile: join(logDir, "watcher.log"),
    watcherPath: join(stateDir, "watcher.json"),
    eventsPath: join(stateDir, "events.json"),
    watermarksPath: join(stateDir, "watermarks.json"),
    mapPath: join(stateDir, "backlog_chat_map.json"),
    lockPath: join(stateDir, "watcher.lock"),
    desiredPath: join(stateDir, "desired.json"),
    restartTestPath: join(stateDir, "restart-test.json"),
    hookRestartAttemptPath: join(stateDir, "hook-restart-attempt.json"),
    systemdCanonicalDir: join(cfg.home, "systemd"),
    systemdCanonicalPath: join(cfg.home, "systemd", "adpc-muse-watcher.service"),
    systemdSystemPath: join(cfg.systemdSystemDir, "adpc-muse-watcher.service"),
  };
}
