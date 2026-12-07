import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_OBSERVATION } from "../agent.ts";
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

test("jira.search sends the JQL as it is and shows one line per issue, key first and link last", async () => {
  const jql = 'assignee = "acc-sam" AND text ~ "login" ORDER BY updated DESC';
  const result = await run("jira.search", { jql }, 200, { issues: [ISSUE, BARE], more: false });
  const [path, query] = result.asked[0].path.split("?");
  assert.deepEqual({ calls: result.asked.length, path, jql: new URLSearchParams(query).get("jql") }, { calls: 1, path: "/api/jira/search", jql });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: `2 Jira issues found:\n${LINE}\n${BARE_LINE}` });
});

test("jira.search says when nothing matches, and when Jira has more than the 100 shown", async () => {
  assert.equal((await run("jira.search", { jql: "project = APP" }, 200, { issues: [], more: false })).text, "No Jira issues found.");
  const more = await run("jira.search", { jql: "project = APP" }, 200, { issues: [BARE], more: true });
  assert.equal(more.text, `1 Jira issues (only the first 100 matches: there are more, so narrow the query to see the rest):\n${BARE_LINE}`);
});

test("jira.search gives Jira's own words for a query it cannot run, so it can be fixed", async () => {
  const said = "Error in the JQL Query: Expecting operator but got 'lgin'. (line 1, character 6)";
  assert.deepEqual(await run("jira.search", { jql: "text lgin" }, 400, { error: said }).then(({ ok, text }) => ({ ok, text })), { ok: false, text: said });
});

test("jira.search gives a long result a part at a time", async () => {
  const issues = Array.from({ length: 100 }, (_, index) => ({ ...BARE, key: `APP-${index + 1}`, summary: `Issue ${index + 1} ${"x".repeat(140)}` }));
  const first = await run("jira.search", { jql: "project = APP" }, 200, { issues, more: true });
  assert.ok(first.text.length <= MAX_OBSERVATION);
  const next = first.text.match(/Call again with "skip": (\d+) to read on\.$/);
  assert.ok(next, first.text.slice(-200));
  const second = await run("jira.search", { jql: "project = APP", skip: Number(next[1]) }, 200, { issues, more: true });
  assert.ok(second.text.split("\n")[1].startsWith(`APP-${Number(next[1]) + 1} `));
});

test("jira.search is not sent an empty or overlong query", async () => {
  for (const jql of [" ", "x".repeat(5001)]) {
    const result = await run("jira.search", { jql }, 200, { issues: [], more: false });
    assert.deepEqual({ ok: result.ok, text: result.text, asked: result.asked }, { ok: false, text: "jql must be a JQL query of 1 to 5,000 characters.", asked: [] });
  }
  assert.equal((await run("jira.search", {}, 200, {})).text, "jira.search needs jql.");
});
