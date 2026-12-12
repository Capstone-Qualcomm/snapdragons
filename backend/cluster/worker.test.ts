import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import type { ToolSpec } from "./agent.ts";
import { createQueue } from "./queue.ts";
import type { Command } from "./raft.ts";
import { runWorker } from "./worker.ts";
import type { AgentServices } from "./worker.ts";

test("a worker resumes a handed-over step from its checkpoint, and keeps trying to report it done", async () => {
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  let failures = 2;
  const startedAt = Date.now();
  await runWorker({
    id: "Q-02",
    workMs: 1000,
    pollMs: 20,
    heartbeatMs: 100,
    call: async (command) => {
      calls.push(command);
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : { task: { id: "T-1", progress: 0.8 } };
      // The first two tries land during an election.
      if (command.type === "complete" && failures-- > 0) throw new Error("There is no orchestrator right now.");
      return true;
    },
  });

  // 20% of a step that takes 750 to 1250 ms is at most 250 ms, plus the retries.
  assert.ok(Date.now() - startedAt < 600);
  assert.equal(calls.filter((call) => call.type === "complete").length, 3);
  const beats = calls.filter((call) => call.type === "progress").map((call) => call.progress as number);
  assert.ok(beats.every((progress) => progress >= 0.8));
});

test("checkpoints count from where the step started, even when the claimed task is updated by each heartbeat", async () => {
  // On the orchestrator the claim answers with the queue's own task, which each committed heartbeat moves forward.
  const task = { id: "T-1", progress: 0 };
  const beats: Array<{ progress: number; elapsed: number }> = [];
  let claims = 0;
  let claimedAt = 0;
  await runWorker({
    id: "Q-01",
    workMs: 1000,
    pollMs: 20,
    heartbeatMs: 100,
    call: async (command) => {
      if (command.type === "claim") {
        claimedAt = Date.now();
        return claims++ ? { task: null, leave: true } : { task };
      }
      if (command.type === "progress") {
        beats.push({ progress: command.progress as number, elapsed: Date.now() - claimedAt });
        task.progress = command.progress as number;
      }
      return true;
    },
  });

  // The step takes at least 750 ms, so no checkpoint can be ahead of the time spent over 750 ms.
  assert.ok(beats.length >= 3);
  for (const beat of beats) assert.ok(beat.progress <= beat.elapsed / 750 + 0.05, `${beat.progress} after ${beat.elapsed} ms`);
});

test("a plan step's first heartbeat carries what the skill found, and its completion the full output", async () => {
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  await runWorker({
    id: "Q-02",
    pollMs: 20,
    heartbeatMs: 60,
    call: async (command) => {
      calls.push(command);
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : { task: { id: "T-1", progress: 0, skill: "inbox", scenario: "student", params: { from: 1, to: 40 }, durationMs: 300 } };
      return true;
    },
  });
  const beats = calls.filter((call) => call.type === "progress");
  assert.ok(beats.length >= 2);
  assert.deepEqual((beats[0].found as { chips: string[] }).chips, ["northwind-robotics.example"]);
  assert.ok(beats.slice(1).every((beat) => !beat.found));
  const complete = calls.find((call) => call.type === "complete")!;
  assert.equal((complete.output as { short: string }).short, "2 replies");
});

test("a worker drops a step the queue took back or stopped, and asks for another", async () => {
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  const startedAt = Date.now();
  await runWorker({
    id: "Q-02",
    workMs: 5000,
    pollMs: 20,
    heartbeatMs: 50,
    call: async (command) => {
      calls.push(command);
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : { task: { id: "T-1", progress: 0 } };
      // The step is no longer this worker's.
      return command.type === "progress" ? false : true;
    },
  });

  // The step would take at least 3.75 s; dropped at the first beat, the worker is back claiming at once.
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(calls.filter((call) => call.type === "progress").length, 1);
  assert.equal(calls.filter((call) => call.type === "complete").length, 0);
});

