import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, beforeEach, test } from "node:test";
import { createClusterServer } from "../../backend/cluster/server.ts";

// Agent jobs on real node processes behind the real gateway. Only the model and the source
// backends are stand-ins. The model's reply is a pure function of what it is sent, so the same
// transcript gets the same reply whichever board asks, and each test's request names the policy
// that answers it. Nothing outside these policies knows what a task is about.

const THEIRS = "cd".repeat(32);
const APP = "http://app.test";
const SLACK_ID = "C0123ABC:1712345678.000100";
const NOTION_PAGE = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const COMMENT = { repository: "acme/app", number: 12, body: "Shipped in v2, closing." };

// The gateway lets a browser use the agent only once it has connected a source. Each test signs in a
// browser of its own, since the gateway limits how many jobs one browser starts.
const sessions = mkdtempSync(join(tmpdir(), "agent-sessions-"));
process.env.DATA_DIR = sessions;
const signedIn = new Set([THEIRS]);
function signIn(): string {
  const sid = randomBytes(32).toString("hex");
  signedIn.add(sid);
  writeFileSync(join(sessions, "slack-sessions.json"), JSON.stringify(Object.fromEntries([...signedIn].map((entry) => [entry, { connected: true }]))));
  return sid;
}
let mine = "";
beforeEach(() => {
  mine = signIn();
});

const servers: Server[] = [];
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function read(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

// ---- The source backends: each answers as the person's own page would see it, and records what it was asked.

type Asked = { method: string; path: string; sid: string | null; body: unknown };
const asked: Asked[] = [];
const at = "2026-11-29T10:00:00Z";
const LISTS: Record<string, unknown> = {
  "/api/jira/issues": { issues: [{ key: "QT1S-46", summary: "Fix the flaky build", status: "In Progress", issueType: "Bug", updated: at, description: "", sprints: ["Sprint 9"], labels: [], storyPointEstimate: 3, reporter: "Ana" }] },
  "/api/github/issues": { issues: [{ kind: "issue", repository: "acme/app", number: 12, title: "Ship v2", updatedAt: at, url: "https://github.com/acme/app/issues/12" }] },
  "/api/slack/messages": { messages: [{ id: SLACK_ID, kind: "dm", from: "Ana", where: "#launch", text: "Is the launch still on?", sentAt: at }] },
  [`/api/slack/messages/${encodeURIComponent(SLACK_ID)}/thread`]: { threaded: true, messages: [{ id: SLACK_ID, from: "Ana", text: "Is the launch still on?", sentAt: at }, { id: "C0123ABC:1712345679.000100", from: "Ben", text: "See the launch plan in Notion.", sentAt: at }] },
  "/api/teams/messages": { messages: [{ id: "19:abc@thread.v2:1712345678901", kind: "mention", from: "Cy", where: "Standup", text: "Standup moved to 10", sentAt: at }] },
  "/api/notion/pages": { pages: [{ id: NOTION_PAGE, title: "Launch plan", updatedAt: at }] },
  [`/api/notion/pages/${NOTION_PAGE}/content`]: { id: NOTION_PAGE, title: "Launch plan", updatedAt: at, content: "Launch moves to Friday: QA found blocker ORCHID-7." },
};

const sources = createServer(async (req, res) => {
  const sid = req.headers.cookie?.match(/(?:^|;\s*)sid=([0-9a-f]{64})/)?.[1] ?? null;
  const raw = await read(req);
  const path = req.url ?? "";
  asked.push({ method: req.method ?? "", path, sid, body: raw ? JSON.parse(raw) : null });
  const answer = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!sid || !signedIn.has(sid)) return answer(401, { error: "Not signed in." });
  const connection = path.match(/^\/api\/([a-z]+)\/connection$/);
  if (connection) return answer(200, { [connection[1]]: { connected: true, enabled: true } });
  // Outlook's sign-in ran out: the source's own words go back to the model.
  if (path === "/api/outlook/messages") return answer(401, { error: "Outlook is not connected. Connect Outlook." });
  if (req.method === "POST" && path === "/api/github/repos/acme/app/issues/12/comments") return answer(201, { id: 99 });
  return Object.hasOwn(LISTS, path) && req.method === "GET" ? answer(200, LISTS[path]) : answer(404, { error: "No such route." });
});

const nonConnection = () => asked.filter((request) => !request.path.endsWith("/connection"));

// ---- The model: an OpenAI-compatible endpoint behind a service account, as the gateway calls GCP.

