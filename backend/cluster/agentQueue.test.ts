import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DEFAULT_LIMITS, MAX_ANSWER } from "./agent.ts";
import type { ActionRecord, AgentCommand, TurnRec, Yield } from "./agent.ts";
import { createQueue } from "./queue.ts";
import type { ClaimResult, Job, Queue } from "./queue.ts";

// Agent jobs go through the real queue the way Raft feeds it: one command at a time, with a
// clock the test sets. Only what a board's loop would send is made up here.

const TOOLS = ["slack.messages", "jira.my_issues", "jira.update_issue"];
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function rec(n: number, run: number, worker: string, fields: Partial<TurnRec> = {}): TurnRec {
  const reply = fields.reply ?? `reply ${n}`;
  const observation = fields.observation ?? `seen ${n}`;
  return { n, run, worker, kind: "tool", tool: "slack.messages", ok: true, reply, observation, sha: sha(`${reply}\n${observation}`), ms: 5, ...fields };
}

type TurnOptions = { run?: number; yield?: Yield; rec?: Partial<TurnRec> };

function testQueue() {
  const queue = createQueue();
  let at = 0;
  let requests = 0;
  const run = (type: string, fields: Record<string, unknown> = {}) => queue.apply({ type, at, ...fields });
  return {
    queue,
    tick: (ms: number) => (at += ms),
    elect: (orchestrator: string) => run("noop", { term: 1, orchestrator }),
    submit: (fields: Partial<AgentCommand> = {}) => run("agent", { requestId: `r-${++requests}`, owner: "o_owner", cap: "cap-1", prompt: "Summarise my Slack threads about the launch", tools: TOOLS, ...fields }) as Job,
    job: (name: string, steps: string[]) => run("job", { name, steps }) as Job,
    claim: (worker: string) => run("claim", { worker }) as ClaimResult,
    turn: (worker: string, task: string, n: number, options: TurnOptions = {}) => {
      const runNumber = options.run ?? 1;
      const kind = options.yield?.kind ?? "tool";
      return run("turn", { worker, task, n, run: runNumber, rec: rec(n, runNumber, worker, { kind, ...options.rec }), yield: options.yield }) as boolean;
    },
    decide: (action: string, approve: boolean, owner = "o_owner") => run("decide", { owner, action, approve }) as ActionRecord | null,
    begin: (action: string, attempt: string) => run("action", { action, phase: "begin", attempt }) as ActionRecord | null,
    end: (action: string, attempt: string, ok: boolean, outcome: string) => run("action", { action, phase: "end", attempt, ok, outcome }) as ActionRecord | null,
    sweep: () => run("sweep"),
    cancel: (job: string) => run("cancel", { job }) as Job | null,
    complete: (worker: string, task: string) => run("complete", { worker, task }),
    expire: (worker: string) => run("expire", { worker }),
    // From the queue's own data, since the shared state leaves an agent step's turns, goal and answer out.
    task: (id: string) => queue.save().tasks.find((task) => task.id === id),
    jobById: (id: string) => queue.state().jobs.find((job) => job.id === id),
  };
}

const final = (answer: string): Yield => ({ kind: "final", answer });
const spawn = (...labels: string[]): Yield => ({ kind: "spawn", children: labels.map((label) => ({ label, goal: `Find ${label}`, tools: [] })) });

test("a turn lands only from the board holding the step, in order, and a repeat is kept once", () => {
  const q = testQueue();
  q.submit();
  q.submit();
  q.claim("Q-02");

  assert.equal(q.turn("Q-02", "T-1", 1), true);
  assert.equal(q.turn("Q-03", "T-1", 2), false);
  assert.equal(q.turn("Q-02", "T-1", 3), false);
  assert.equal(q.turn("Q-02", "T-1", 2, { run: 2 }), false);
  // T-2 is not claimed by anyone.
  assert.equal(q.turn("Q-02", "T-2", 1), false);

  // The board did not hear back and sent turn 1 again: accepted, not kept twice.
  assert.equal(q.turn("Q-02", "T-1", 1), true);
  assert.equal(q.task("T-1")!.turns!.length, 1);
  assert.equal(q.jobById("J-1")!.agent!.turns, 1);
  // A different turn 1 is not a repeat.
  assert.equal(q.turn("Q-02", "T-1", 1, { rec: { reply: "something else" } }), false);
  assert.equal(q.turn("Q-02", "T-1", 2), true);
});