test("a heartbeat waits for the one before it to land, so slow beats neither pile up nor arrive out of order", async () => {
  let inFlight = 0;
  let most = 0;
  let claims = 0;
  await runWorker({
    id: "Q-02",
    workMs: 600,
    pollMs: 20,
    heartbeatMs: 20,
    call: async (command) => {
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : { task: { id: "T-1", progress: 0 } };
      if (command.type !== "progress") return true;
      // A relay that takes 100 ms a beat.
      most = Math.max(most, ++inFlight);
      await sleep(100);
      inFlight--;
      return true;
    },
  });
  assert.equal(most, 1);
});

// Runs one claimed step to completion against services answering with reply, and returns what was asked and reported.
async function runFetch(task: Record<string, unknown>, reply: (path: string) => [number, unknown]) {
  const asked: string[] = [];
  const services = createServer((req, res) => {
    asked.push(req.url ?? "");
    const [status, body] = reply(req.url ?? "");
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => services.listen(0, "127.0.0.1", resolve));
  const before = process.env.SERVICES_URL;
  process.env.SERVICES_URL = `http://127.0.0.1:${(services.address() as AddressInfo).port}`;
  const completed: Array<Record<string, unknown>> = [];
  let claims = 0;
  try {
    await runWorker({
      id: "Q-02",
      workMs: 50,
      pollMs: 10,
      heartbeatMs: 20,
      call: async (command) => {
        if (command.type === "claim") return claims++ ? { task: null, leave: true } : { task: { progress: 0, ...task } };
        if (command.type === "complete") completed.push(command);
        return true;
      },
    });
  } finally {
    if (before === undefined) delete process.env.SERVICES_URL;
    else process.env.SERVICES_URL = before;
    services.close();
  }
  return { asked, output: completed[0]?.output as { summary: string; short: string; data: unknown } | undefined };
}

test("a fetch step loads its source through the services, as the browser that asked, and reports only the count", async () => {
  const { asked, output } = await runFetch({ id: "T-2", source: "slack", asker: "handle-1" }, () => [200, { items: [{ text: "hi" }, { text: "ship it" }] }]);
  assert.deepEqual(asked, ["/sources/slack?asker=handle-1"]);
  assert.deepEqual(output, { summary: "Loaded 2 Slack messages", short: "2 messages", data: { source: "slack", count: 2 } });
});

test("a fetch step of one item says so in the singular", async () => {
  const { output } = await runFetch({ id: "T-1", source: "jira", asker: "handle-1" }, () => [200, { items: [{ key: "QT1S-46" }] }]);
  assert.equal(output?.summary, "Loaded 1 Jira ticket");
  assert.equal(output?.short, "1 ticket");
});

test("a fetch step nobody asked for loads nothing, and asks the services nothing", async () => {
  const { asked, output } = await runFetch({ id: "T-3", source: "github", asker: null }, () => [500, {}]);
  assert.deepEqual(asked, []);
  assert.equal(output?.short, "Skipped");
  assert.equal(output?.data, null);
});

test("a source that refuses comes back as the step's result, not as a failed board", async () => {
  const { output } = await runFetch({ id: "T-4", source: "outlook", asker: "handle-1" }, () => [401, { error: "Outlook is not connected. Connect Outlook." }]);
  assert.deepEqual(output, { summary: "Outlook not loaded: Outlook is not connected. Connect Outlook.", short: "Not loaded", data: null });
});

// An agent step as a claim hands it over: a fresh step on its first run, and what its loop is told.
const agentClaim = (turnsLeft = 12) => ({
  task: { id: "T-7", kind: "agent", progress: 0, worker: "Q-02", runs: [{}], turns: [] },
  agent: { job: "J-3", prompt: "What is blocking my sprint?", askedAt: 0, goal: null, tools: ["jira.my_issues", "notion.pages"], cap: "cap-1", child: false, turnsLeft, stepsLeft: 7, turnsSpare: 40, history: [] },
});
const MANIFEST: ToolSpec[] = [
  { name: "jira.my_issues", source: "jira", write: false, description: "Jira issues assigned to the person.", params: {}, required: [] },
  { name: "notion.pages", source: "notion", write: false, description: "The person's Notion pages.", params: {}, required: [] },
];
const act = (action: Record<string, unknown>) => JSON.stringify({ thought: "next", action });

test("an agent step runs through the gateway's services, shows refusals to the model, and waits out a gateway that is down", async () => {
  const replies = [act({ type: "tool", tool: "jira.my_issues", args: {} }), act({ type: "tool", tool: "notion.pages", args: {} }), act({ type: "final", answer: "QT1S-46 blocks it." })];
  const asked: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  let jiraCalls = 0;
  const services = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    asked.push(`${req.method} ${req.url}`);
    if (raw) bodies.push(JSON.parse(raw));
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/llm") return answer(200, { text: replies.shift() });
    // What the gateway knows of the person's apps comes with the tools; an entry that is not an app's state is dropped.
    if (req.url === "/tools?cap=cap-1") return answer(200, { tools: MANIFEST, about: [{ app: "Jira", state: "on", as: ["site: Acme", 7] }, { app: "Outlook", state: "off" }, { app: "Teams", state: "gone" }, "Slack"] });
    // The gateway is restarting the first time it is asked.
    if (req.url === "/tools/jira.my_issues") return ++jiraCalls === 1 ? answer(503, { error: "The gateway is starting." }) : answer(200, { ok: true, text: "QT1S-46: Fix the build" });
    answer(403, { error: "This job may not use notion.pages." });
  });
  await new Promise<void>((resolve) => services.listen(0, "127.0.0.1", resolve));
  // Without a model key of its own, a board asks the services' /llm, as a real board does.
  const names = ["GCP_AI_ENDPOINT", "GCP_AI_KEY", "GCP_AI_MODEL", "AI_ENDPOINT", "AI_KEY", "AI_MODEL", "SERVICES_URL"];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) delete process.env[name];
  process.env.SERVICES_URL = `http://127.0.0.1:${(services.address() as AddressInfo).port}`;
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  try {
    await runWorker({
      id: "Q-02",
      pollMs: 10,
      heartbeatMs: 50,
      call: async (command) => {
        calls.push(command);
        if (command.type === "claim") return claims++ ? { task: null, leave: true } : agentClaim();
        return true;
      },
    });
  } finally {
    names.forEach((name, index) => (saved[index] === undefined ? delete process.env[name] : (process.env[name] = saved[index])));
    services.close();
  }

  assert.deepEqual(asked, ["GET /tools?cap=cap-1", "POST /llm", "POST /tools/jira.my_issues", "POST /tools/jira.my_issues", "POST /llm", "POST /tools/notion.pages", "POST /llm"]);
  // Room for a whole answer of about 4,000 characters.
  assert.equal(bodies[0].maxTokens, 2500);
  const brief = (bodies[0].messages as Array<{ content: string }>)[1].content;
  assert.match(brief, /<data from="apps">\nJira: connected \(site: Acme\)\nOutlook: connected, but turned off\n<\/data>/);
  assert.deepEqual(bodies[1], { cap: "cap-1", args: {} });
  const turns = calls.filter((call) => call.type === "turn") as Array<{ worker: string; task: string; n: number; rec: { ok?: boolean; observation?: string }; yield?: { answer: string } }>;
  assert.deepEqual(turns.map((turn) => [turn.worker, turn.task, turn.n]), [["Q-02", "T-7", 1], ["Q-02", "T-7", 2], ["Q-02", "T-7", 3]]);
  assert.deepEqual([turns[0].rec.ok, turns[0].rec.observation], [true, "QT1S-46: Fix the build"]);
  assert.deepEqual([turns[1].rec.ok, turns[1].rec.observation], [false, "This job may not use notion.pages."]);
  assert.equal(turns[2].yield?.answer, "QT1S-46 blocks it.");
  // Its last turn finished the step.
  assert.equal(calls.filter((call) => call.type === "complete").length, 0);
});