// What a policy is shown of one model call.
type View = { brief: string; goal: string | null; helpers: string[]; decision: string | null; turn: number; last: string };
type Policy = { delayMs?: number; reply: (view: View) => Record<string, unknown> };
type Call = { tag: string; step: string; turn: number; at: number };
const calls: Call[] = [];

const tool = (name: string, args: Record<string, unknown> = {}) => ({ type: "tool", tool: name, args });
const final = (answer: string) => ({ type: "final", answer });
const firstEntry = (text: string) => text.split("\n").find((line) => /^[A-Za-z0-9]/.test(line) && !/^\d+ /.test(line) && !line.startsWith("Reply")) ?? "";
const READS = ["jira.my_issues", "slack.messages", "github.my_issues", "teams.messages", "notion.pages"];

const POLICIES: Record<string, Policy> = {
  direct: { reply: () => final("Standup is at 9:30.") },
  chain: {
    reply: ({ turn, last }) =>
      [
        () => tool("slack.messages"),
        () => tool("slack.thread", { id: SLACK_ID }),
        () => tool("notion.page", { id: NOTION_PAGE }),
        () => final(`The launch moved to Friday because of blocker ${last.match(/blocker (\S+?)\./)?.[1] ?? "unknown"}.`),
      ][Math.min(turn - 1, 3)](),
  },
  recover: {
    reply: ({ turn, last }) => (turn === 1 ? tool("outlook.messages") : turn === 2 && last.includes("The tool failed") ? tool("slack.messages") : final(`Outlook is not connected, but Slack has: ${firstEntry(last)}`)),
  },
  repair: { reply: ({ turn }) => (turn === 1 ? { notJson: true } : final("Fixed after one bad reply.")) },
  fanout: {
    delayMs: 500,
    reply: ({ goal, helpers, turn, last }) => {
      if (helpers.length) return final(`Put together: ${helpers.join(" | ")}`);
      if (goal === null) return { type: "spawn", tasks: [{ label: "Jira", goal: "Find my open Jira issues.", tools: ["jira.my_issues"] }, { label: "Slack", goal: "Find Slack messages for me.", tools: ["slack.messages"] }, { label: "GitHub", goal: "Find my GitHub issues.", tools: ["github.my_issues"] }] };
      const name = goal.includes("Jira") ? "jira.my_issues" : goal.includes("Slack") ? "slack.messages" : "github.my_issues";
      return turn === 1 ? tool(name) : final(`${name} found ${firstEntry(last).split(" ")[0]}`);
    },
  },
  comment: {
    reply: ({ turn, decision }) => {
      if (decision !== null) return final(decision.includes("said no") ? "I did not comment on acme/app#12, since you said no." : `Done: ${decision.match(/Commented on [\w/#]+/)?.[0]}.`);
      return turn === 1 ? tool("github.my_issues") : { type: "propose", tool: "github.comment", args: COMMENT, why: "You asked me to close out the v2 issue." };
    },
  },
  // Splits, has the parts read, proposes the comment, and once it is made answers with what the Jira part
  // found: the step that put the parts together was given their answers, so the last step, which waited
  // on the write, sees them only in what was done before it.
  recall: {
    reply: ({ brief, goal, helpers, decision, turn, last }) => {
      if (decision !== null) {
        const found = brief.match(/<data from="helper">\nJira: jira\.my_issues found (\S+)\n<\/data>/)?.[1];
        return final(found ? `Commented on acme/app#12, and your open Jira issue is ${found}.` : "I no longer know what the parts found.");
      }
      if (helpers.length) return { type: "propose", tool: "github.comment", args: COMMENT, why: "You asked me to close out the v2 issue." };
      if (goal === null) return { type: "spawn", tasks: [{ label: "Jira", goal: "Find my open Jira issues.", tools: ["jira.my_issues"] }, { label: "Slack", goal: "Find Slack messages for me.", tools: ["slack.messages"] }] };
      const name = goal.includes("Jira") ? "jira.my_issues" : "slack.messages";
      return turn === 1 ? tool(name) : final(`${name} found ${firstEntry(last).split(" ")[0]}`);
    },
  },
  chain5: {
    delayMs: 1500,
    reply: ({ turn }) => (turn <= 4 ? tool(["slack.messages", "teams.messages", "jira.my_issues", "github.my_issues"][turn - 1]) : final("Five turns: Slack, Teams, Jira and GitHub all read.")),
  },
  fan8: {
    delayMs: 1000,
    reply: ({ goal, helpers, turn, last }) => {
      if (helpers.length) return final(`All parts: ${helpers.join(" | ")}`);
      if (goal === null) return { type: "spawn", tasks: ["Jira", "Teams", "GitHub"].map((label) => ({ label, goal: `Read ${label}.` })) };
      const name = goal.includes("Jira") ? "jira.my_issues" : goal.includes("Teams") ? "teams.messages" : "github.my_issues";
      return turn <= 2 ? tool(name) : final(`${name.split(".")[0]} read: ${firstEntry(last).split(" ")[0]}`);
    },
  },
  // Three parts that never answer: each reads until its own turns run out, and the continuation puts together what they found.
  reading: {
    reply: ({ goal, helpers, turn }) => {
      if (helpers.length) return final(`Put together ${helpers.length} parts: ${helpers.map((answer) => answer.split(".")[0]).join(" | ")}`);
      return goal === null ? { type: "spawn", tasks: ["Jira", "Teams", "GitHub"].map((label) => ({ label, goal: `Keep reading ${label}.` })) } : tool(READS[turn % READS.length]);
    },
  },
  // Never answers: every part keeps reading until the job's turns run out.
  limits: {
    reply: ({ goal, helpers, turn }) => (goal === null && !helpers.length && turn === 1 ? { type: "spawn", tasks: [1, 2, 3, 4, 5, 6].map((n) => ({ label: `Part ${n}`, goal: `Keep reading, part ${n}.` })) } : tool(READS[turn % READS.length])),
  },
  stop: { delayMs: 400, reply: ({ turn }) => tool(READS[turn % READS.length]) },
  // Must never be asked: its job's access to the apps is gone before its first turn.
  gone: { reply: () => final("I should not have been asked.") },
};

