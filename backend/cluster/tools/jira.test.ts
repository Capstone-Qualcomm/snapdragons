import assert from "node:assert/strict";
import { test } from "node:test";
import type { Json } from "./shared.ts";
import { run as runOn, SID } from "./testing.ts";

// Each Jira tool runs against a stand-in Jira backend. asked is what it was sent: each request's
// path, and the body of a POST.
async function run(name: string, args: Record<string, Json>, status: number, answer: unknown) {
  const { seen, ...result } = await runOn(name, args, status, answer);
  for (const request of seen) assert.equal(request.cookie, `sid=${SID}`);
  const asked = seen.map(({ method, path, body }) => (method === "POST" ? { path, body: JSON.parse(body) as Record<string, Json> } : { path }));
  return { ...result, asked };
}

const ISSUE = {
  key: "APP-12", summary: "Fix login redirect", status: "In Progress", issueType: "Bug", updated: "2026-11-29T10:12:00.000+0000", created: "2026-11-20T09:00:00.000+0000",
  url: "https://x.atlassian.net/browse/APP-12", sprints: ["Sprint 14"], labels: ["auth"], storyPointEstimate: 3, reporter: "Dana Lee",
  assignee: { accountId: "acc-sam", displayName: "Sam Ortiz" }, priority: "High", dueDate: "2026-12-20", parent: "APP-1",
};
const LINE = "APP-12 [In Progress, Bug, 3 points, High priority] Fix login redirect | assigned to Sam Ortiz (accountId acc-sam) | reported by Dana Lee | sprint Sprint 14 | labels auth | parent APP-1 | due 2026-12-20 | updated 2026-11-29 10:12 UTC | https://x.atlassian.net/browse/APP-12";
const BARE = { ...ISSUE, key: "APP-9", summary: "Write the runbook", status: "To Do", issueType: "Task", url: "https://x.atlassian.net/browse/APP-9", sprints: [], labels: [], storyPointEstimate: null, assignee: null, priority: null, dueDate: null, parent: null, updated: null };
const BARE_LINE = "APP-9 [To Do, Task] Write the runbook | unassigned | reported by Dana Lee | updated unknown time | https://x.atlassian.net/browse/APP-9";

test("jira.my_issues shows each issue's priority, due date, assignee and link", async () => {
  const result = await run("jira.my_issues", {}, 200, { issues: [{ ...ISSUE, description: "Users land on /home.\n\nThey should go back." }] });
  assert.deepEqual(result.asked, [{ path: "/api/jira/issues" }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: `1 open Jira issues:\n${LINE}\n  Users land on /home. They should go back.` });
});