// Scripted services for an agent step: the model answers each call with the next reply, after waitMs.
function scripted(replies: string[], waitMs: number): AgentServices & { modelCalls: () => number } {
  let calls = 0;
  return {
    modelCalls: () => calls,
    model: async (_messages, signal) => {
      calls++;
      await sleep(waitMs, undefined, { signal });
      return replies.shift()!;
    },
    manifest: async () => ({ tools: MANIFEST, about: [] }),
    tool: async (_cap, name) => ({ ok: true, text: `${name} result` }),
  };
}

test("an agent step's heartbeats keep it during slow model calls and show the turns it has taken", async () => {
  const services = scripted([act({ type: "tool", tool: "jira.my_issues", args: {} }), act({ type: "tool", tool: "notion.pages", args: {} }), act({ type: "final", answer: "Done." })], 200);
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  const startedAt = Date.now();
  await runWorker({
    id: "Q-02",
    pollMs: 10,
    heartbeatMs: 40,
    services,
    call: async (command) => {
      calls.push({ ...command, elapsed: Date.now() - startedAt });
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : agentClaim(10);
      return true;
    },
  });

  // No padding: three 200 ms model calls and nothing more.
  assert.ok(Date.now() - startedAt < 1000, `took ${Date.now() - startedAt} ms`);
  const beats = calls.filter((call) => call.type === "progress");
  assert.ok(beats.length >= 10, `${beats.length} beats`);
  // Out of the 10 turns the step may take, by turns committed: never by time.
  assert.ok(beats.every((beat) => [0, 0.1, 0.2].includes(beat.progress as number)), JSON.stringify(beats.map((beat) => beat.progress)));
  assert.deepEqual([...new Set(beats.map((beat) => beat.progress))], [0, 0.1, 0.2]);
  assert.equal(calls.filter((call) => call.type === "turn").length, 3);
  assert.equal(calls.filter((call) => call.type === "complete").length, 0);
});

