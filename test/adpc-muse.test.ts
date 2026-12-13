import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { loadConfig, type Config } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { renderSystemUnit, runInstall } from "../src/install.js";
import { LinearClient } from "../src/linear.js";
import { runCheck } from "../src/poll.js";
import { ensureInitialized, loadDesired, loadEvents, loadMap, saveDesired } from "../src/store.js";
import { watcherStatus, writeRestartCheckpoint } from "../src/watcher.js";

const here = dirname(fileURLToPath(import.meta.url));
const fakeLinear = join(here, "fixtures", "fake-linear.mjs");
chmodSync(fakeLinear, 0o755);

const VIEWER = { id: "viewer-1", name: "飛比同學", email: "fake@example.com" };
const OTHER = "other-1";

function issue(identifier: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id: `uuid-${identifier}`,
    identifier,
    title: `Title ${identifier}`,
    status,
    statusType: status === "Backlog" || status === "Agent-idle" ? "backlog" : "started",
    url: `https://linear.app/nineai/issue/${identifier}`,
    project: "proj",
    assignee: "飛比同學",
    assigneeId: VIEWER.id,
    priorityName: "High",
    description: `Desc ${identifier}`,
    ...extra,
  };
}
function comment(id: string, authorId: string, createdAt: string) {
  return { id, author: authorId === VIEWER.id ? "飛比同學" : "Reviewer", authorId, body: `body ${id}`, url: `https://example.com/${id}`, createdAt };
}

let home: string;
let dataPath: string;

function writeData(data: Record<string, unknown>) {
  writeFileSync(dataPath, JSON.stringify({ viewer: VIEWER, authOk: true, statuses: [{ name: "Backlog", type: "backlog" }], issues: [], comments: {}, ...data }));
}
function makeConfig(overrides: Record<string, unknown> = {}): Config {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    linearBin: fakeLinear,
    linearWorkdir: home,
    intervalSeconds: 300,
    team: "NIN",
    oldMapPath: null,
    binLinkPath: join(home, "bin", "adpc-muse"),
    customSkillsDir: join(home, "custom-skills"),
    systemdUserDir: join(home, "systemd-user"),
    systemdSystemDir: join(home, "systemd-system"),
    ...overrides,
  }));
  process.env.ADPC_MUSE_HOME = home;
  return loadConfig({ ADPC_MUSE_HOME: home }).config;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "adpc-muse-test-"));
  dataPath = join(home, "fake-data.json");
  process.env.FAKE_LINEAR_DATA = dataPath;
  delete process.env.FAKE_LINEAR_JSON;
  writeData({});
});
afterEach(() => {
  delete process.env.ADPC_MUSE_HOME;
  process.exitCode = undefined;
});

describe("Rule A", () => {
  it("queues only unmapped status-name Backlog; Agent-* ignored; mapped skipped", async () => {
    writeData({
      issues: [
        issue("NIN-1", "Backlog"),
        issue("NIN-2", "Backlog"),
        issue("NIN-3", "Agent-idle"),
        issue("NIN-4", "Agent-working"),
      ],
    });
    const cfg = makeConfig();
    ensureInitialized(cfg);
    // Pre-map NIN-2.
    const { saveMap } = await import("../src/store.js");
    saveMap(cfg, { version: 1, updatedAt: null, chats: { "NIN-2": { issue_id: "NIN-2", issue_title: "t", chat_id: "chat-2", chat_title: "c", issue_url: "u", mapped_at: "2026-01-01T00:00:00Z" } } });

    const summary = await runCheck(cfg);
    expect(summary.ruleA.backlog.sort()).toEqual(["NIN-1", "NIN-2"]);
    expect(summary.ruleA.queued).toEqual(["NIN-1"]);
    expect(summary.skippedMapped).toEqual(["NIN-2"]);
    expect(summary.ignoredAgent).toContain("NIN-3");
    expect(summary.ignoredAgent).toContain("NIN-4");
    const events = loadEvents(cfg).events;
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("new_backlog_issue");
    expect(events[0].issue?.identifier).toBe("NIN-1");
    expect(events[0].issue?.description).toContain("Desc NIN-1");

    // Second poll: no duplicate pending event.
    const again = await runCheck(cfg);
    expect(again.eventsQueued).toEqual([]);
    expect(again.ruleA.alreadyPending).toEqual(["NIN-1"]);
    expect(loadEvents(cfg).events).toHaveLength(1);
  });
});