test("a board that lost its step and claimed it again cannot land a turn from its first claim", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1);

  // Q-02 restarted under the same name and was given the same step back.
  const again = q.claim("Q-02");
  assert.equal(again.task!.id, "T-1");
  assert.equal(again.task!.runs.length, 2);
  assert.equal(q.turn("Q-02", "T-1", 2, { run: 1 }), false);
  assert.equal(q.turn("Q-02", "T-1", 2, { run: 2 }), true);
});

test("a turn's reply and observation are cut to size whatever the board sent", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { rec: { reply: "r".repeat(5000), observation: "o".repeat(9000) } });

  const [kept] = q.task("T-1")!.turns!;
  assert.equal(kept.reply.length, 2000);
  assert.equal(kept.observation!.length, 4000);
});

test("a final answer on the main line finishes the job, and complete cannot finish an agent step", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  assert.equal(q.complete("Q-02", "T-1"), null);
  assert.equal(q.task("T-1")!.status, "claimed");

  q.turn("Q-02", "T-1", 1);
  q.tick(1500);
  assert.equal(q.turn("Q-02", "T-1", 2, { yield: final("Three threads, all about the date.") }), true);

  const job = q.jobById("J-1")!;
  assert.equal(job.doneAt, 1500);
  assert.equal(job.nodes, 1);
  assert.equal(job.agent!.result, "Three threads, all about the date.");
  assert.equal(q.task("T-1")!.status, "done");
  assert.equal(q.task("T-1")!.answer, "Three threads, all about the date.");
  assert.deepEqual(q.task("T-1")!.runs.map((run) => run.outcome), ["done"]);
  assert.equal(q.queue.state().workers.find((worker) => worker.id === "Q-02")!.done, 1);
  assert.match(q.queue.state().events[0].text, /^J-1 answered in 1\.5 s on 1 nodes$/);
  // The board's loop retrying the last commit is told it landed.
  assert.equal(q.turn("Q-02", "T-1", 2, { yield: final("Three threads, all about the date.") }), true);
});

test("a split is cut to the job's fan-out, and a split past the step limit fails the job", () => {
  const q = testQueue();
  q.submit({ limits: { fanout: 2 } });
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("a", "b", "c", "d") });
  assert.deepEqual(q.task("T-4")!.after, ["T-2", "T-3"]);
  assert.equal(q.jobById("J-1")!.agent!.steps, 4);

  const small = testQueue();
  small.submit({ limits: { steps: 3 } });
  small.claim("Q-03");
  assert.equal(small.turn("Q-03", "T-1", 1, { yield: spawn("a", "b") }), false);
  assert.equal(small.jobById("J-1")!.agent!.error, "It needed more than 3 steps.");
  assert.equal(small.task("T-1"), undefined);
});

test("a step lost mid-way resumes on another board after its last committed turn", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1);
  q.turn("Q-02", "T-1", 2);
  q.expire("Q-02");

  const resumed = q.claim("Q-03");
  assert.deepEqual(resumed.task!.turns!.map((turn) => [turn.n, turn.worker]), [[1, "Q-02"], [2, "Q-02"]]);
  assert.equal(resumed.agent!.turnsLeft, 10);
  assert.equal(q.turn("Q-02", "T-1", 3, { run: 1 }), false);
  assert.equal(q.turn("Q-03", "T-1", 3, { run: 2 }), true);
});

test("a job that uses up its turns fails and drops its unfinished steps", () => {
  const q = testQueue();
  q.submit({ limits: { turns: 2 } });
  q.claim("Q-02");
  assert.equal(q.turn("Q-02", "T-1", 1), true);
  assert.equal(q.turn("Q-02", "T-1", 2), true);
  assert.equal(q.turn("Q-02", "T-1", 3), false);

  const job = q.jobById("J-1")!;
  assert.equal(job.agent!.error, "It used all 2 turns.");
  assert.notEqual(job.doneAt, null);
  assert.equal(q.task("T-1"), undefined);
  // The board is free for other work.
  assert.equal(q.queue.claimChangesState("Q-02"), false);
});

