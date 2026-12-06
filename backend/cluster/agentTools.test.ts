import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { fetchAs, runTool, specsFor, TOOLS } from "./agentTools.ts";
import { parseAction } from "./agentProtocol.ts";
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

// What each write sends: the same body the app's own page sends for that action today.
const WRITES: Array<{ tool: string; args: Record<string, Json>; path: string; body: unknown; answer: unknown; text: string }> = [
  {
    tool: "jira.update_issue",
    args: { key: "APP-12", description: "Users go back.", storyPointEstimate: 5 },
    path: "/api/jira/issues/APP-12",
    body: { description: "Users go back.", storyPointEstimate: 5 },
    answer: { ok: true },
    text: "Updated APP-12: replaced the description, set story points to 5.",
  },
  {
    tool: "jira.create_issue",
    args: { projectKey: "APP", summary: "Add search", description: "From the roadmap." },
    path: "/api/jira/issues/create",
    body: { projectKey: "APP", summary: "Add search", description: "From the roadmap.", issueType: "Task" },
    answer: { key: "APP-13", url: "https://x.atlassian.net/browse/APP-13" },
    text: "Created APP-13: https://x.atlassian.net/browse/APP-13",
  },
  {
    tool: "github.comment",
    args: { repository: "acme/api.v2", number: 7, body: "Looks good." },
    path: "/api/github/repos/acme/api.v2/issues/7/comments",
    body: { body: "Looks good." },
    answer: { ok: true },
    text: "Commented on acme/api.v2#7.",
  },
  {
    tool: "slack.send",
    args: { id: "C0123ABC:1712345678.000100", text: "Checked it." },
    path: "/api/slack/messages/C0123ABC%3A1712345678.000100/message",
    body: { text: "Checked it." },
    answer: { ok: true, ts: "1712345699.000300" },
    text: "Sent the Slack message.",
  },
  {
    tool: "outlook.reply",
    args: { id: "AAMkAGI2=", comment: "Friday works." },
    path: "/api/outlook/messages/AAMkAGI2%3D/reply",
    body: { comment: "Friday works." },
    answer: { ok: true, markedRead: true },
    text: "Sent the reply.",
  },
  {
    tool: "teams.send",
    args: { id: "19:abc_def@unq.gbl.spaces:1712345678901", text: "Sure." },
    path: "/api/teams/messages/19%3Aabc_def%40unq.gbl.spaces%3A1712345678901/message",
    body: { text: "Sure." },
    answer: { ok: true },
    text: "Sent the Teams message.",
  },
];

for (const write of WRITES) {
  test(`${write.tool} POSTs to ${write.path} from the app's origin with the page's own body, and says what it did`, async () => {
    const result = await run(write.tool, write.args, write.tool === "jira.create_issue" ? 201 : 200, write.answer);
    assert.equal(result.seen.length, 1);
    const [seen] = result.seen;
    assert.deepEqual({ ...seen, body: JSON.parse(seen.body) }, { method: "POST", path: write.path, cookie: `sid=${SID}`, origin: APP, type: "application/json", body: write.body });
    assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: write.text });
  });
}

// How a stand-in source fails a write it was sent: it refuses it with its reason (nothing was done), or
// it gives no clear answer, so the write may or may not have been made: a 5xx, the connection closed
// with no response, no answer within the time given, or a 200 whose body is not JSON.
type Failure = "refuse" | "5xx" | "closed" | "silent" | "garbled";
const UNCLEAR: Failure[] = ["5xx", "closed", "silent", "garbled"];

