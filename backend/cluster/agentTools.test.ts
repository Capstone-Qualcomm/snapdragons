import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { fetchAs, runTool } from "./agentTools.ts";
import type { Json } from "./plan.ts";

// Each tool runs for real against a stand-in source backend that records what it was sent and
// answers as the real one does. Only the source backends are fake.

const SID = "ab".repeat(32);
const APP = "http://app.test";

type Seen = { method: string; path: string; cookie?: string; origin?: string; type?: string; body: string };
const servers: Array<ReturnType<typeof createServer>> = [];
after(() => servers.forEach((server) => server.close()));

// A source backend that answers every request with status and body (a string is sent as it is, not as JSON).
async function fakeSource(status: number, body: unknown) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    seen.push({ method: req.method!, path: req.url!, cookie: req.headers.cookie, origin: req.headers.origin, type: req.headers["content-type"], body: text });
    res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/html" : "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, ctx: { fetchSource: fetchAs(SID, () => url, APP) } };
}

async function run(name: string, args: Record<string, Json>, status: number, body: unknown) {
  const source = await fakeSource(status, body);
  return { ...(await runTool(name, args, source.ctx)), seen: source.seen };
}

// What each read tool asks for and what the model is shown of a realistic answer.
const READS: Array<{ tool: string; args: Record<string, Json>; path: string; answer: unknown; text: string }> = [
  {
    tool: "jira.my_issues",
    args: {},
    path: "/api/jira/issues",
    answer: { issues: [
      { key: "APP-12", summary: "Fix login redirect", status: "In Progress", issueType: "Bug", updated: "2026-11-29T10:12:00.000+0000", url: "https://x.atlassian.net/browse/APP-12", description: "Users land on /home after sign in.\n\nThey should go back.", sprints: ["Sprint 14"], labels: ["auth"], storyPointEstimate: 3, reporter: "Dana Lee" },
      { key: "APP-9", summary: "Write the runbook", status: "To Do", issueType: "Task", updated: null, url: "https://x.atlassian.net/browse/APP-9", description: "", sprints: [], labels: [], storyPointEstimate: null, reporter: "Sam Ortiz" },
    ] },
    text: "2 open Jira issues:\nAPP-12 [In Progress, Bug, 3 points] Fix login redirect | sprint Sprint 14 | labels auth | updated 2026-11-29 10:12 UTC, reported by Dana Lee\n  Users land on /home after sign in. They should go back.\nAPP-9 [To Do, Task] Write the runbook | updated unknown time, reported by Sam Ortiz",
  },
  {
    tool: "jira.projects",
    args: {},
    path: "/api/jira/projects",
    answer: { projects: [{ id: "10000", key: "APP", name: "App" }, { id: "10001", key: "OPS", name: "Operations" }] },
    text: "2 Jira projects:\nAPP: App\nOPS: Operations",
  },
  {
    tool: "jira.transitions",
    args: { key: "APP-12" },
    path: "/api/jira/issues/APP-12/transitions",
    answer: { transitions: [{ id: "31", name: "Done", status: "Done" }, { id: "21", name: "Start review", status: "In Review" }] },
    text: "2 status changes for APP-12:\ntransitionId 31: \"Done\" moves it to Done\ntransitionId 21: \"Start review\" moves it to In Review",
  },
  {
    tool: "github.my_issues",
    args: {},
    path: "/api/github/issues",
    answer: { issues: [{ id: "github:acme/api#7", kind: "pull_request", repository: "acme/api", number: 7, title: "Retry webhooks", state: "open", updatedAt: "2026-11-28T08:00:00Z", url: "https://github.com/acme/api/pull/7" }] },
    text: "1 open GitHub issues and pull requests:\nacme/api#7 [pull request] Retry webhooks | updated 2026-11-28 08:00 UTC | https://github.com/acme/api/pull/7",
  },
  {
    tool: "slack.messages",
    args: {},
    path: "/api/slack/messages",
    answer: { messages: [{ id: "C0123ABC:1712345678.000100", kind: "mention", from: "Priya", where: "#launch", text: "@you can you   check the deck?", sentAt: "2026-11-29T09:30:00.000Z", url: "https://slack.com/x" }] },
    text: "1 Slack messages:\nC0123ABC:1712345678.000100 | mention from Priya in #launch | 2026-11-29 09:30 UTC | @you can you check the deck?",
  },
  {
    tool: "slack.thread",
    args: { id: "C0123ABC:1712345678.000100" },
    path: "/api/slack/messages/C0123ABC%3A1712345678.000100/context",
    answer: { messages: [{ id: "1712345678.000100", from: "Priya", sentAt: "2026-11-29T09:30:00.000Z", text: "Deck is in the drive" }, { id: "1712345690.000200", from: "You", sentAt: "2026-11-29T09:31:00.000Z", text: "On it" }] },
    text: "2 unread messages in that conversation:\nPriya, 2026-11-29 09:30 UTC: Deck is in the drive\nYou, 2026-11-29 09:31 UTC: On it",
  },
  {
    tool: "outlook.messages",
    args: {},
    path: "/api/outlook/messages",
    answer: { messages: [{ id: "AAMkAGI2=", from: "Lee Chen", subject: "Budget for Q1", receivedAt: "2026-11-29T07:00:00Z", url: "https://outlook.office.com/x" }] },
    text: "1 unread emails:\nAAMkAGI2= | from Lee Chen | 2026-11-29 07:00 UTC | Budget for Q1",
  },
  {
    tool: "outlook.thread",
    args: { id: "AAMk/AGI2=" },
    path: "/api/outlook/messages/AAMk%2FAGI2%3D/thread",
    answer: { messages: [{ id: "AAMk/AGI2=", from: "Lee Chen", subject: "Budget for Q1", receivedAt: "2026-11-29T07:00:00Z", content: "Can you send\nthe numbers by Friday?" }] },
    text: "1 emails in that conversation:\nAAMk/AGI2= | from Lee Chen, 2026-11-29 07:00 UTC, \"Budget for Q1\":\n  Can you send the numbers by Friday?",
  },
  {
    tool: "teams.messages",
    args: {},
    path: "/api/teams/messages",
    answer: { messages: [{ id: "19:abc_def@unq.gbl.spaces:1712345678901", kind: "dm", from: "Ana", where: "Direct chat", text: "Lunch?", sentAt: "2026-11-29T11:00:00Z", url: "https://teams.microsoft.com/x" }] },
    text: "1 Teams messages:\n19:abc_def@unq.gbl.spaces:1712345678901 | direct message from Ana in Direct chat | 2026-11-29 11:00 UTC | Lunch?",
  },
  {
    tool: "notion.pages",
    args: {},
    path: "/api/notion/pages",
    answer: { pages: [{ id: "1f2e3d4c-5b6a-4789-8abc-def012345678", title: "Roadmap", updatedAt: "2026-11-20T12:00:00.000Z", url: "https://notion.so/x" }] },
    text: "1 Notion pages:\n1f2e3d4c-5b6a-4789-8abc-def012345678 | Roadmap | edited 2026-11-20 12:00 UTC",
  },
  {
    tool: "notion.page",
    args: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678" },
    path: "/api/notion/pages/1f2e3d4c-5b6a-4789-8abc-def012345678/content",
    answer: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678", title: "Roadmap", updatedAt: "2026-11-20T12:00:00.000Z", url: "https://notion.so/x", content: "Q1: ship search\nQ2: offline mode" },
    text: "Roadmap (edited 2026-11-20 12:00 UTC)\nQ1: ship search\nQ2: offline mode",
  },
];

for (const read of READS) {
  test(`${read.tool} GETs ${read.path} as the browser and shows the model a compact answer`, async () => {
    const result = await run(read.tool, read.args, 200, read.answer);
    assert.deepEqual(result.seen, [{ method: "GET", path: read.path, cookie: `sid=${SID}`, origin: undefined, type: undefined, body: "" }]);
    assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: read.text });
  });
}

test("a source slower than the time it is given is not waited on", async () => {
  const silent = createServer(() => {});
  servers.push(silent);
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const started = Date.now();
  const result = await runTool("slack.messages", {}, { fetchSource: fetchAs(SID, () => `http://127.0.0.1:${(silent.address() as AddressInfo).port}`, APP, 200) });
  assert.deepEqual(result, { ok: false, text: "The Slack backend could not be reached." });
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  silent.closeAllConnections();
});

test("an empty list says so", async () => {
  assert.equal((await run("teams.messages", {}, 200, { messages: [] })).text, "No Teams messages.");
});