describe("Rule B", () => {
  it("includes ReadyForReview/ReviewHaveFeedback, excludes Duplicate/Done/Triage/InReview/Agent-*", async () => {
    const statuses: Array<[string, string]> = [
      ["NIN-10", "ReadyForReview"],
      ["NIN-11", "ReviewHaveFeedback"],
      ["NIN-12", "Duplicate"],
      ["NIN-13", "Done"],
      ["NIN-14", "Triage"],
      ["NIN-15", "InReview"],
      ["NIN-16", "Agent-working"],
      ["NIN-17", "InProgress"],
      ["NIN-18", "AssigneeHaveFeedback"],
    ];
    const comments: Record<string, unknown[]> = {};
    for (const [id] of statuses) comments[id] = [comment(`c-${id}`, OTHER, "2026-12-13T00:00:00Z")];
    writeData({ issues: statuses.map(([id, s]) => issue(id, s)), comments });
    const cfg = makeConfig();
    const summary = await runCheck(cfg);
    expect(summary.ruleB.checked.sort()).toEqual(["NIN-10", "NIN-11", "NIN-17", "NIN-18"]);
    expect(summary.ruleB.queued.sort()).toEqual(["NIN-10", "NIN-11", "NIN-17", "NIN-18"]);
    expect(summary.ruleB.excluded.sort()).toEqual(["NIN-12", "NIN-13", "NIN-14", "NIN-15"]);
    expect(loadEvents(cfg).events.every((e) => e.type === "issue_comment")).toBe(true);
  });

  it("ignores own latest comment; watermark dedups; new comment re-queues", async () => {
    writeData({
      issues: [issue("NIN-20", "InProgress"), issue("NIN-21", "InProgress")],
      comments: {
        "NIN-20": [comment("c1", OTHER, "2026-12-13T00:00:00Z"), comment("c2", VIEWER.id, "2026-12-13T01:00:00Z")],
        "NIN-21": [comment("c3", OTHER, "2026-12-13T00:00:00Z")],
      },
    });
    const cfg = makeConfig();
    const first = await runCheck(cfg);
    expect(first.ruleB.queued).toEqual(["NIN-21"]);
    const second = await runCheck(cfg);
    expect(second.eventsQueued).toEqual([]);
    expect(loadEvents(cfg).events).toHaveLength(1);

    // Ack it, then a newer comment from someone else queues again.
    const { saveEvents } = await import("../src/store.js");
    const file = loadEvents(cfg);
    file.events[0].status = "done";
    saveEvents(cfg, file);
    writeData({
      issues: [issue("NIN-21", "InProgress")],
      comments: { "NIN-21": [comment("c3", OTHER, "2026-12-13T00:00:00Z"), comment("c4", OTHER, "2026-12-13T02:00:00Z")] },
    });
    const third = await runCheck(cfg);
    expect(third.ruleB.queued).toEqual(["NIN-21"]);
    expect(loadEvents(cfg).events.filter((e) => e.status === "pending")).toHaveLength(1);
    expect(loadEvents(cfg).events.at(-1)?.comment?.id).toBe("c4");
  });
});

describe("linear client pagination", () => {
  it("follows pageInfo cursor", async () => {
    writeData({ issues: [issue("NIN-1", "Todo"), issue("NIN-2", "Todo"), issue("NIN-3", "Todo")] });
    const cfg = makeConfig();
    const all = await new LinearClient(cfg).assignedIssues(2);
    expect(all.map((i) => i.identifier)).toEqual(["NIN-1", "NIN-2", "NIN-3"]);
  });
});

describe("map import / record / list", () => {
  it("imports legacy map when new map empty, preserving shape; never overwrites data", async () => {
    const oldMap = join(home, "old-map.json");
    writeFileSync(oldMap, JSON.stringify({
      version: 1,
      updatedAt: "2026-12-10T04:26:43.749203Z",
      chats: {
        "NIN-440": { issue_id: "NIN-440", issue_title: "飛比同學", chat_id: "00000000-0000-4000-8000-000000000440", chat_title: "NIN-440 - 飛比同學", issue_url: "https://linear.app/nineai/issue/NIN-440/x", mapped_at: "2026-12-10T04:26:43.622819Z" },
        "NIN-455": { issue_id: "NIN-455", issue_title: "Video", chat_id: "00000000-0000-4000-8000-000000000455", chat_title: "NIN-455 - Video", issue_url: "https://linear.app/nineai/issue/NIN-455/y", mapped_at: "2026-12-10T04:26:43.749171Z" },
      },
    }));
    const cfg = makeConfig({ oldMapPath: oldMap });
    const init = ensureInitialized(cfg);
    expect(init.importedMapEntries).toEqual(["NIN-440", "NIN-455"]);
    expect(loadMap(cfg).chats["NIN-455"].chat_id).toBe("00000000-0000-4000-8000-000000000455");
    // Second init does not re-import / overwrite.
    expect(ensureInitialized(cfg).importedMapEntries).toEqual([]);
  });

  it("CLI map record + list --json", async () => {
    makeConfig();
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => { out.push(String(s)); return true; }) as typeof process.stdout.write;
    try {
      await buildProgram().parseAsync(["node", "adpc-muse", "map", "record", "NIN-99", "chat-99", "--title", "Hello", "--json"]);
      await buildProgram().parseAsync(["node", "adpc-muse", "map", "list", "--json"]);
    } finally {
      process.stdout.write = orig;
    }
    const listed = JSON.parse(out[1]);
    expect(listed.chats["NIN-99"].chat_id).toBe("chat-99");
    expect(listed.chats["NIN-99"].issue_title).toBe("Hello");
  });
});

