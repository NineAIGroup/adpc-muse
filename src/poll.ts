import type { Config } from "./config.js";
import { LinearClient, type RawIssue, type Viewer } from "./linear.js";
import {
  ensureInitialized, loadMap, loadWatcher, loadWatermarks, queueEvent,
  saveWatcher, saveWatermarks, type IssueRef,
} from "./store.js";

/**
 * One poll cycle. Plain Node, read-only against Linear: it only queues
 * local events. It cannot create Muse chats and uses zero Muse quota.
 *
 * Rule A: assignee=me, status NAME exactly "Backlog" (ignore Agent-*),
 *         unmapped -> new_backlog_issue event.
 * Rule B: assignee=me, status not in EXCLUDED and not Agent-*; latest
 *         comment by someone else, unseen -> issue_comment event.
 */
export const RULE_B_EXCLUDED = ["Done", "Canceled", "Duplicate", "Triage", "InReview"];

export interface CheckSummary {
  checkedAt: string;
  viewer: Viewer;
  ruleA: { backlog: string[]; queued: string[]; skippedMapped: string[]; ignoredAgent: string[]; alreadyPending: string[] };
  ruleB: { checked: string[]; queued: string[]; excluded: string[]; errors: { issue: string; message: string }[] };
  eventsQueued: string[];
  skippedMapped: string[];
  ignoredAgent: string[];
}

function toRef(i: RawIssue): IssueRef {
  return {
    identifier: i.identifier,
    title: i.title,
    url: i.url,
    status: i.status,
    project: i.project,
    assignee: i.assignee,
    priorityName: i.priorityName,
    description: i.description ?? null,
  };
}

export async function runCheck(
  cfg: Config,
  client: LinearClient = new LinearClient(cfg),
): Promise<CheckSummary> {
  ensureInitialized(cfg);
  const checkedAt = new Date().toISOString();
  const viewer = await client.me();
  const map = loadMap(cfg);
  const summary: CheckSummary = {
    checkedAt,
    viewer,
    ruleA: { backlog: [], queued: [], skippedMapped: [], ignoredAgent: [], alreadyPending: [] },
    ruleB: { checked: [], queued: [], excluded: [], errors: [] },
    eventsQueued: [],
    skippedMapped: [],
    ignoredAgent: [],
  };

  // ---- Rule A ----
  const backlogTyped = await client.backlogIssues();
  for (const issue of backlogTyped) {
    if (issue.status.startsWith("Agent-")) {
      summary.ruleA.ignoredAgent.push(issue.identifier);
      continue;
    }
    if (issue.status !== "Backlog") continue;
    summary.ruleA.backlog.push(issue.identifier);
    if (map.chats[issue.identifier]) {
      summary.ruleA.skippedMapped.push(issue.identifier);
      continue;
    }
    let ref = toRef(issue);
    if (!ref.description) {
      try {
        const full = await client.issueGet(issue.identifier);
        if (full.description) ref = { ...ref, description: full.description };
      } catch { /* description is best-effort */ }
    }
    const { event, queued } = queueEvent(
      cfg,
      { type: "new_backlog_issue", issue: ref },
      (e) => e.type === "new_backlog_issue" && e.issue?.identifier === issue.identifier,
    );
    if (queued) {
      summary.ruleA.queued.push(issue.identifier);
      summary.eventsQueued.push(event.id);
    } else {
      summary.ruleA.alreadyPending.push(issue.identifier);
    }
  }

  // ---- Rule B ----
  const assigned = await client.assignedIssues(250);
  const watermarks = loadWatermarks(cfg);
  let watermarksDirty = false;
  for (const issue of assigned) {
    if (issue.status.startsWith("Agent-")) {
      if (!summary.ruleA.ignoredAgent.includes(issue.identifier)) {
        summary.ruleA.ignoredAgent.push(issue.identifier);
      }
      continue;
    }
    if (RULE_B_EXCLUDED.includes(issue.status)) {
      summary.ruleB.excluded.push(issue.identifier);
      continue;
    }
    summary.ruleB.checked.push(issue.identifier);
    let comments;
    try {
      comments = await client.comments(issue.identifier);
    } catch (err) {
      // One unreadable issue (e.g. transient NOT_FOUND from a partial
      // Linear response) must not kill the whole tick: record and move
      // on; its watermark stays put so the next poll retries it.
      summary.ruleB.errors.push({
        issue: issue.identifier,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (comments.length === 0) continue;
    const latest = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1)!;
    if (!latest.authorId || latest.authorId === viewer.id) continue;
    if (watermarks.issues[issue.identifier]?.lastSeenCommentId === latest.id) continue;
    const { event, queued } = queueEvent(
      cfg,
      {
        type: "issue_comment",
        issue: toRef(issue),
        comment: {
          id: latest.id,
          author: latest.author,
          authorId: latest.authorId,
          body: latest.body,
          url: latest.url,
          createdAt: latest.createdAt,
        },
      },
      (e) => e.type === "issue_comment" && e.issue?.identifier === issue.identifier && e.comment?.id === latest.id,
    );
    // Watermark moves when queued (or already pending) so we never re-queue.
    watermarks.issues[issue.identifier] = {
      lastSeenCommentId: latest.id,
      updatedAt: new Date().toISOString(),
    };
    watermarksDirty = true;
    if (queued) {
      summary.ruleB.queued.push(issue.identifier);
      summary.eventsQueued.push(event.id);
    }
  }
  if (watermarksDirty) saveWatermarks(cfg, watermarks);

  summary.skippedMapped = summary.ruleA.skippedMapped;
  summary.ignoredAgent = summary.ruleA.ignoredAgent;

  // Reflect last run in watcher state if present.
  const watcher = loadWatcher(cfg);
  if (watcher) {
    watcher.lastRunAt = checkedAt;
    if (watcher.running) {
      watcher.nextRunAt = new Date(Date.parse(checkedAt) + cfg.intervalSeconds * 1000).toISOString();
    }
    saveWatcher(cfg, watcher);
  }
  return summary;
}