// The parts of a call a policy reads: its own step's brief, and the turns so far.
function viewOf(messages: Array<{ role: string; content: string }>): View {
  // On a step's first turn the brief is also the last message, and ends with what to do next.
  const brief = messages[1].content.replace(/\n\n(Reply with your next action|This is your last turn)[^\n]*$/, "");
  const section = (name: string) => brief.split(`\n## ${name}\n`)[1]?.split("\n## ")[0] ?? null;
  return {
    brief,
    goal: section("Your part")?.trim() ?? null,
    helpers: [...(section("Your helpers answered") ?? "").matchAll(/<data from="helper">\n([\s\S]*?)\n<\/data>/g)].map((match) => match[1]),
    decision: section("What happened to your proposal"),
    turn: messages.filter((message) => message.role === "assistant").length + 1,
    last: messages.at(-1)!.content,
  };
}

const model = createServer(async (req, res) => {
  const body = await read(req);
  if (req.url === "/token") return void res.end(JSON.stringify({ access_token: "token", expires_in: 3600 }));
  const view = viewOf(JSON.parse(body).messages);
  const tag = view.brief.match(/<<(\w+)>>/)![1];
  const policy = POLICIES[tag];
  // The step is told apart by its brief, which is the same on every board that runs it.
  const step = createHash("sha256").update(view.brief).digest("hex").slice(0, 8);
  calls.push({ tag, step, turn: view.turn, at: Date.now() });
  await sleep(policy.delayMs ?? 0);
  const action = policy.reply(view);
  // The thought names the step and turn, so each committed turn can be matched to the calls for it.
  const content = "notJson" in action ? "Sure! Let me look into that for you." : JSON.stringify({ thought: `${step} turn ${view.turn}`, action });
  if (!res.destroyed) res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});

async function startFakes(): Promise<void> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const url = await listen(model);
  process.env.GCP_AI_ENDPOINT = `${url}/v1/`;
  process.env.GCP_AI_KEY = Buffer.from(JSON.stringify({ client_email: "sa@test", private_key: privateKey, token_uri: `${url}/token` })).toString("base64");
  process.env.GCP_AI_MODEL = "test-model";
  delete process.env.GCP_AI_ARMOR;
  delete process.env.AI_ENDPOINT;
  await listen(sources);
}

// ---- The cluster.

type Turn = { n: number; run: number; worker: string; kind: string; tool?: string; ok?: boolean; reply: string; observation?: string };
type Step = { id: string; kind?: string; child?: boolean; label?: string; status: string; worker: string | null; lostBy: string[]; runs: Array<{ worker: string; outcome: string }>; turns?: Turn[]; answer?: string };
type Action = { id: string; sha: string; status: string; tool: string; args: Record<string, unknown>; outcome?: string };
type JobView = { job: { id: string; doneAt: number | null; agent: { result: string | null; error?: string; waitingSince: number | null } }; steps: Step[]; actions: Action[] };
type ClusterState = { orchestrator: string | null; term: number | null; nodes: Array<{ id: string; up: boolean }>; tasks: Array<{ job: string; worker: string | null }>; jobs: Array<{ id: string; name: string; doneAt: number | null; agent?: unknown; plan?: unknown; queuedAt: number }> };