describe("events CLI", () => {
  it("events test queues ackable test event; ack unknown id fails", async () => {
    const cfg = makeConfig();
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => { out.push(String(s)); return true; }) as typeof process.stdout.write;
    try {
      await buildProgram().parseAsync(["node", "adpc-muse", "events", "test", "--json"]);
      const ev = JSON.parse(out[0]);
      expect(ev.type).toBe("test");
      expect(ev.status).toBe("pending");
      await buildProgram().parseAsync(["node", "adpc-muse", "events", "ack", ev.id, "--json"]);
      expect(JSON.parse(out[1]).status).toBe("done");
      await buildProgram().parseAsync(["node", "adpc-muse", "events", "ack", "evt_nope"]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.stdout.write = orig;
    }
    expect(loadEvents(cfg).events[0].ackedAt).toBeTruthy();
  });
});

describe("watcher status + doctor", () => {
  it("status JSON shape when stopped (pid null, running false)", () => {
    const cfg = makeConfig();
    ensureInitialized(cfg);
    const status = watcherStatus(cfg);
    expect(status.pid).toBeNull();
    expect(status.running).toBe(false);
    expect(status).toHaveProperty("createdAt");
    expect(status).toHaveProperty("lastRunAt");
    expect(status).toHaveProperty("nextRunAt");
    expect(status.intervalSeconds).toBe(300);
    expect(status.version).toBeTruthy();
    expect(status.logFile).toContain("watcher.log");
    expect(status.stateDir).toContain("state");
  });

  it("doctor passes with mock linear; fails with missing bin", async () => {
    const cfg = makeConfig();
    const okResult = await runDoctor(cfg);
    expect(okResult.ok).toBe(true);
    expect(okResult.viewer?.id).toBe(VIEWER.id);

    const badCfg = makeConfig({ linearBin: join(home, "no-such-linear") });
    const bad = await runDoctor(badCfg);
    expect(bad.ok).toBe(false);
    expect(bad.checks.find((c) => c.name === "linear-bin")?.ok).toBe(false);
    // Plain doctor queues no event.
    expect(loadEvents(badCfg).events).toHaveLength(0);
    const queued = await runDoctor(badCfg, { queueEventOnFail: true });
    expect(queued.ok).toBe(false);
    expect(loadEvents(badCfg).events.filter((e) => e.type === "doctor_failure")).toHaveLength(1);
  });
});

describe("install", () => {
  it("idempotent, keeps existing config, reports steps", async () => {
    const cfg = makeConfig();
    const before = readFileSync(join(home, "config.json"), "utf8");
    const result = await runInstall(cfg);
    expect(result.steps.map((s) => s.name)).toEqual(
      expect.arrayContaining(["state", "import-old-map", "bin-symlink", "skills", "systemd-system", "hook-template"]),
    );
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
    const again = await runInstall(cfg);
    expect(again.steps.find((s) => s.name === "state")?.status).toBe("ok");
  });
});

const distBin = join(here, "..", "dist", "bin", "adpc-muse.js");
describe.skipIf(!existsSync(distBin))("built CLI daemon cycle", () => {
  it("watcher start/status/stop with mock linear", async () => {
    writeData({ issues: [issue("NIN-1", "Backlog")] });
    makeConfig({ intervalSeconds: 60 });
    const run = (args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise) => {
        execFile(process.execPath, [distBin, ...args], {
          env: { ...process.env, ADPC_MUSE_HOME: home, FAKE_LINEAR_DATA: dataPath },
        }, (err, stdout, stderr) => {
          resolvePromise({ code: err ? Number((err as any).code ?? 1) : 0, stdout, stderr });
        });
      });
    const started = await run(["watcher", "start", "--json"]);
    expect(started.code).toBe(0);
    const status = JSON.parse((await run(["watcher", "status"])).stdout);
    expect(status.running).toBe(true);
    expect(typeof status.pid).toBe("number");
    // Initial check queues the unmapped backlog event.
    await new Promise((r) => setTimeout(r, 500));
    const events = JSON.parse((await run(["events", "list", "--pending", "--json"])).stdout);
    expect(events.events.some((e: any) => e.type === "new_backlog_issue")).toBe(true);
    const stopped = await run(["watcher", "stop", "--json"]);
    expect(stopped.code).toBe(0);
    expect(status.desired).toBe("running");
    const after = JSON.parse((await run(["watcher", "status"])).stdout);
    expect(after.running).toBe(false);
    expect(after.pid).toBeNull();
    expect(after.desired).toBe("stopped");
    // Idempotent stop.
    expect((await run(["watcher", "stop"])).code).toBe(0);
  }, 30000);
});

