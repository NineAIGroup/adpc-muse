#!/usr/bin/env node
// Fake linear CLI for tests. Data from $FAKE_LINEAR_DATA (JSON file) or
// $FAKE_LINEAR_JSON (inline). Shape:
// { viewer:{id,name,email}, authOk:true, statuses:[{name,type}],
//   issues:[{identifier,title,status,statusType,url,project,assignee,
//            assigneeId,priorityName,description}],
//   comments:{ "NIN-1":[{id,author,authorId,body,url,createdAt}] } }
// Mimics real CLI quirks: `issue list --status Backlog` also returns
// Agent-idle (statusType backlog); pageInfo pagination via --cursor.
import { readFileSync } from "node:fs";

const data = process.env.FAKE_LINEAR_JSON
  ? JSON.parse(process.env.FAKE_LINEAR_JSON)
  : JSON.parse(readFileSync(process.env.FAKE_LINEAR_DATA, "utf8"));

const args = process.argv.slice(2).filter((a) => a !== "--json" && a !== "--non-interactive");
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const out = (v) => process.stdout.write(JSON.stringify(v, null, 2) + "\n");

if (args[0] === "me") {
  out({ ok: true, data: data.viewer });
} else if (args[0] === "auth" && args[1] === "status") {
  if (data.authOk === false) {
    process.stderr.write("Not authenticated\n");
    process.exit(1);
  }
  process.stdout.write("Authenticated : yes\nAccount       : Fake (fake@example.com)\n");
} else if (args[0] === "status" && args[1] === "list") {
  out({ ok: true, data: data.statuses ?? [] });
} else if (args[0] === "issue" && args[1] === "list") {
  let issues = [...(data.issues ?? [])];
  const status = opt("--status");
  if (status) {
    // Real CLI: status filter matches by type too, so Backlog pulls Agent-idle.
    issues = issues.filter(
      (i) => i.status === status || (status === "Backlog" && i.statusType === "backlog"),
    );
  }
  const limit = Number(opt("--limit") ?? 50);
  const cursor = opt("--cursor");
  let start = 0;
  if (cursor) {
    const idx = issues.findIndex((i) => i.identifier === cursor);
    start = idx >= 0 ? idx + 1 : 0;
  }
  const page = issues.slice(start, start + limit);
  const hasNextPage = start + limit < issues.length;
  out({
    ok: true,
    data: page,
    pageInfo: {
      hasNextPage,
      endCursor: page.length ? page[page.length - 1].identifier : null,
      count: page.length,
    },
  });
} else if (args[0] === "issue" && args[1] === "get") {
  const issue = (data.issues ?? []).find((i) => i.identifier === args[2]);
  if (!issue) {
    process.stderr.write(`issue not found: ${args[2]}\n`);
    process.exit(1);
  }
  out({ ok: true, data: issue });
} else if (args[0] === "comment" && args[1] === "list") {
  const issue = opt("--issue");
  out({ ok: true, data: (data.comments ?? {})[issue] ?? [] });
} else {
  process.stderr.write(`fake-linear: unsupported args: ${args.join(" ")}\n`);
  process.exit(2);
}
