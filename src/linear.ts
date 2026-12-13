import { execFile } from "node:child_process";
import type { Config } from "./config.js";
import type { IssueRef } from "./store.js";

/**
 * Linear access ONLY by shelling out to the linear CLI in linearWorkdir.
 * This code never reads API keys or .linear/ credentials, and only runs
 * read commands (me / auth status / status list / issue list|get /
 * comment list). No Linear mutations, ever.
 */

export interface Viewer { id: string; name: string; email: string | null }
export interface RawIssue extends IssueRef {
  id: string | null;
  statusType: string | null;
  assigneeId: string | null;
}
export interface RawComment {
  id: string;
  author: string | null;
  authorId: string | null;
  body: string;
  url: string | null;
  createdAt: string;
}

function run(bin: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(bin, args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = err as Error & { code?: unknown };
        reject(new Error(
          `linear ${args.join(" ")} failed (${String(e.code ?? "error")}): ${(stderr || stdout || e.message).trim().slice(0, 500)}`,
        ));
      } else {
        resolvePromise({ stdout, stderr });
      }
    });
  });
}

async function runJson(bin: string, args: string[], cwd: string): Promise<any> {
  const { stdout } = await run(bin, ["--json", ...args], cwd);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`linear ${args.join(" ")} returned non-JSON output: ${stdout.slice(0, 200)}`);
  }
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}
function nameOf(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as any).name === "string") return (v as any).name;
  return null;
}

export function normalizeIssue(raw: any): RawIssue {
  return {
    id: str(raw?.id),
    identifier: str(raw?.identifier) ?? str(raw?.id) ?? "",
    title: str(raw?.title) ?? "",
    url: str(raw?.url),
    status: nameOf(raw?.status) ?? nameOf(raw?.state) ?? "",
    statusType: str(raw?.statusType) ?? str(raw?.state?.type),
    project: nameOf(raw?.project),
    assignee: nameOf(raw?.assignee),
    assigneeId: str(raw?.assigneeId) ?? str(raw?.assignee?.id),
    priorityName: str(raw?.priorityName) ?? str(raw?.priorityLabel),
    description: typeof raw?.description === "string" ? raw.description : null,
  };
}

export class LinearClient {
  constructor(private cfg: Config) {}

  async me(): Promise<Viewer> {
    const res = await runJson(this.cfg.linearBin, ["me"], this.cfg.linearWorkdir);
    const d = res?.data ?? res?.viewer ?? res;
    if (!d?.id) throw new Error("linear me: no viewer id in response");
    return { id: String(d.id), name: String(d.name ?? ""), email: str(d.email) };
  }

  async authStatus(): Promise<string> {
    const { stdout } = await run(this.cfg.linearBin, ["auth", "status"], this.cfg.linearWorkdir);
    return stdout.trim();
  }

  async statusList(): Promise<Array<{ name: string; type: string | null }>> {
    const res = await runJson(
      this.cfg.linearBin,
      ["status", "list", "--team", this.cfg.team],
      this.cfg.linearWorkdir,
    );
    const data = Array.isArray(res?.data) ? res.data : [];
    return data.map((s: any) => ({ name: String(s.name ?? ""), type: str(s.type) }));
  }

  private async issueListPage(args: string[]): Promise<{ issues: RawIssue[]; hasNextPage: boolean; endCursor: string | null }> {
    const res = await runJson(this.cfg.linearBin, ["issue", "list", ...args], this.cfg.linearWorkdir);
    const data = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    const pageInfo = res?.pageInfo ?? res?.pagination ?? {};
    return {
      issues: data.map(normalizeIssue).filter((i: RawIssue) => i.identifier),
      hasNextPage: Boolean(pageInfo.hasNextPage),
      endCursor: str(pageInfo.endCursor),
    };
  }

  /** All issues assigned to me, following pagination cursors. */
  async assignedIssues(limit = 250): Promise<RawIssue[]> {
    const all: RawIssue[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const args = ["--assignee", "me", "--limit", String(limit)];
      if (cursor) args.push("--cursor", cursor);
      const res = await this.issueListPage(args);
      all.push(...res.issues);
      if (!res.hasNextPage || !res.endCursor || res.endCursor === cursor) break;
      cursor = res.endCursor;
    }
    return all;
  }

  /**
   * Backlog-typed issues assigned to me. NOTE: --status Backlog also returns
   * Agent-idle (same status type), so callers MUST filter by status name.
   */
  async backlogIssues(): Promise<RawIssue[]> {
    const all: RawIssue[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const args = ["--assignee", "me", "--status", "Backlog", "--limit", "50"];
      if (cursor) args.push("--cursor", cursor);
      const res = await this.issueListPage(args);
      all.push(...res.issues);
      if (!res.hasNextPage || !res.endCursor || res.endCursor === cursor) break;
      cursor = res.endCursor;
    }
    return all;
  }

  async issueGet(identifier: string): Promise<RawIssue> {
    const res = await runJson(this.cfg.linearBin, ["issue", "get", identifier], this.cfg.linearWorkdir);
    return normalizeIssue(res?.data ?? res);
  }

  async comments(identifier: string): Promise<RawComment[]> {
    const res = await runJson(
      this.cfg.linearBin,
      ["comment", "list", "--issue", identifier, "--limit", "50"],
      this.cfg.linearWorkdir,
    );
    const data = Array.isArray(res?.data) ? res.data : [];
    return data.map((c: any) => ({
      id: String(c.id ?? ""),
      author: nameOf(c.author),
      authorId: str(c.authorId) ?? str(c.author?.id),
      body: typeof c.body === "string" ? c.body : "",
      url: str(c.url),
      createdAt: str(c.createdAt) ?? "",
    })).filter((c: RawComment) => c.id);
  }
}