// Runs a write against a source that records each body, answers the calls before the failAt-th as
// done, and fails that one as failure says. It is given 300 ms, so silence is a timeout.
async function failWrite(name: string, args: Record<string, Json>, failure: Failure, failAt = 1) {
  const seen: unknown[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    seen.push(JSON.parse(text));
    const json = { "Content-Type": "application/json" };
    if (seen.length !== failAt) return void res.writeHead(200, json).end(JSON.stringify({ ok: true }));
    if (failure === "refuse") res.writeHead(400, json).end(JSON.stringify({ error: "The app said no." }));
    else if (failure === "5xx") res.writeHead(503, json).end(JSON.stringify({ error: "The app is busy." }));
    else if (failure === "closed") res.destroy();
    else if (failure === "garbled") res.writeHead(200, { "Content-Type": "text/html" }).end("<html>Saved</html>");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const result = await runTool(name, args, { fetchSource: fetchAs(SID, () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, APP, 300) });
  server.closeAllConnections();
  return { ...result, seen };
}

test("jira.update_issue changes the fields, then the status, and says which part was made when one fails", async () => {
  const args = { key: "APP-12", transitionId: "31", storyPointEstimate: 5 };
  assert.deepEqual(await failWrite("jira.update_issue", args, "refuse", 3), { ok: true, text: "Updated APP-12: set story points to 5, made transition 31.", seen: [{ storyPointEstimate: 5 }, { transitionId: "31" }] });
  assert.deepEqual(await failWrite("jira.update_issue", args, "refuse", 2), { ok: false, text: "Updated APP-12: set story points to 5. But transition 31 was not made: The app said no.", seen: [{ storyPointEstimate: 5 }, { transitionId: "31" }] });
  assert.deepEqual(await failWrite("jira.update_issue", args, "refuse", 1), { ok: false, text: "Nothing changed on APP-12: The app said no.", seen: [{ storyPointEstimate: 5 }] });
  assert.deepEqual(await failWrite("jira.update_issue", { key: "APP-12", transitionId: "31" }, "refuse", 1), { ok: false, text: "Nothing changed on APP-12: The app said no.", seen: [{ transitionId: "31" }] });
});

test("jira.update_issue with no clear answer stops there, and says exactly which part may have been made", async () => {
  const args = { key: "APP-12", transitionId: "31", storyPointEstimate: 5 };
  // The fields were set; the move was sent and nothing clear came back.
  assert.deepEqual(await failWrite("jira.update_issue", args, "closed", 2), { ok: null, text: "Updated APP-12: set story points to 5. Whether transition 31 was made is unknown: check Jira. The Jira backend could not be reached.", seen: [{ storyPointEstimate: 5 }, { transitionId: "31" }] });
  // The fields may or may not have changed, so the move is not sent after them.
  assert.deepEqual(await failWrite("jira.update_issue", args, "5xx", 1), { ok: null, text: "Whether APP-12 was changed is unknown: check Jira. The app is busy.", seen: [{ storyPointEstimate: 5 }] });
  assert.deepEqual(await failWrite("jira.update_issue", { key: "APP-12", transitionId: "31" }, "garbled", 1), { ok: null, text: "Whether transition 31 was made on APP-12 is unknown: check Jira. Jira answered with something other than JSON.", seen: [{ transitionId: "31" }] });
});

test("every write the source refuses is failed, and every write sent without a clear answer is unknown, sent once", async () => {
  for (const write of WRITES) {
    const refused = await failWrite(write.tool, write.args, "refuse");
    assert.deepEqual([refused.ok, refused.seen.length], [false, 1], `${write.tool} refused`);
    assert.match(refused.text, /The app said no\.$/, `${write.tool} refused`);
    for (const failure of UNCLEAR) {
      const unclear = await failWrite(write.tool, write.args, failure);
      assert.deepEqual([unclear.ok, unclear.seen.length], [null, 1], `${write.tool} ${failure}`);
      assert.match(unclear.text, /^Whether .+ is unknown: check (Jira|GitHub|Slack|Outlook|Teams)\. /, `${write.tool} ${failure}`);
    }
  }
});

test("a write that never left, or never reached a source, is failed: nothing was sent", async () => {
  const source = await fakeSource(200, { ok: true });
  for (const [name, args] of [["slack.send", { id: "not-an-id", text: "hi" }], ["outlook.reply", { id: "AAMk?x=1", comment: "hi" }], ["teams.send", { id: "19:abc@thread.v2", text: "hi" }], ["github.comment", { repository: "acme", number: 7, body: "x" }], ["jira.update_issue", { key: "app-12", description: "x" }], ["jira.create_issue", { projectKey: "1APP", summary: "s", description: "d" }]] as const) {
    assert.equal((await runTool(name, args, source.ctx)).ok, false, name);
  }
  assert.deepEqual(source.seen, []);
  // The connection was refused, so the request never went out: a port that was just closed.
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
  assert.deepEqual(await runTool("slack.send", { id: "C0123ABC:1712345678.000100", text: "hi" }, { fetchSource: fetchAs(SID, () => url, APP) }), { ok: false, text: "The Slack backend could not be reached." });
});

test("a read with no clear answer is just a failed read", async () => {
  for (const [status, body] of [[503, { error: "Busy." }], [200, "<html>"]] as const) assert.equal((await run("slack.messages", {}, status, body)).ok, false);
});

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

test("every tool is declared once, and the writes are exactly the ones a person approves", () => {
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, TOOLS.length);
  assert.deepEqual(TOOLS.filter((tool) => tool.write).map((tool) => tool.name), WRITES.map((write) => write.tool));
  assert.deepEqual(TOOLS.filter((tool) => !tool.write).map((tool) => tool.name), READS.map((read) => read.tool));
  for (const tool of TOOLS) assert.ok(tool.required.every((name) => Object.hasOwn(tool.params, name)), tool.name);
});