test("every step of a job is told when it was asked and from which time zone, the same on a part and after a takeover", () => {
  const q = testQueue();
  q.tick(1_764_533_100_000);
  const job = q.submit({ timeZone: "America/Chicago" });
  assert.equal(job.agent!.timeZone, "America/Chicago");
  q.tick(5_000);
  const first = q.claim("Q-02");
  assert.deepEqual([first.agent!.askedAt, first.agent!.timeZone], [job.queuedAt, "America/Chicago"]);
  q.turn("Q-02", "T-1", 1, { yield: spawn("a") });
  q.tick(60_000);
  assert.equal(q.claim("Q-02").task!.id, "T-2");
  q.expire("Q-02");
  const resumed = q.claim("Q-03");
  assert.equal(resumed.task!.id, "T-2");
  assert.deepEqual([resumed.agent!.askedAt, resumed.agent!.timeZone], [1_764_533_100_000, "America/Chicago"]);
});

test("a time zone that is not a short name is dropped, and the job runs without one", () => {
  for (const timeZone of [42, null, { name: "UTC" }, ["UTC"], "", "x".repeat(65)]) {
    const q = testQueue();
    const job = q.submit({ timeZone: timeZone as never });
    assert.equal(job.id, "J-1", JSON.stringify(timeZone));
    assert.equal("timeZone" in job.agent!, false, JSON.stringify(timeZone));
    assert.equal("timeZone" in q.claim("Q-02").agent!, false, JSON.stringify(timeZone));
  }
  // The queue never looks a name up, since another node's ICU data could differ: a board that does not know it says UTC.
  assert.equal(testQueue().submit({ timeZone: "Not/A_Zone" }).agent!.timeZone, "Not/A_Zone");
});

test("a job saved before jobs kept a time zone still runs, told when it was asked", () => {
  const old = createQueue();
  old.apply({ type: "agent", at: 7_000, requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "Check", tools: TOOLS });
  const queue = createQueue();
  queue.load(JSON.parse(JSON.stringify(old.save())));
  const { agent } = queue.apply({ type: "claim", at: 8_000, worker: "Q-02" }) as ClaimResult;
  assert.equal(agent!.askedAt, 7_000);
  assert.equal("timeZone" in agent!, false);
});

// Claims and finishes everything it can, the way boards would: agent steps answer at once.
function drain(queue: Queue): void {
  for (let busy = true; busy; ) {
    busy = false;
    for (const worker of ["Q-02", "Q-01"]) {
      const { task } = queue.apply({ type: "claim", at: 0, worker }) as ClaimResult;
      if (!task) continue;
      busy = true;
      if (task.kind === "agent") queue.apply({ type: "turn", at: 0, worker, task: task.id, n: 1, run: task.runs.length, rec: rec(1, task.runs.length, worker, { kind: "final" }), yield: final("Done") });
      else queue.apply({ type: "complete", at: 0, worker, task: task.id });
    }
  }
}

test("a refresh and a plan run exactly as before alongside an agent job", () => {
  const start = (queue: Queue) => {
    queue.apply({ type: "noop", at: 0, term: 1, orchestrator: "Q-01" });
    queue.apply({ type: "plan", at: 0, scenario: "business", prompt: "Go" });
    queue.apply({ type: "job", at: 0, name: "Morning refresh", steps: ["Fetch Jira", "Fetch Slack"], then: "Rank" });
  };
  const alone = createQueue();
  start(alone);
  drain(alone);
  const mixed = createQueue();
  start(mixed);
  mixed.apply({ type: "agent", at: 0, requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "Check", tools: TOOLS });
  drain(mixed);

  const others = (queue: Queue) => {
    const { jobs, tasks } = queue.state();
    // The agent step takes a task number and a turn at the boards, so ids and who ran what may differ.
    return { jobs: jobs.filter((job) => !job.agent), tasks: tasks.filter((task) => !task.kind).map(({ id: _id, after: _after, runs: _runs, ...task }) => task) };
  };
  assert.ok(alone.state().jobs.every((job) => job.doneAt !== null));
  assert.deepEqual(others(mixed), others(alone));
  assert.equal(mixed.state().jobs.find((job) => job.agent)!.agent!.result, "Done");
});

test("a board cannot take more than its step's turns, however many the job has left", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  let accepted = 0;
  for (let n = 1; n <= 39; n++) accepted += q.turn("Q-02", "T-1", n) ? 1 : 0;
  assert.equal(accepted, 12);
  assert.equal(q.jobById("J-1")!.agent!.turns, 12);
  // The board that takes it over next is told it has no turns left, and answers.
  q.expire("Q-02");
  assert.equal(q.claim("Q-03").agent!.turnsLeft, 0);
  assert.equal(q.turn("Q-03", "T-1", 13, { run: 2, yield: final("Twelve reads.") }), true);
});