const browser = (sid: string) => ({ origin: APP, cookie: `sid=${sid}` });

async function startCluster(nodePort: number, size: number) {
  // Boards have no model key of their own, so they ask the gateway's /llm, as real boards do.
  const nodeEnv: Record<string, string> = { WORK_MS: "1500", LEASE_MS: "1000", RAFT_HEARTBEAT_MS: "100", RAFT_ELECTION_MIN_MS: "500", RAFT_ELECTION_MAX_MS: "1000", GCP_AI_ENDPOINT: "", AI_ENDPOINT: "" };
  const gateway = createClusterServer({ port: 0, nodePort, dataDir: mkdtempSync(join(tmpdir(), "agent-test-")), nodeEnv, appUrl: APP, sourceUrls: Object.fromEntries(["jira", "slack", "github", "outlook", "teams", "notion"].map((name) => [name, `http://127.0.0.1:${(sources.address() as AddressInfo).port}`])) });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => gateway.servicesServer.listen(0, "127.0.0.1", resolve));
  nodeEnv.SERVICES_URL = `http://127.0.0.1:${(gateway.servicesServer.address() as AddressInfo).port}`;
  const base = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
  const close = () => {
    gateway.stopNodes();
    gateway.server.close();
    gateway.servicesServer.closeAllConnections();
    gateway.servicesServer.close();
  };

  const request = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const state = async (headers: Record<string, string> = {}) => (await (await request("GET", "/api/cluster/state", headers)).json()) as ClusterState;
  async function until<T>(check: () => Promise<T | undefined | false>, what: string, ms = 30_000): Promise<T> {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
      const value = await check().catch(() => undefined);
      if (value) return value;
    }
    throw new Error(`Timed out waiting until ${what}.`);
  }
  const run = async (prompt: string, sid = mine) => {
    const response = await request("POST", "/api/assistant/run", browser(sid), { prompt });
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as { job: { id: string } }).job.id;
  };
  const read = async (job: string, sid = mine) => (await (await request("GET", `/api/assistant/jobs/${job}`, { cookie: `sid=${sid}` })).json()) as JobView;
  const finished = (job: string, ms?: number) => until(async () => ((await read(job)).job.doneAt !== null ? read(job) : undefined), `${job} finishes`, ms);
  // A yes names the exact proposal it approves, by its hash; a no needs nothing but the action.
  const decide = (action: string, approve: boolean, sha?: string, sid = mine) => request("POST", `/api/assistant/actions/${action}/decide`, browser(sid), { approve, ...(sha && { sha }) });
  const stop = (job: string, sid = mine) => request("POST", "/api/assistant/stop", browser(sid), { job });
  const kill = (id: string) => request("POST", `/api/cluster/nodes/${id}/kill`);

  try {
    gateway.startCluster(size);
    await until(async () => {
      const current = await state();
      return current.orchestrator !== null && current.nodes.filter((node) => node.up).length >= size;
    }, "an orchestrator is elected");
  } catch (cause) {
    close();
    throw cause;
  }
  return { request, state, until, run, read, finished, decide, stop, kill, close };
}

// ---- What every test checks of a finished job.

const steps = (view: JobView) => view.steps.filter((step) => step.kind === "agent");
const callsFor = (tag: string) => calls.filter((call) => call.tag === tag);