test("specsFor gives the named tools' specs and nothing that runs them", () => {
  const specs = specsFor(["slack.thread", "slack.send", "no.such"]);
  assert.deepEqual(specs.map((spec) => spec.name), ["slack.thread", "slack.send"]);
  assert.ok(specs.every((spec) => !("run" in spec)));
  assert.deepEqual(specs[0].params.id.type, "string");
});

test("a source's refusal comes back in its own words, and a source that is down says so", async () => {
  assert.deepEqual((await run("slack.messages", {}, 401, { error: "Slack is not connected. Connect Slack." })).text, "Slack is not connected. Connect Slack.");
  const failed = await run("jira.update_issue", { key: "APP-12", description: "New" }, 400, { error: "Jira refused the description." });
  assert.deepEqual({ ok: failed.ok, text: failed.text }, { ok: false, text: "Nothing changed on APP-12: Jira refused the description." });
  const html = await run("github.my_issues", {}, 500, "<html>Bad gateway</html>");
  assert.deepEqual({ ok: html.ok, text: html.text }, { ok: false, text: "GitHub answered with HTTP 500." });
  const nowhere = await runTool("outlook.messages", {}, { fetchSource: fetchAs(SID, () => "http://127.0.0.1:1", APP) });
  assert.deepEqual(nowhere, { ok: false, text: "The Outlook backend could not be reached." });
});

test("an empty list says so", async () => {
  assert.equal((await run("teams.messages", {}, 200, { messages: [] })).text, "No Teams messages.");
});

test("arguments outside a tool's declaration, or ids not shaped like the source's, never reach the source", async () => {
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["slack.thread", {}, /needs id/],
    ["slack.thread", { id: "C0123ABC:1712345678.000100", channel: "C999" }, /no argument channel/],
    ["github.comment", { repository: "acme/api", number: "7", body: "x" }, /number must be a number/],
    ["slack.thread", { id: "../../connection/disconnect" }, /Slack message id/],
    ["outlook.thread", { id: "AAMk?x=1" }, /email id/],
    ["teams.send", { id: "19:abc@thread.v2", text: "hi" }, /Teams message id/],
    ["notion.page", { id: "../pages" }, /Notion page id/],
    ["jira.transitions", { key: "APP-12/../../create" }, /Jira issue key/],
    ["jira.update_issue", { key: "APP-12" }, /at least one change/],
    ["jira.update_issue", { key: "APP-12", transitionId: "31&x" }, /transitionId/],
    ["github.comment", { repository: "acme/..", number: 7, body: "x" }, /owner\/name/],
    ["github.comment", { repository: "acme/api/issues", number: 7, body: "x" }, /owner\/name/],
    ["github.comment", { repository: "acme/api", number: 7.5, body: "x" }, /number must be/],
    ["no.such", {}, /no tool called no\.such/],
  ];
  const source = await fakeSource(200, { messages: [] });
  for (const [name, args, error] of cases) {
    const result = await runTool(name, args, source.ctx);
    assert.equal(result.ok, false, name);
    assert.match(result.text, error);
  }
  assert.deepEqual(source.seen, []);
});