test("limits a request asks for are kept only as whole numbers from 1 up to the defaults", () => {
  const q = testQueue();
  const bad = [NaN, -1, 0, 2.5, 1e9, Infinity, "10", null];
  for (const value of bad) assert.deepEqual(q.submit({ limits: { turns: value, stepTurns: value, steps: value, fanout: value, deadlineMs: value } as never }).agent!.limits, DEFAULT_LIMITS, String(value));
  assert.deepEqual(q.submit({ limits: "lots" as never }).agent!.limits, DEFAULT_LIMITS);
  assert.deepEqual(q.submit({ limits: { turns: 5, stepTurns: 2, steps: 3, fanout: 1, deadlineMs: 30_000 } }).agent!.limits, { turns: 5, stepTurns: 2, steps: 3, fanout: 1, deadlineMs: 30_000 });

  // NaN no longer switches the turn limit off.
  const nan = testQueue();
  nan.submit({ limits: { turns: NaN } });
  let taken = 0;
  for (let run = 1; run <= 5; run++) {
    nan.claim("Q-02");
    for (let n = taken + 1; n <= 100; n++) if (nan.turn("Q-02", "T-1", n, { run })) taken = n;
  }
  assert.equal(taken, 12);
});

// A saved log holds a NaN beat as null, and before agent jobs such a beat still counted, moving nothing.
test("a heartbeat that is not a finite number moves nothing, so no NaN reaches the queue, but still counts as a beat", () => {
  const q = testQueue();
  q.job("Morning refresh", ["a"]);
  q.claim("Q-02");
  for (const progress of [NaN, Infinity, "0.5", null]) assert.equal(q.queue.apply({ type: "progress", at: 7, worker: "Q-02", task: "T-1", progress, partial: { read: 1 } }), true);
  assert.deepEqual([q.task("T-1")!.progress, q.task("T-1")!.runs[0].to, q.task("T-1")!.runs[0].heardAt, q.task("T-1")!.partial], [0, 0, 7, { read: 1 }]);
  assert.equal(q.queue.apply({ type: "progress", at: 0, worker: "Q-02", task: "T-1", progress: 0.5 }), true);
  assert.equal(q.task("T-1")!.progress, 0.5);
});

test("an answer the loop marks failed ends the job as an error on the main line, and a part's is read as a part that could not finish", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("a", "b") });
  q.claim("Q-02");
  q.turn("Q-02", "T-2", 1, { yield: { kind: "final", answer: "The model could not be reached: busy.", failed: true } });
  q.claim("Q-02");
  q.turn("Q-02", "T-3", 1, { yield: final("B found it.") });
  const merge = q.claim("Q-02");
  assert.deepEqual(merge.agent!.children!.map((child) => child.answer), ["Could not finish: The model could not be reached: busy.", "B found it."]);

  const secret = "The tool slack.thread could not be reached: secret words";
  q.turn("Q-02", "T-4", 1, { yield: { kind: "final", answer: secret, failed: true } });
  const job = q.jobById("J-1")!;
  assert.equal(job.agent!.error, secret);
  assert.equal(job.agent!.result, null);
  assert.notEqual(job.doneAt, null);
  assert.equal(q.queue.state().events[0].text, "J-1 stopped: its last step could not finish");
  assert.ok(q.queue.state().events.every((event) => !event.text.includes("secret")));
});

test("a final answer of MAX_ANSWER is kept whole, and a part's failed answer is cut with its prefix", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("a") });
  q.claim("Q-02");
  q.turn("Q-02", "T-2", 1, { yield: { kind: "final", answer: "x".repeat(MAX_ANSWER), failed: true } });
  assert.equal(q.task("T-2")!.answer, `Could not finish: ${"x".repeat(MAX_ANSWER - "Could not finish: ".length)}`);
  q.claim("Q-02");
  q.turn("Q-02", "T-3", 1, { yield: final("y".repeat(MAX_ANSWER)) });
  assert.equal(q.jobById("J-1")!.agent!.result, "y".repeat(MAX_ANSWER));
});