test("a heartbeat the queue answers with false stops an agent step mid-call, and it commits nothing", async () => {
  const services = scripted([act({ type: "final", answer: "Too late." })], 5000);
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  const startedAt = Date.now();
  await runWorker({
    id: "Q-02",
    pollMs: 10,
    heartbeatMs: 50,
    services,
    call: async (command) => {
      calls.push(command);
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : agentClaim();
      return command.type === "progress" ? false : true;
    },
  });

  assert.ok(Date.now() - startedAt < 1000, `took ${Date.now() - startedAt} ms`);
  assert.equal(services.modelCalls(), 1);
  assert.deepEqual(calls.map((call) => call.type), ["claim", "progress", "claim"]);
});

// The gateway's services as a board sees them, answering each path with the status and body given.
async function withServices(answer: (method: string, path: string) => [number, unknown], run: () => Promise<void>): Promise<string[]> {
  const asked: string[] = [];
  const services = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const [status, body] = answer(req.method ?? "", req.url ?? "");
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => services.listen(0, "127.0.0.1", resolve));
  const names = ["GCP_AI_ENDPOINT", "GCP_AI_KEY", "GCP_AI_MODEL", "AI_ENDPOINT", "AI_KEY", "AI_MODEL", "SERVICES_URL"];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) delete process.env[name];
  process.env.SERVICES_URL = `http://127.0.0.1:${(services.address() as AddressInfo).port}`;
  try {
    await run();
  } finally {
    names.forEach((name, index) => (saved[index] === undefined ? delete process.env[name] : (process.env[name] = saved[index])));
    services.close();
  }
  return asked;
}

// Runs one agent claim on a worker and returns the turns it sent.
async function runAgentClaim(): Promise<Array<{ n: number; yield?: { kind: string; answer?: string; failed?: boolean } }>> {
  const turns: Array<Record<string, unknown>> = [];
  let claims = 0;
  await runWorker({
    id: "Q-02",
    pollMs: 10,
    heartbeatMs: 50,
    call: async (command) => {
      if (command.type === "turn") turns.push(command);
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : agentClaim();
      return true;
    },
  });
  return turns as never;
}

const GONE = { kind: "final", answer: "This request can no longer use your apps: its access ran out, or the gateway restarted. Ask again.", failed: true };