test("a write whose values Jira or the source would refuse, as the Assistant's prepare route judges them, is never sent", async () => {
  const long = (n: number) => "x".repeat(n);
  const ticket = { projectKey: "APP", summary: "Ship it", description: "Details" };
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["jira.update_issue", { key: "APP-12", storyPointEstimate: 4 }, /storyPointEstimate must be one of: 1, 2, 3, 5, 8, 13, 21/],
    ["jira.update_issue", { key: "APP-12", storyPointEstimate: 0 }, /storyPointEstimate must be one of/],
    ["jira.update_issue", { key: "APP-12", description: long(65_537) }, /description must be at most 65,536 characters/],
    ["jira.create_issue", { ...ticket, projectKey: "1APP" }, /projectKey must be a Jira project key/],
    ["jira.create_issue", { ...ticket, projectKey: "A" }, /projectKey must be a Jira project key/],
    ["jira.create_issue", { ...ticket, summary: "   " }, /summary must be 1 to 255 characters/],
    ["jira.create_issue", { ...ticket, summary: long(256) }, /summary must be 1 to 255 characters/],
    ["jira.create_issue", { ...ticket, description: long(20_001) }, /description must be at most 20,000 characters/],
    ["jira.create_issue", { ...ticket, issueType: long(51) }, /issueType must be at most 50 characters/],
    ["github.comment", { repository: "acme/api", number: 7, body: long(65_537) }, /body must be at most 65,536 characters/],
    ["slack.send", { id: "C0123ABC:1712345678.000100", text: long(65_537) }, /text must be at most/],
    ["teams.send", { id: "19:abc@thread.v2:1712345678901", text: long(65_537) }, /text must be at most/],
    ["outlook.reply", { id: "AAMkAD", comment: long(65_537) }, /comment must be at most/],
  ];
  const source = await fakeSource(200, { key: "APP-13", url: "https://x.atlassian.net/browse/APP-13" });
  for (const [name, args, error] of cases) {
    const result = await runTool(name, args, source.ctx);
    assert.equal(result.ok, false, `${name} ${JSON.stringify(args).slice(0, 80)}`);
    assert.match(result.text, error);
  }
  assert.deepEqual(source.seen, []);
  // At the limits, each is sent.
  for (const [name, args] of [["jira.update_issue", { key: "APP-12", storyPointEstimate: 21 }], ["jira.create_issue", { ...ticket, summary: long(255), description: long(20_000), issueType: long(50) }]] as const) {
    assert.equal((await runTool(name, args, source.ctx)).ok, true, name);
  }
  assert.equal(source.seen.length, 2);
});

test("a board refuses story points off Jira's scale before proposing them, from the tool's own declaration", () => {
  const options = { manifest: specsFor(["jira.update_issue"]), child: false, toolsAllowed: ["jira.update_issue"], stepsLeft: 7, turnsSpare: 40 };
  const propose = (storyPointEstimate: number) => parseAction(JSON.stringify({ thought: "t", action: { type: "propose", tool: "jira.update_issue", args: { key: "APP-12", storyPointEstimate }, why: "Asked to." } }), options);
  const refused = propose(4);
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.error, /"storyPointEstimate" must be one of: 1, 2, 3, 5, 8, 13, 21/);
  assert.equal(propose(8).ok, true);
});