// Each step's turns are numbered 1, 2, 3… with no gap or repeat, and no committed turn was asked of the
// model twice. The one exception is a turn a board was waiting on when it died: the board that took the
// step over asked again, and only that second answer was committed, as the first turn of its run.
function assertEachTurnAskedOnce(view: JobView, tag: string): void {
  for (const step of steps(view)) {
    const turns = step.turns ?? [];
    assert.deepEqual(turns.map((turn) => turn.n), turns.map((_, index) => index + 1), `${step.id}'s turns`);
    if (!turns.length) continue;
    const hash = turns[0].reply.match(/"thought":"(\w{8}) turn/)![1];
    for (const turn of turns) {
      const asked = callsFor(tag).filter((call) => call.step === hash && call.turn === turn.n).length;
      const resumedHere = turn.run > 1 && (turn.n === 1 || turns[turn.n - 2].run < turn.run);
      if (resumedHere) assert.ok(asked === 1 || asked === 2, `${step.id} turn ${turn.n} was asked ${asked} times`);
      else assert.equal(asked, 1, `${step.id} turn ${turn.n} was asked ${asked} times`);
    }
  }
}

// The model is not called again once a job has ended.
async function assertModelStopped(tag: string): Promise<void> {
  await sleep(1000);
  const settled = callsFor(tag).length;
  await sleep(2000);
  assert.equal(callsFor(tag).length, settled, "the model was still being called");
}

let cluster: Awaited<ReturnType<typeof startCluster>>;
before(async () => {
  await startFakes();
  cluster = await startCluster(4801, 4);
});
after(() => {
  cluster?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

test("a request the model answers at once takes one turn and no tools", async () => {
  const from = nonConnection().length;
  const view = await cluster.finished(await cluster.run("<<direct>> When is standup?"));
  assert.equal(view.job.agent.result, "Standup is at 9:30.");
  assert.deepEqual(steps(view).map((step) => step.turns!.map((turn) => turn.kind)), [["final"]]);
  assert.equal(nonConnection().length, from, "no source was read");
  assertEachTurnAskedOnce(view, "direct");
});

test("a chain of reads: list, thread, page, then an answer built from the last thing read", async () => {
  const from = nonConnection().length;
  const view = await cluster.finished(await cluster.run("<<chain>> What is going on with the launch?"));
  assert.deepEqual(steps(view)[0].turns!.map((turn) => [turn.kind, turn.tool, turn.ok]), [["tool", "slack.messages", true], ["tool", "slack.thread", true], ["tool", "notion.page", true], ["final", undefined, undefined]]);
  assert.equal(view.job.agent.result, "The launch moved to Friday because of blocker ORCHID-7.");
  // The sources were asked exactly these, as the browser that asked.
  assert.deepEqual(nonConnection().slice(from).map((request) => [request.method, request.path, request.sid]), [
    ["GET", "/api/slack/messages", mine],
    ["GET", `/api/slack/messages/${encodeURIComponent(SLACK_ID)}/thread`, mine],
    ["GET", `/api/notion/pages/${NOTION_PAGE}/content`, mine],
  ]);
  assertEachTurnAskedOnce(view, "chain");
});

test("a tool that fails is shown to the model, which tries another and answers", async () => {
  const view = await cluster.finished(await cluster.run("<<recover>> Anything I need to answer?"));
  const turns = steps(view)[0].turns!;
  assert.deepEqual(turns.map((turn) => [turn.kind, turn.tool, turn.ok]), [["tool", "outlook.messages", false], ["tool", "slack.messages", true], ["final", undefined, undefined]]);
  assert.equal(turns[0].observation, "Outlook is not connected. Connect Outlook.");
  assert.match(view.job.agent.result!, /^Outlook is not connected, but Slack has: C0123ABC:1712345678\.000100 \| direct message from Ana/);
  assertEachTurnAskedOnce(view, "recover");
});

test("a reply that is not JSON gets a repair turn, and the next reply carries on", async () => {
  const view = await cluster.finished(await cluster.run("<<repair>> Say something useful."));
  const turns = steps(view)[0].turns!;
  assert.deepEqual(turns.map((turn) => turn.kind), ["repair", "final"]);
  assert.match(turns[0].observation!, /^Your reply was not JSON/);
  assert.equal(view.job.agent.result, "Fixed after one bad reply.");
  // The repair turn's reply has no thought to match it by, so count its calls by turn.
  assert.deepEqual(callsFor("repair").map((call) => call.turn), [1, 2]);
});

test("a split runs its three parts on different boards, and the continuation answers from all three", async () => {
  const view = await cluster.finished(await cluster.run("<<fanout>> What needs me today across Jira, Slack and GitHub?"));
  const children = steps(view).filter((step) => step.child);
  assert.equal(children.length, 3);
  const boards = new Set(children.map((child) => child.runs.at(-1)!.worker));
  assert.ok(boards.size >= 2, `the parts ran on ${[...boards].join(", ")}`);
  const continuation = steps(view).find((step) => step.label === "Put it together")!;
  assert.equal(continuation.status, "done");
  assert.equal(view.job.agent.result, "Put together: jira.my_issues found QT1S-46 | slack.messages found C0123ABC:1712345678.000100 | github.my_issues found acme/app#12");
  assertEachTurnAskedOnce(view, "fanout");
});

// Runs the comment policy up to its proposal, and returns the job and its waiting action.
async function proposed(prompt: string) {
  const job = await cluster.run(prompt);
  const view = await cluster.until(async () => {
    const current = await cluster.read(job);
    return current.actions[0]?.status === "proposed" && current;
  }, "the write is proposed");
  return { job, action: view.actions[0], view };
}

const comments = () => asked.filter((request) => request.method === "POST" && request.path.endsWith("/comments"));

test("a proposed write waits for the person, runs once on approval with the arguments they saw, and the job tells them", async () => {
  const made = comments().length;
  const { job, action, view } = await proposed("<<comment>> Close out the v2 issue on GitHub with a comment.");
  assert.deepEqual([action.tool, action.args], ["github.comment", COMMENT]);
  assert.notEqual(view.job.agent.waitingSince, null);
  assert.equal(view.job.doneAt, null);

  // The cluster's own refreshes carry on while the job waits.
  const startedAt = Date.now();
  await cluster.request("POST", "/api/cluster/auto", {}, { on: true });
  try {
    await cluster.until(async () => (await cluster.state()).jobs.some((entry) => !entry.agent && !entry.plan && entry.queuedAt >= startedAt && entry.doneAt !== null), "an automatic refresh runs and finishes");
  } finally {
    await cluster.request("POST", "/api/cluster/auto", {}, { on: false });
  }
  assert.equal(comments().length, made, "nothing was written before the yes");

  // A yes for anything but what the person was shown runs nothing.
  for (const sha of [undefined, "0".repeat(64)]) assert.equal((await cluster.decide(action.id, true, sha)).status, 409);
  assert.equal(comments().length, made);
  assert.equal((await cluster.read(job)).actions[0].status, "proposed");

  const approved = await cluster.decide(action.id, true, action.sha);
  assert.equal(approved.status, 200);
  assert.equal(((await approved.json()) as { action: Action }).action.status, "done");
  assert.equal(comments().length, made + 1);
  assert.deepEqual(comments().at(-1), { method: "POST", path: "/api/github/repos/acme/app/issues/12/comments", sid: mine, body: { body: COMMENT.body } });

  const done = await cluster.finished(job);
  assert.equal(done.job.agent.result, "Done: Commented on acme/app#12.");
  assert.equal(done.actions[0].outcome, "Commented on acme/app#12.");
  // A second yes changes nothing.
  assert.equal((await cluster.decide(action.id, true, action.sha)).status, 409);
  assert.equal(comments().length, made + 1);
  assertEachTurnAskedOnce(done, "comment");
});

test("the answer after an approved write is still made from what the parts found before it", async () => {
  const made = comments().length;
  const { job, action } = await proposed("<<recall>> Check Jira and Slack, then close out the v2 issue on GitHub.");
  const approved = await cluster.decide(action.id, true, action.sha);
  assert.equal(((await approved.json()) as { action: Action }).action.status, "done");
  const done = await cluster.finished(job);
  assert.equal(done.job.agent.result, "Commented on acme/app#12, and your open Jira issue is QT1S-46.");
  assert.deepEqual(steps(done).filter((step) => !step.child).map((step) => step.label), ["Work it out", "Put it together", "Continue"]);
  assert.equal(comments().length, made + 1);
  assertEachTurnAskedOnce(done, "recall");
});

test("a write the person turns down is never made, and the job says so", async () => {
  const made = comments().length;
  const { job, action } = await proposed("<<comment>> Comment on the v2 issue, but I may change my mind.");
  const rejected = await cluster.decide(action.id, false);
  assert.equal(((await rejected.json()) as { action: Action }).action.status, "rejected");
  const done = await cluster.finished(job);
  assert.equal(done.job.agent.result, "I did not comment on acme/app#12, since you said no.");
  assert.equal(comments().length, made);
});

test("another browser cannot read, decide on or stop someone's job, and the shared view shows it nothing private", async () => {
  const prompt = "<<comment>> Comment on the v2 issue for the secret project.";
  const { job, action } = await proposed(prompt);
  try {
    assert.equal((await cluster.request("GET", `/api/assistant/jobs/${job}`, { cookie: `sid=${THEIRS}` })).status, 404);
    assert.equal((await cluster.decide(action.id, true, action.sha, THEIRS)).status, 404);
    assert.equal((await cluster.stop(job, THEIRS)).status, 404);
    assert.equal((await cluster.read(job)).actions[0].status, "proposed", "still waiting on its owner");

    for (const headers of [{ cookie: `sid=${THEIRS}` }, {}] as Array<Record<string, string>>) {
      const shared = await cluster.state(headers);
      const seen = JSON.stringify(shared);
      assert.ok(!("actions" in shared), "no proposed writes");
      // The prompt, the turns' replies and what the tools read, the proposed arguments, and the tools' handle.
      for (const secret of ["secret project", '"thought', "acme/app", COMMENT.body, '"cap"']) assert.ok(!seen.includes(secret), `the shared view shows ${secret}`);
      assert.equal(shared.jobs.find((entry) => entry.id === job)!.name, "Private");
    }
    // Its owner sees its prompt there, but not even the owner gets the turns in the shared view: only from the job's own route.
    const own = JSON.stringify(await cluster.state({ cookie: `sid=${mine}` }));
    assert.ok(own.includes("secret project"));
    for (const headers of [{ cookie: `sid=${mine}` }, { cookie: `sid=${THEIRS}` }, {}] as Array<Record<string, string>>) {
      const seen = JSON.stringify(await cluster.state(headers));
      for (const turnText of ['"thought', '"turns":[', '"observation"', "acme/app"]) assert.ok(!seen.includes(turnText), `the shared view shows ${turnText}`);
    }
    assert.ok(JSON.stringify((await cluster.read(job)).steps).includes('"thought'), "the owner reads the turns from the job's route");
  } finally {
    await cluster.stop(job);
  }
  assert.equal((await cluster.read(job)).job.agent.error, "Stopped before it finished.");
});

test("a job that never answers ends when its turns run out, as an error with what it found, and the model is not called again", async () => {
  const view = await cluster.finished(await cluster.run("<<limits>> Keep looking until you find it."), 60_000);
  // Each of the six parts and the continuation has its own share of the 40 turns, so every step runs
  // to its last turn and ends with what it last read, instead of the job failing on the 41st. That is
  // not an answer: the job ends with it as its error, and each part as one that could not finish.
  assert.equal(view.job.agent.result, null);
  assert.match(view.job.agent.error!, /^Ran out of turns\. So far: /);
  assert.ok(steps(view).filter((step) => step.child).every((step) => /^Could not finish: Ran out of turns\. So far: /.test(step.answer!)));
  const taken = steps(view).reduce((sum, step) => sum + step.turns!.length, 0);
  assert.ok(taken <= 40, `${taken} turns were kept`);
  await assertModelStopped("limits");
  assertEachTurnAskedOnce(view, "limits");
});

test("a split whose parts read until their turns run out still finishes, with every part's findings", async () => {
  const view = await cluster.finished(await cluster.run("<<reading>> Read everything about Jira, Teams and GitHub."), 60_000);
  const children = steps(view).filter((step) => step.child);
  // 39 turns after the first, shared four ways: 9 each for the parts, and the continuation's 12 untouched by them.
  assert.deepEqual(children.map((child) => child.turns!.length), [9, 9, 9]);
  assert.equal(view.job.agent.error, undefined);
  assert.match(view.job.agent.result!, /^Put together 3 parts: Could not finish: Ran out of turns \| Could not finish: Ran out of turns \| Could not finish: Ran out of turns$/);
  assertEachTurnAskedOnce(view, "reading");
});

test("a job whose access to the apps is gone ends once, cleanly, and the model is never asked", async () => {
  // What a gateway restart leaves behind: a job in the queue whose capability the gateway does not know.
  const node = "http://127.0.0.1:4801";
  // Sent again with the same id until it lands, so it is queued once.
  const command = { type: "agent", requestId: randomBytes(8).toString("hex"), owner: "o_test", cap: "forgotten", prompt: "<<gone>> Anything new?", tools: READS };
  const submit = async () => ((await (await fetch(`${node}/client`, { method: "POST", body: JSON.stringify(command) })).json()) as { result: { id: string } }).result.id;
  const job = await cluster.until(() => submit(), "the job is queued");
  // Nobody's browser owns it, so its run is read from the node itself.
  const ended = await cluster.until(async () => {
    const view = (await (await fetch(`${node}/agent/${job}`)).json()) as JobView;
    return view.job.doneAt !== null && view;
  }, "the job ends");
  assert.equal(ended.job.agent.error, "This request can no longer use your apps: its access ran out, or the gateway restarted. Ask again.");
  assert.equal(ended.job.agent.result, null);
  assert.equal(ended.steps.length, 1);
  assert.equal(ended.steps[0].runs.length, 1, "claimed once, not again and again");
  assert.deepEqual(ended.steps[0].turns!.map((turn) => [turn.n, turn.kind, turn.reply]), [[1, "final", ""]]);
  await assertModelStopped("gone");
  assert.equal(callsFor("gone").length, 0);
});

test("the owner stops a running job, and its board stops calling the model", async () => {
  const job = await cluster.run("<<stop>> Read everything, slowly.");
  await cluster.until(async () => ((await cluster.read(job)).steps[0].turns?.length ?? 0) >= 2, "two turns are taken");
  const stopped = await cluster.stop(job);
  assert.equal(stopped.status, 200);
  assert.equal((await cluster.read(job)).job.agent.error, "Stopped before it finished.");
  await assertModelStopped("stop");
  assert.equal((await cluster.stop(job)).status, 409);
});

// ---- Boards dying mid-job, each on a cluster of its own.

test("a board killed mid-step: another resumes after the last committed turn, and no committed turn is asked again", async () => {
  const own = await startCluster(4811, 4);
  try {
    const job = await own.run("<<chain5>> Read Slack, Teams, Jira and GitHub.");
    const busy = await own.until(async () => {
      const view = await own.read(job);
      return view.steps[0].turns?.length === 2 && view.steps[0].worker !== null ? view : undefined;
    }, "two turns are committed");
    const { orchestrator } = await own.state();
    // Whichever board holds the step. Agent steps go to boards other than the orchestrator, but if
    // it holds this one, killing it is the harder case: a new orchestrator must be elected as well.
    const victim = busy.steps[0].worker!;
    assert.equal((await own.kill(victim)).status, 200);
    if (victim === orchestrator) {
      await own.until(async () => {
        const current = await own.state();
        return current.orchestrator !== null && current.orchestrator !== victim;
      }, "a new orchestrator is elected");
    }

    const view = await own.finished(job, 60_000);
    const step = steps(view)[0];
    const turns = step.turns!;
    assert.equal(view.job.agent.result, "Five turns: Slack, Teams, Jira and GitHub all read.");
    assert.ok(step.lostBy.includes(victim), `lost by ${step.lostBy.join(", ")}`);
    // What was committed before the kill is kept as it was, and what came after is from a later claim.
    assert.deepEqual(turns.slice(0, 2), busy.steps[0].turns);
    assert.ok(turns.at(-1)!.run > turns[0].run);
    // Numbered 1, 2, 3… and no committed turn was asked of the model again.
    assertEachTurnAskedOnce(view, "chain5");
    const resumedAt = turns.find((turn) => turn.run > turns[0].run)!.n;
    const perTurn = turns.map((turn) => callsFor("chain5").filter((call) => call.turn === turn.n).length);
    console.log(`Killed ${victim} (the orchestrator was ${orchestrator}); ${step.runs.at(-1)!.worker} resumed at turn ${resumedAt}. Model calls per turn: ${perTurn.join(", ")}.`);
  } finally {
    own.close();
  }
});

test("the orchestrator killed mid-split: a new one is elected and the job still finishes, no committed turn repeated", async () => {
  const own = await startCluster(4821, 4);
  try {
    const job = await own.run("<<fan8>> Read Jira, Teams and GitHub at once.");
    await own.until(async () => steps(await own.read(job)).some((step) => step.child && (step.turns?.length ?? 0) >= 1), "a part has taken a turn");
    const old = await own.state();
    assert.equal((await own.kill(old.orchestrator!)).status, 200);
    const elected = await own.until(async () => {
      const current = await own.state();
      return current.orchestrator !== null && current.orchestrator !== old.orchestrator && current;
    }, "a new orchestrator is elected");
    assert.ok(elected.term! > old.term!);

    const view = await own.finished(job, 60_000);
    assert.equal(view.job.agent.error, undefined);
    assert.equal(view.job.agent.result, "All parts: jira read: QT1S-46 | teams read: 19:abc@thread.v2:1712345678901 | github read: acme/app#12");
    assertEachTurnAskedOnce(view, "fan8");
    const lost = steps(view).filter((step) => step.lostBy.length);
    console.log(`Killed the orchestrator ${old.orchestrator}; ${elected.orchestrator} took over. Steps it was running: ${lost.map((step) => `${step.label} (resumed at turn ${step.turns!.find((turn) => turn.run > 1)?.n ?? "-"} on ${step.runs.at(-1)!.worker})`).join(", ") || "none"}. Model calls: ${callsFor("fan8").length} for ${steps(view).reduce((sum, step) => sum + step.turns!.length, 0)} committed turns.`);
  } finally {
    own.close();
  }
});