test("a capability the gateway no longer knows ends the step with one turn, from the tool list or from a tool call", async () => {
  let turns: Awaited<ReturnType<typeof runAgentClaim>> = [];
  const listing = await withServices(() => [410, { error: "That capability is unknown or has expired." }], async () => void (turns = await runAgentClaim()));
  assert.deepEqual(listing, ["GET /tools?cap=cap-1"], "the model is never asked");
  assert.deepEqual(turns.map((turn) => [turn.n, turn.yield]), [[1, GONE]]);

  const calling = await withServices((method, path) => (path === "/llm" ? [200, { text: act({ type: "tool", tool: "jira.my_issues", args: {} }) }] : method === "GET" ? [200, { tools: MANIFEST }] : [410, { error: "That capability is unknown or has expired." }]), async () => void (turns = await runAgentClaim()));
  assert.deepEqual(calling, ["GET /tools?cap=cap-1", "POST /llm", "POST /tools/jira.my_issues"], "no retries");
  assert.deepEqual(turns.map((turn) => [turn.n, turn.yield]), [[1, GONE]]);

  // Any other refusal of the list ends the step too, with the gateway's reason.
  await withServices(() => [403, { error: "Not from a board." }], async () => void (turns = await runAgentClaim()));
  assert.deepEqual(turns.map((turn) => turn.yield), [{ kind: "final", answer: "The tools for your apps could not be listed: Not from a board.", failed: true }]);
});

// A worker against a real queue, as on the orchestrator, for durationMs.
async function runOnQueue(services: AgentServices, durationMs: number, pollMs: number) {
  const queue = createQueue();
  const apply = (command: Command) => queue.apply({ ...command, at: Date.now() });
  apply({ type: "noop", term: 1, orchestrator: "Q-01" });
  apply({ type: "agent", requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "Anything", tools: ["jira.my_issues"] });
  let handed = 0;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), durationMs);
  await runWorker({
    id: "Q-02",
    pollMs,
    heartbeatMs: 50,
    signal: controller.signal,
    services,
    call: async (command) => {
      const result = apply(command as Command);
      if (command.type === "claim" && (result as { task: unknown }).task) handed++;
      return result;
    },
  });
  // The shared state leaves a step's turns out, so they are read from the queue's own copy.
  return { handed, job: queue.state().jobs[0], step: queue.save().tasks[0] };
}

test("a step whose tools cannot be listed ends its job once, and is not claimed again and again", async () => {
  const { handed, job, step } = await runOnQueue({ ...scripted([], 0), manifest: async () => Promise.reject(new Error("The gateway would not list the tools (HTTP 403).")) }, 2000, 100);
  assert.equal(handed, 1);
  assert.deepEqual(step.runs.map((run) => run.outcome), ["done"]);
  assert.equal(step.turns!.length, 1);
  assert.equal(job.agent!.error, "The tools for your apps could not be listed: The gateway would not list the tools (HTTP 403).");
});

test("a step that throws for a reason nobody expected is claimed again at most once per poll", async () => {
  // A model that answers with nothing at all breaks the loop, which expects text.
  const { handed, job, step } = await runOnQueue({ ...scripted([], 0), model: async () => undefined as unknown as string }, 2000, 200);
  assert.ok(handed >= 2 && handed <= 2000 / 200 + 1, `claimed ${handed} times`);
  assert.equal(step.turns!.length, 0);
  assert.equal(job.doneAt, null);
});

test("a step claimed with no turns left shows a finite bar and answers on its one turn", async () => {
  const services = scripted([act({ type: "tool", tool: "jira.my_issues", args: {} })], 100);
  const calls: Array<Record<string, unknown>> = [];
  let claims = 0;
  await runWorker({
    id: "Q-02",
    pollMs: 10,
    heartbeatMs: 20,
    services,
    call: async (command) => {
      calls.push(command);
      if (command.type === "claim") return claims++ ? { task: null, leave: true } : agentClaim(0);
      return true;
    },
  });
  const beats = calls.filter((call) => call.type === "progress").map((call) => call.progress);
  assert.ok(beats.length >= 2 && beats.every((progress) => Number.isFinite(progress)), JSON.stringify(beats));
  const turns = calls.filter((call) => call.type === "turn") as Array<{ yield?: { kind: string; answer: string } }>;
  assert.deepEqual(turns.map((turn) => turn.yield), [{ kind: "final", answer: "Ran out of turns before finding anything.", failed: true }]);
});
