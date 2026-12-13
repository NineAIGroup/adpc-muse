import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configFileContents, paths, type Config } from "./config.js";

export interface IssueRef {
  identifier: string;
  title: string;
  url: string | null;
  status: string;
  project: string | null;
  assignee: string | null;
  priorityName: string | null;
  description?: string | null;
}

export interface QueuedEvent {
  id: string;
  type: "new_backlog_issue" | "issue_comment" | "doctor_failure" | "test";
  status: "pending" | "done";
  createdAt: string;
  ackedAt?: string | null;
  issue?: IssueRef;
  comment?: {
    id: string;
    author: string | null;
    authorId: string | null;
    body: string;
    url: string | null;
    createdAt: string;
  };
  detail?: unknown;
  message?: string;
}

export interface EventsFile { version: number; events: QueuedEvent[] }
export interface WatermarksFile {
  version: number;
  updatedAt: string | null;
  issues: Record<string, { lastSeenCommentId: string; updatedAt: string }>;
}
export interface MapEntry {
  issue_id: string;
  issue_title: string;
  chat_id: string;
  chat_title: string;
  issue_url: string;
  mapped_at: string;
}
export interface MapFile { version: number; updatedAt: string | null; chats: Record<string, MapEntry> }
export type DesiredState = "running" | "stopped";
export interface DesiredFile { version: number; desired: DesiredState; updatedAt: string }
export interface WatcherFile {
  pid: number | null;
  createdAt: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  running: boolean;
  intervalSeconds: number;
  version: string;
  logFile: string;
  stateDir: string;
}

/** Atomic write: tmp file in same dir + rename. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function ensureDirs(cfg: Config): void {
  const p = paths(cfg);
  mkdirSync(p.stateDir, { recursive: true });
  mkdirSync(p.logDir, { recursive: true });
}

/**
 * Create config/state files if missing and import the legacy map when the
 * new map is empty/missing. Never overwrites existing data.
 * Returns what it did (for install/doctor reporting).
 */
export function ensureInitialized(cfg: Config): { importedMapEntries: string[]; created: string[] } {
  const p = paths(cfg);
  const created: string[] = [];
  ensureDirs(cfg);
  if (!existsSync(p.configPath)) {
    writeJsonAtomic(p.configPath, configFileContents(cfg));
    created.push("config.json");
  }
  if (!existsSync(p.eventsPath)) {
    writeJsonAtomic(p.eventsPath, { version: 1, events: [] } satisfies EventsFile);
    created.push("state/events.json");
  }
  if (!existsSync(p.watermarksPath)) {
    writeJsonAtomic(p.watermarksPath, { version: 1, updatedAt: null, issues: {} } satisfies WatermarksFile);
    created.push("state/watermarks.json");
  }
  let map = readJson<MapFile>(p.mapPath);
  if (!map || !map.chats) {
    map = { version: 1, updatedAt: null, chats: {} };
    writeJsonAtomic(p.mapPath, map);
    created.push("state/backlog_chat_map.json");
  }
  if (!existsSync(p.desiredPath)) {
    // Preserve intent across the upgrade that introduced desired state:
    // a watcher that was running stays desired=running; otherwise stopped.
    let desired: DesiredState = "stopped";
    try {
      const w = readJson<WatcherFile>(p.watcherPath);
      if (w?.running && w.pid) { process.kill(w.pid, 0); desired = "running"; }
    } catch { /* stopped */ }
    writeJsonAtomic(p.desiredPath, { version: 1, desired, updatedAt: new Date().toISOString() } satisfies DesiredFile);
    created.push("state/desired.json");
  }
  const importedMapEntries: string[] = [];
  if (Object.keys(map.chats).length === 0 && cfg.oldMapPath && existsSync(cfg.oldMapPath)) {
    try {
      const old = readJson<MapFile>(cfg.oldMapPath);
      if (old?.chats && Object.keys(old.chats).length > 0) {
        const merged: MapFile = {
          version: old.version ?? 1,
          updatedAt: new Date().toISOString(),
          chats: { ...old.chats },
        };
        writeJsonAtomic(p.mapPath, merged);
        importedMapEntries.push(...Object.keys(old.chats).sort());
      }
    } catch {
      // A broken legacy map must not break init; doctor reports JSON validity.
    }
  }
  return { importedMapEntries, created };
}

export function loadEvents(cfg: Config): EventsFile {
  const f = readJson<EventsFile>(paths(cfg).eventsPath);
  if (!f || !Array.isArray(f.events)) return { version: 1, events: [] };
  return f;
}
export function saveEvents(cfg: Config, f: EventsFile): void {
  writeJsonAtomic(paths(cfg).eventsPath, f);
}
export function loadWatermarks(cfg: Config): WatermarksFile {
  const f = readJson<WatermarksFile>(paths(cfg).watermarksPath);
  if (!f || typeof f.issues !== "object" || f.issues === null) {
    return { version: 1, updatedAt: null, issues: {} };
  }
  return f;
}
export function saveWatermarks(cfg: Config, f: WatermarksFile): void {
  f.updatedAt = new Date().toISOString();
  writeJsonAtomic(paths(cfg).watermarksPath, f);
}
export function loadMap(cfg: Config): MapFile {
  const f = readJson<MapFile>(paths(cfg).mapPath);
  if (!f || typeof f.chats !== "object" || f.chats === null) {
    return { version: 1, updatedAt: null, chats: {} };
  }
  return f;
}
export function saveMap(cfg: Config, f: MapFile): void {
  f.updatedAt = new Date().toISOString();
  writeJsonAtomic(paths(cfg).mapPath, f);
}
export function loadWatcher(cfg: Config): WatcherFile | null {
  return readJson<WatcherFile>(paths(cfg).watcherPath);
}
export function saveWatcher(cfg: Config, f: WatcherFile): void {
  writeJsonAtomic(paths(cfg).watcherPath, f);
}
export function loadDesired(cfg: Config): DesiredState {
  try {
    const f = readJson<DesiredFile>(paths(cfg).desiredPath);
    if (f?.desired === "running" || f?.desired === "stopped") return f.desired;
  } catch { /* fall through */ }
  return "stopped";
}
export function saveDesired(cfg: Config, desired: DesiredState): DesiredFile {
  const f: DesiredFile = { version: 1, desired, updatedAt: new Date().toISOString() };
  writeJsonAtomic(paths(cfg).desiredPath, f);
  return f;
}

export function newEventId(): string {
  return `evt_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

/** Queue an event unless an identical pending one exists (dedup key fn). */
export function queueEvent(
  cfg: Config,
  event: Omit<QueuedEvent, "id" | "status" | "createdAt">,
  dedup?: (existing: QueuedEvent) => boolean,
): { event: QueuedEvent; queued: boolean } {
  const file = loadEvents(cfg);
  if (dedup) {
    const existing = file.events.find((e) => e.status === "pending" && dedup(e));
    if (existing) return { event: existing, queued: false };
  }
  const full: QueuedEvent = {
    ...event,
    id: newEventId(),
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  file.events.push(full);
  saveEvents(cfg, file);
  return { event: full, queued: true };
}