describe("desired state + system unit + checkpoint", () => {
  it("desired defaults stopped, save/load round-trips, status exposes it", () => {
    const cfg = makeConfig();
    ensureInitialized(cfg);
    expect(loadDesired(cfg)).toBe("stopped");
    expect(watcherStatus(cfg).desired).toBe("stopped");
    saveDesired(cfg, "running");
    expect(loadDesired(cfg)).toBe("running");
    expect(watcherStatus(cfg).desired).toBe("running");
    saveDesired(cfg, "stopped");
    expect(watcherStatus(cfg).desired).toBe("stopped");
  });

  it("renderSystemUnit uses absolute paths, no %h, default.target, foreground", () => {
    const cfg = makeConfig();
    const unit = renderSystemUnit(cfg, "/home/hatch/workspace/adpc-muse", "/home/hatch");
    expect(unit).not.toContain("%h");
    expect(unit).toContain("WorkingDirectory=/home/hatch/workspace/adpc-muse");
    expect(unit).toContain(`ExecStart=${cfg.binLinkPath} watcher start --foreground`);
    expect(unit).toContain(`Environment=ADPC_MUSE_HOME=${cfg.home}`);
    expect(unit).toContain("Environment=PATH=/home/hatch/.local/bin:");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("KillMode=control-group");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("EnvironmentFile=-/etc/environment");
    expect(unit).toContain("Environment=NODE_USE_ENV_PROXY=1");
    expect(unit.indexOf("StartLimitIntervalSec")).toBeLessThan(unit.indexOf("[Service]"));
  });

  it("install writes canonical + custom system unit, skips systemctl for custom dir", async () => {
    const cfg = makeConfig();
    const result = await runInstall(cfg);
    const step = result.steps.find((x) => x.name === "systemd-system");
    expect(step?.status).toBe("ok");
    expect(step?.detail).toContain("systemctl skipped for custom dir");
    expect(existsSync(join(home, "systemd", "adpc-muse-watcher.service"))).toBe(true);
    expect(existsSync(join(home, "systemd-system", "adpc-muse-watcher.service"))).toBe(true);
    const canonical = readFileSync(join(home, "systemd", "adpc-muse-watcher.service"), "utf8");
    expect(canonical).not.toContain("%h");
  });

  it("checkpoint writes restart-test.json with stage/desired/pid", () => {
    const cfg = makeConfig();
    ensureInitialized(cfg);
    saveDesired(cfg, "running");
    const cp = writeRestartCheckpoint(cfg, "before-restart-test");
    expect(cp.stage).toBe("before-restart-test");
    expect(cp.desired).toBe("running");
    const onDisk = JSON.parse(readFileSync(join(home, "state", "restart-test.json"), "utf8"));
    expect(onDisk.stage).toBe("before-restart-test");
    expect(onDisk).toHaveProperty("recordedAt");
    expect(onDisk).toHaveProperty("pid");
  });
});

describe("capability routing docs consistency", () => {
  const repoRoot = join(here, "..");
  const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");
  const files = [
    "docs/prompts/coordinator.md",
    "docs/prompts/worker.md",
    "skills/adpc-muse-coordinator/SKILL.md",
    "skills/adpc-muse-worker/SKILL.md",
    "AGENT.md",
  ];

  it("every routing surface names NEEDS_COORDINATOR_TOOL and browser.browse coordinator-only", () => {
    for (const rel of files) {
      const text = read(rel);
      expect(text, rel).toContain("NEEDS_COORDINATOR_TOOL");
      expect(text, rel).toContain("browser.browse");
      expect(text.toLowerCase(), rel).toContain("coordinator-only");
    }
  });

  it("coordinator prompt carries the escalation ladder and small-task rule", () => {
    const text = read("docs/prompts/coordinator.md");
    for (const needle of [
      "Escalation ladder",
      "Canonicalize the link",
      "accounts",
      "Social/public search",
      "browser.open",
      "live browser, read-only",
      "blocker comment",
      "Small-task rule",
      "share",
      "canonical",
    ]) {
      expect(text, needle).toContain(needle);
    }
  });

  it("worker prompt forbids fake blockers for gated steps", () => {
    const text = read("docs/prompts/worker.md");
    expect(text).toContain("NEEDS_COORDINATOR_TOOL format");
    expect(text).toContain("success_looks_like");
    expect(text).toContain("already_tried");
  });
});
