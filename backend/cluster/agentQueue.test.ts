import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DEFAULT_LIMITS, MAX_ANSWER, MAX_OBSERVATION, MAX_REPLY } from "./agent.ts";
import type { ActionRecord, AgentCommand, TurnRec, Yield } from "./agent.ts";
import { createQueue } from "./queue.ts";
import type { ClaimResult, Job, Queue } from "./queue.ts";
import type { Command } from "./raft.ts";
import type { Json } from "./plan.ts";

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
    end: (action: string, attempt: string, ok: boolean | null, outcome: string) => run("action", { action, phase: "end", attempt, ok, outcome }) as ActionRecord | null,
    sweep: () => run("sweep"),
    cancel: (job: string) => run("cancel", { job }) as Job | null,
    complete: (worker: string, task: string) => run("complete", { worker, task }),
    expire: (worker: string) => run("expire", { worker }),
    // From the queue's own data, since the shared state leaves an agent step's turns, goal and answer out.
    task: (id: string) => queue.save().tasks.find((task) => task.id === id),
    jobById: (id: string) => queue.state().jobs.find((job) => job.id === id),
    action: (id: string) => queue.state().actions.find((record) => record.id === id)!,
  };
}

const final = (answer: string): Yield => ({ kind: "final", answer });
const spawn = (...labels: string[]): Yield => ({ kind: "spawn", children: labels.map((label) => ({ label, goal: `Find ${label}`, tools: [] })) });
const propose: Extract<Yield, { kind: "propose" }> = { kind: "propose", tool: "jira.update_issue", args: { status: "Done", key: "X-1" }, why: "The thread says it shipped" };

test("an agent request is queued once, as one step handed to a board that is not the orchestrator", () => {
  const q = testQueue();
  q.elect("Q-01");
  q.claim("Q-02");
  const job = q.submit({ requestId: "r-1", limits: { turns: 20 } });
  assert.equal(q.submit({ requestId: "r-1" }).id, job.id);
  assert.equal(q.queue.state().jobs.length, 1);
  assert.equal(job.name, "Summarise my Slack threads about the launch");
  assert.deepEqual(job.agent!.limits, { turns: 20, stepTurns: 12, steps: 8, fanout: 6, deadlineMs: 900_000 });
  // The job names its capability by a hash, which the gateway can match and nobody can use.
  assert.equal(job.agent!.capRef, sha("cap-1"));
  assert.equal(JSON.stringify(q.queue.state()).includes("cap-1"), false);

  // The orchestrator's claims need no network hop, so it would win every step: the step waits for Q-02.
  assert.equal(q.task("T-1")!.assignee, "Q-02");
  assert.equal(q.claim("Q-01").task, null);
  const claimed = q.claim("Q-02");
  assert.equal(claimed.task!.id, "T-1");
  assert.equal(claimed.task!.label, "Work it out");
  assert.equal(claimed.task!.input, "Work out: Summarise my Slack threads about the launch");
  assert.deepEqual(claimed.agent, { job: "J-1", prompt: "Summarise my Slack threads about the launch", askedAt: 0, goal: null, tools: TOOLS, cap: "cap-1", child: false, turnsLeft: 12, stepsLeft: 7, turnsSpare: 20, history: [] });

  // The board's copy is its own, even when the board is the orchestrator, where the result is not serialized.
  claimed.task!.turns!.push(rec(1, 1, "Q-02"));
  claimed.agent!.tools.push("slack.send");
  assert.deepEqual(q.task("T-1")!.turns, []);
  assert.deepEqual(q.jobById("J-1")!.agent!.tools, TOOLS);
  // Events are shown to everyone, so the person's words never appear in them.
  assert.ok(q.queue.state().events.every((event) => !event.text.includes("Slack threads")));
});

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

test("a split runs its parts on different boards, and the continuation waits for them and reads their answers", () => {
  const q = testQueue();
  q.elect("Q-01");
  for (const worker of ["Q-01", "Q-02", "Q-03", "Q-04"]) q.claim(worker);
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1);
  const children: Yield = { kind: "spawn", children: [
    { label: "Slack", goal: "Find the launch threads", tools: ["slack.messages", "notion.page"] },
    { label: "Jira", goal: "Find the launch tickets", tools: [] },
    { label: "Dates", goal: "Find the dates", tools: ["notion.page"] },
  ] };
  assert.equal(q.turn("Q-02", "T-1", 2, { yield: children }), true);

  const [slack, jira, dates, merge] = ["T-2", "T-3", "T-4", "T-5"].map((id) => q.task(id)!);
  // The orchestrator is not handed parts while other boards are up.
  assert.deepEqual([slack, jira, dates].map((task) => task.assignee), ["Q-02", "Q-03", "Q-04"]);
  // A part only gets tools the job has, and one that names none gets none.
  assert.deepEqual([slack, jira, dates].map((task) => task.tools), [["slack.messages"], [], []]);
  assert.deepEqual(merge.after, ["T-2", "T-3", "T-4"]);
  assert.equal(merge.label, "Put it together");
  assert.equal(q.jobById("J-1")!.agent!.steps, 5);

  assert.equal(q.claim("Q-01").task, null);
  const part = q.claim("Q-03");
  assert.equal(part.task!.id, "T-3");
  assert.equal(part.agent!.goal, "Find the launch tickets");
  assert.equal(part.agent!.child, true);
  assert.deepEqual(part.agent!.history.map((step) => step.task), ["Work it out"]);
  q.claim("Q-02");
  q.claim("Q-04");
  q.turn("Q-02", "T-2", 1, { yield: final("Two threads") });
  q.turn("Q-03", "T-3", 1, { yield: final("Four tickets") });
  assert.equal(q.claim("Q-01").task, null);
  q.turn("Q-04", "T-4", 1, { yield: final("Ships Friday") });

  // The continuation is handed out like the parts, so the orchestrator leaves it to Q-02.
  assert.equal(merge.assignee, "Q-02");
  assert.equal(q.claim("Q-01").task, null);
  const continuation = q.claim("Q-02");
  assert.equal(continuation.task!.id, "T-5");
  assert.deepEqual(continuation.agent!.children, [
    { label: "Slack", goal: "Find the launch threads", answer: "Two threads" },
    { label: "Jira", goal: "Find the launch tickets", answer: "Four tickets" },
    { label: "Dates", goal: "Find the dates", answer: "Ships Friday" },
  ]);
  assert.deepEqual(continuation.agent!.history, [{ task: "Work it out", turns: q.task("T-1")!.turns }]);
  q.turn("Q-02", "T-5", 1, { yield: final("Ships Friday; four tickets open.") });
  assert.equal(q.jobById("J-1")!.nodes, 3);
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

test("a part that tries to split or to propose a write fails the job", () => {
  for (const yielded of [spawn("again"), propose]) {
    const q = testQueue();
    q.submit();
    q.claim("Q-02");
    q.turn("Q-02", "T-1", 1, { yield: spawn("only") });
    q.claim("Q-02");
    assert.equal(q.turn("Q-02", "T-2", 1, { yield: yielded }), false);
    const job = q.jobById("J-1")!;
    assert.equal(job.agent!.error, "A part of the job tried to do more than read and answer.");
    assert.notEqual(job.doneAt, null);
    assert.deepEqual(q.queue.state().tasks.map((task) => task.id), ["T-1"]);
    assert.deepEqual(q.queue.state().actions, []);
  }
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

test("a proposed write waits at a gate no board can claim, and the person's yes runs it once", () => {
  const q = testQueue();
  q.elect("Q-01");
  q.submit({ limits: { deadlineMs: 100_000 } });
  q.claim("Q-02");
  q.tick(10_000);
  assert.equal(q.turn("Q-02", "T-1", 1, { yield: propose }), true);

  const record = q.action("A-1");
  assert.equal(record.status, "proposed");
  assert.equal(record.gate, "T-2");
  // The same arguments hash the same however their keys were ordered.
  assert.equal(record.sha, sha('jira.update_issue\n{"key":"X-1","status":"Done"}'));
  assert.equal(q.task("T-2")!.kind, "gate");
  assert.deepEqual(q.task("T-3")!.after, ["T-2"]);
  assert.equal(q.jobById("J-1")!.agent!.waitingSince, 10_000);
  // The gate is the only task that could be claimed, and still nobody gets it.
  assert.equal(q.claim("Q-02").task, null);
  assert.equal(q.claim("Q-01").task, null);
  assert.equal(q.queue.claimChangesState("Q-02"), false);

  // The person takes a long time to decide, longer than the job's whole deadline.
  q.tick(300_000);
  assert.equal(q.queue.agentDue(310_000), false);
  assert.equal(q.decide("A-1", true, "o_someone_else"), null);
  assert.equal(q.decide("A-1", true)!.status, "approved");
  // The gateway sent its yes again: the same record, nothing else changes.
  assert.equal(q.decide("A-1", true)!.status, "approved");

  assert.equal(q.begin("A-1", "a1")!.status, "executing");
  // Once it is running, it is too late to say no.
  assert.equal(q.decide("A-1", false), null);
  assert.equal(q.begin("A-1", "a2"), null);
  assert.equal(q.begin("A-1", "a1")!.attempt, "a1");
  assert.equal(q.end("A-1", "a2", true, "Moved"), null);
  q.tick(2_000);
  assert.equal(q.end("A-1", "a1", true, "Moved X-1 to Done")!.status, "done");
  assert.equal(q.end("A-1", "a1", true, "Moved X-1 to Done")!.status, "done");
  assert.equal(q.task("T-2")!.status, "done");
  assert.equal(q.jobById("J-1")!.agent!.waitedMs, 302_000);
  assert.equal(q.jobById("J-1")!.agent!.waitingSince, null);

  const continuation = q.claim("Q-02");
  assert.equal(continuation.task!.id, "T-3");
  assert.deepEqual(continuation.agent!.decision, { tool: "jira.update_issue", args: { status: "Done", key: "X-1" }, approved: true, outcome: "Done: Moved X-1 to Done" });
  assert.deepEqual(continuation.agent!.history.map((step) => step.task), ["Work it out"]);
  // Only 10 s of the 100 s deadline were used: the wait does not count.
  assert.equal(q.turn("Q-02", "T-3", 1, { yield: final("Moved it.") }), true);
  assert.equal(q.jobById("J-1")!.agent!.result, "Moved it.");
});

test("a write the person turns down finishes its gate, and the continuation is told no", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });
  assert.equal(q.decide("A-1", false)!.status, "rejected");
  assert.equal(q.begin("A-1", "a1"), null);
  assert.equal(q.task("T-2")!.status, "done");

  const continuation = q.claim("Q-02");
  assert.deepEqual(continuation.agent!.decision, { tool: "jira.update_issue", args: { status: "Done", key: "X-1" }, approved: false, outcome: "The person said no." });
});

test("a write the app turned down is told to its continuation as failed, and a corrected one waits for the person again", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: { ...propose, args: { key: "X-1", transitionId: "99" } } });
  q.decide("A-1", true);
  q.begin("A-1", "a1");
  q.end("A-1", "a1", false, "Nothing changed on X-1: Transition id 99 is not valid for this issue.");

  const continuation = q.claim("Q-02");
  assert.deepEqual(continuation.agent!.decision, { tool: "jira.update_issue", args: { key: "X-1", transitionId: "99" }, approved: true, outcome: "Failed: Nothing changed on X-1: Transition id 99 is not valid for this issue.", failed: true });
  assert.equal(q.turn("Q-02", "T-3", 1, { yield: { ...propose, args: { key: "X-1", transitionId: "31" } } }), true);
  // A new proposal with its own gate: nothing runs until the person approves it too.
  assert.deepEqual([q.action("A-2").status, q.action("A-2").args], ["proposed", { key: "X-1", transitionId: "31" }]);
  assert.equal(q.action("A-1").status, "failed");
  assert.equal(q.begin("A-2", "a2"), null);
  assert.notEqual(q.jobById("J-1")!.agent!.waitingSince, null);
});

test("a job whose changes keep being turned down stops at its step limit", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  let claimed = { task: { id: "T-1" }, agent: { stepsLeft: 7 } };
  // The first step and seven proposals' continuations are the eight steps a job may have.
  for (let n = 1; n <= 7; n++) {
    assert.equal(q.turn("Q-02", claimed.task.id, 1, { yield: { ...propose, args: { key: "X-1", transitionId: String(n) } } }), true, `proposal ${n}`);
    q.decide(`A-${n}`, true);
    q.begin(`A-${n}`, `a${n}`);
    q.end(`A-${n}`, `a${n}`, false, "Transition is not valid.");
    const next = q.claim("Q-02");
    claimed = { task: next.task!, agent: next.agent! };
  }
  // The board is told it has no step left, so its prompt no longer offers a proposal; one sent anyway ends the job.
  assert.equal(claimed.agent.stepsLeft, 0);
  assert.equal(q.turn("Q-02", claimed.task.id, 1, { yield: { ...propose, args: { key: "X-1", transitionId: "8" } } }), false);
  assert.equal(q.jobById("J-1")!.agent!.error, "It needed more than 8 steps.");
  assert.equal(q.queue.state().actions.length, 7);
});

test("a person who changes their mind after a yes, before the write begins, stops it", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });
  q.decide("A-1", true);
  assert.equal(q.decide("A-1", false, "o_someone_else"), null);
  assert.equal(q.decide("A-1", false)!.status, "rejected");
  assert.equal(q.task("T-2")!.status, "done");
  assert.equal(q.begin("A-1", "a1"), null);
  assert.equal(q.decide("A-1", true), null);
  assert.equal(q.claim("Q-02").agent!.decision!.outcome, "The person said no.");
});

test("sizes a board sends are cut or refused, whatever it says: parts' labels and goals, proposed arguments, answers", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  assert.equal(q.turn("Q-02", "T-1", 1, { yield: { kind: "spawn", children: [{ label: "L".repeat(100), goal: "G".repeat(5000), tools: [] }] } }), true);
  assert.equal(q.task("T-2")!.label, "L".repeat(40));
  assert.equal(q.task("T-2")!.goal, "G".repeat(1000));

  // An answer may be longer than a turn's reply, up to MAX_ANSWER.
  q.claim("Q-02");
  q.turn("Q-02", "T-2", 1, { yield: final("a".repeat(10_000)) });
  q.claim("Q-02");
  q.turn("Q-02", "T-3", 1, { yield: final("b".repeat(10_000)) });
  assert.equal(q.task("T-2")!.answer!.length, MAX_ANSWER);
  assert.equal(q.jobById("J-1")!.agent!.result!.length, MAX_ANSWER);

  q.submit();
  q.claim("Q-02");
  assert.equal(q.turn("Q-02", "T-4", 1, { yield: { ...propose, args: { key: "X-1", description: "d".repeat(8000) } } }), false);
  assert.equal(q.jobById("J-2")!.agent!.error, "It proposed jira.update_issue with arguments too long to show the person.");
  assert.deepEqual(q.queue.state().actions, []);
});

test("a job may only propose tools it was given", () => {
  const q = testQueue();
  q.submit({ tools: ["slack.messages"] });
  q.claim("Q-02");
  assert.equal(q.turn("Q-02", "T-1", 1, { yield: propose }), false);
  assert.equal(q.jobById("J-1")!.agent!.error, "It proposed jira.update_issue, which it was not given.");
  assert.deepEqual(q.queue.state().actions, []);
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

test("a job past its deadline fails on its next turn, or on a sweep if no turn comes", () => {
  const q = testQueue();
  q.submit({ limits: { deadlineMs: 60_000 } });
  q.submit({ limits: { deadlineMs: 60_000 } });
  q.claim("Q-02");
  q.tick(30_000);
  assert.equal(q.queue.agentDue(30_000), false);
  assert.equal(q.turn("Q-02", "T-1", 1), true);
  q.tick(31_000);
  assert.equal(q.queue.agentDue(61_000), true);
  assert.equal(q.turn("Q-02", "T-1", 2), false);
  assert.equal(q.jobById("J-1")!.agent!.error, "It ran past its 1 minute limit.");

  // Nobody is working on J-2, so only the orchestrator's sweep ends it.
  assert.equal(q.jobById("J-2")!.doneAt, null);
  q.sweep();
  assert.equal(q.jobById("J-2")!.agent!.error, "It ran past its 1 minute limit.");
  assert.equal(q.queue.agentDue(61_000), false);
});

test("a write left executing too long is marked uncertain, and the continuation is told to check", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });
  q.decide("A-1", true);
  q.begin("A-1", "a1");
  q.tick(120_000);
  assert.equal(q.queue.agentDue(120_000), false);
  q.tick(1);
  assert.equal(q.queue.agentDue(120_001), true);
  q.sweep();

  assert.equal(q.action("A-1").status, "uncertain");
  assert.equal(q.end("A-1", "a1", true, "Moved"), null);
  assert.equal(q.queue.agentDue(120_001), false);
  const continuation = q.claim("Q-02");
  assert.equal(continuation.agent!.decision!.outcome, "Unknown: check the app before trying again.");
  assert.equal(continuation.agent!.decision!.approved, true);
});

test("a write sent with no clear answer back is uncertain at once, keeps what came back, and its continuation is told", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });
  q.decide("A-1", true);
  q.tick(1_000);
  q.begin("A-1", "a1");
  q.tick(5_000);

  // ok that is neither a flag nor null is refused, and changes nothing.
  const before = q.queue.save();
  for (const ok of ["unknown", 0, {}, "null"]) assert.equal(q.queue.apply({ type: "action", at: 6_000, action: "A-1", phase: "end", attempt: "a1", ok, outcome: "x" }), null, JSON.stringify(ok));
  assert.deepEqual(q.queue.save(), before);

  const said = "Whether X-1 was changed is unknown: check Jira. Jira answered with HTTP 503.";
  const ended = q.end("A-1", "a1", null, said)!;
  assert.deepEqual([ended.status, ended.outcome], ["uncertain", said]);
  assert.equal(q.task("T-2")!.status, "done");
  assert.equal(q.jobById("J-1")!.agent!.waitingSince, null);
  // Not left for the sweep: nothing is due, now or after the two minutes.
  assert.equal(q.queue.agentDue(6_000 + 120_001), false);

  // The gateway sent its end again, or a different one for the same attempt: the same record, nothing else changes.
  const after = q.queue.save();
  assert.deepEqual(q.end("A-1", "a1", null, said), ended);
  assert.deepEqual(q.end("A-1", "a1", true, "Moved"), ended);
  assert.equal(q.end("A-1", "a2", null, said), null);
  assert.deepEqual(q.queue.save(), after);

  assert.deepEqual(q.claim("Q-02").agent!.decision, { tool: "jira.update_issue", args: { status: "Done", key: "X-1" }, approved: true, outcome: `Unknown: ${said}`, unknown: true });

  // The same log read as JSON by another node comes out the same: null survives the trip, where undefined would not.
  const commands: Command[] = [
    { type: "agent", at: 0, requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "Check", tools: TOOLS },
    { type: "claim", at: 1, worker: "Q-02" },
    { type: "turn", at: 2, worker: "Q-02", task: "T-1", n: 1, run: 1, rec: rec(1, 1, "Q-02", { kind: "propose" }), yield: propose },
    { type: "decide", at: 3, owner: "o_owner", action: "A-1", approve: true },
    { type: "action", at: 4, action: "A-1", phase: "begin", attempt: "a1" },
    { type: "action", at: 5, action: "A-1", phase: "end", attempt: "a1", ok: null, outcome: said },
  ];
  const [object, json] = [createQueue(), createQueue()];
  for (const command of commands) object.apply(command);
  for (const command of commands) json.apply(JSON.parse(JSON.stringify(command)));
  assert.deepEqual(json.save(), object.save());
  assert.equal(json.state().actions[0].status, "uncertain");
});

test("every later main-line step is given what each earlier one waited on: the parts' answers and every decision, in order", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("Jira", "Slack", "Dates") });
  for (const [id, answer] of [["T-2", "Four tickets"], ["T-3", "Two threads"], ["T-4", "Ships Friday"]]) {
    assert.equal(q.claim("Q-02").task!.id, id);
    q.turn("Q-02", id, 1, { yield: final(answer) });
  }
  const parts = [
    { label: "Jira", goal: "Find Jira", answer: "Four tickets" },
    { label: "Slack", goal: "Find Slack", answer: "Two threads" },
    { label: "Dates", goal: "Find Dates", answer: "Ships Friday" },
  ];
  // Put together, then propose the first write.
  assert.equal(q.claim("Q-02").task!.id, "T-5");
  q.turn("Q-02", "T-5", 1, { yield: propose });
  q.decide("A-1", true);
  q.begin("A-1", "a1");
  q.end("A-1", "a1", true, "Moved X-1 to Done");

  const first = q.claim("Q-02");
  assert.equal(first.task!.id, "T-7");
  assert.equal(first.agent!.children, undefined, "the parts are not what this step waited on");
  assert.deepEqual(first.agent!.history.map(({ turns: _turns, ...step }) => step), [{ task: "Work it out" }, { task: "Put it together", children: parts }]);
  assert.equal(first.agent!.decision!.outcome, "Done: Moved X-1 to Done");

  // A second write, whose answer never came back.
  q.turn("Q-02", "T-7", 1, { yield: { ...propose, args: { key: "X-2", status: "Done" } } });
  q.decide("A-2", true);
  q.begin("A-2", "a2");
  q.end("A-2", "a2", null, "Whether X-2 was changed is unknown: check Jira.");

  const last = q.claim("Q-02").agent!;
  assert.deepEqual(last.history.map(({ turns: _turns, ...step }) => step), [
    { task: "Work it out" },
    { task: "Put it together", children: parts },
    { task: "Continue", decision: { tool: "jira.update_issue", args: { status: "Done", key: "X-1" }, approved: true, outcome: "Done: Moved X-1 to Done" } },
  ]);
  assert.deepEqual(last.history.map((step) => step.turns), ["T-1", "T-5", "T-7"].map((id) => q.task(id)!.turns));
  assert.deepEqual(last.decision, { tool: "jira.update_issue", args: { key: "X-2", status: "Done" }, approved: true, outcome: "Unknown: Whether X-2 was changed is unknown: check Jira.", unknown: true });
});

test("a write nobody decides on in a day, or approved and never run, is turned down and the job carries on", () => {
  const DAY = 24 * 60 * 60_000;
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-4", 1, { yield: propose });
  // The gateway that took this yes died before it began the write.
  q.decide("A-2", true);

  q.tick(DAY);
  assert.equal(q.queue.agentDue(DAY), false);
  q.sweep();
  assert.equal(q.action("A-1").status, "proposed");
  q.tick(1);
  assert.equal(q.queue.agentDue(DAY + 1), true);
  q.sweep();
  assert.equal(q.queue.agentDue(DAY + 1), false);

  for (const [id, gate] of [["A-1", "T-2"], ["A-2", "T-5"]]) {
    assert.equal(q.action(id).status, "rejected");
    assert.equal(q.action(id).outcome, "No decision in a day.");
    assert.equal(q.task(gate)!.status, "done");
  }
  // Too late to say yes, or to start the approved write.
  assert.equal(q.decide("A-1", true), null);
  assert.equal(q.begin("A-2", "a1"), null);
  const job = q.jobById("J-1")!;
  assert.equal(job.agent!.waitingSince, null);
  assert.equal(job.doneAt, null, "the day spent waiting does not count against the deadline");

  const continuation = q.claim("Q-02");
  assert.equal(continuation.task!.id, "T-3");
  assert.deepEqual(continuation.agent!.decision, { tool: "jira.update_issue", args: { status: "Done", key: "X-1" }, approved: false, outcome: "No decision in a day." });
});

test("stopping an agent job drops its unfinished steps and closes the write it was waiting on", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });

  const stopped = q.cancel("J-1")!;
  assert.equal(stopped.agent!.error, "Stopped before it finished.");
  assert.deepEqual(q.queue.state().tasks.map((task) => task.id), ["T-1"]);
  assert.equal(q.action("A-1").status, "rejected");
  assert.equal(q.decide("A-1", true), null);
  assert.equal(q.cancel("J-1"), null);

  q.submit();
  q.claim("Q-03");
  q.cancel("J-2");
  assert.equal(q.turn("Q-03", "T-4", 1), false);
});

test("trimming keeps running and recent agent jobs with their steps, and still trims old refresh steps", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1);
  for (let n = 0; n < 12; n++) {
    q.submit();
    q.turn("Q-03", q.claim("Q-03").task!.id, 1, { yield: final(`answer ${n}`) });
  }
  for (let n = 1; n <= 100; n++) {
    q.job("Morning refresh", [`step ${n}`]);
    q.complete("Q-04", q.claim("Q-04").task!.id);
  }

  const { jobs, tasks } = q.queue.state();
  const agentJobs = jobs.filter((job) => job.agent).map((job) => job.id);
  assert.deepEqual(agentJobs, ["J-1", ...Array.from({ length: 10 }, (_, n) => `J-${n + 4}`)]);
  // Each kept agent job still has its step and turns; the trimmed ones took theirs with them.
  for (const id of agentJobs) assert.equal(tasks.filter((task) => task.job === id && "turnCount" in task && task.turnCount === 1).length, 1);
  assert.equal(tasks.filter((task) => task.kind).length, 11);
  assert.equal(tasks.filter((task) => !task.kind).length, 80);
  assert.equal(jobs.length, 30);
  assert.ok(tasks.every((task) => !("cap" in task)));
});

// One of everything an agent job goes through, in one log.
function script(): Command[] {
  const turn = (worker: string, task: string, n: number, at: number, yielded?: Yield): Command => ({ type: "turn", at, worker, task, n, run: 1, rec: rec(n, 1, worker, { kind: yielded?.kind ?? "tool" }), yield: yielded });
  return [
    { type: "noop", at: 0, term: 1, orchestrator: "Q-01" },
    { type: "claim", at: 1, worker: "Q-02" },
    { type: "claim", at: 1, worker: "Q-03" },
    { type: "agent", at: 2, requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "Check the launch", tools: TOOLS, timeZone: "Asia/Kolkata" },
    { type: "claim", at: 3, worker: "Q-02" },
    turn("Q-02", "T-1", 1, 4),
    turn("Q-02", "T-1", 2, 5, spawn("a", "b")),
    { type: "claim", at: 6, worker: "Q-02" },
    { type: "claim", at: 6, worker: "Q-03" },
    turn("Q-02", "T-2", 1, 7, final("A")),
    turn("Q-03", "T-3", 1, 8, final("B")),
    { type: "claim", at: 9, worker: "Q-02" },
    // An argument JSON drops, which only the orchestrator's copy would otherwise keep.
    turn("Q-02", "T-4", 1, 10, { ...propose, args: { ...propose.args, note: undefined as unknown as Json } }),
    { type: "decide", at: 11, owner: "o_owner", action: "A-1", approve: true },
    { type: "action", at: 12, action: "A-1", phase: "begin", attempt: "a1" },
    { type: "action", at: 13, action: "A-1", phase: "end", attempt: "a1", ok: false, outcome: "Jira said no" },
    { type: "sweep", at: 14 },
    { type: "claim", at: 15, worker: "Q-02" },
    // What a broken board could send: none of it may change the work, on any copy.
    { type: "progress", at: 15, worker: "Q-02", task: "T-6", progress: NaN },
    { ...turn("Q-02", "T-6", 1, 15), rec: { ...rec(1, 1, "Q-02"), ms: NaN } },
    { ...turn("Q-02", "T-6", 1, 15), yield: { kind: "spawn", children: [{ label: "a", goal: "g" }] } },
    { type: "decide", at: 15, owner: "o_owner", action: "A-1", approve: "yes" },
    { type: "agent", at: 15, requestId: "r-2", owner: "o_owner", cap: "cap-1", prompt: "Again", tools: TOOLS, timeZone: { name: "UTC" } },
    turn("Q-02", "T-6", 1, 16, final("Could not move it.")),
  ];
}

test("every copy that applies the same log ends up the same, and a saved copy loads unchanged", () => {
  // The orchestrator applies each command as the object it was sent; the others read it from JSON,
  // where NaN becomes null and undefined fields go.
  const [first, second] = [createQueue(), createQueue()];
  for (const command of script()) first.apply(command);
  for (const command of script()) second.apply(JSON.parse(JSON.stringify(command)));
  assert.deepEqual(first.save(), second.save());
  assert.equal(first.state().jobs[0].agent!.result, "Could not move it.");

  const copy = createQueue();
  copy.load(first.save());
  assert.deepEqual(copy.save(), first.save());
  assert.deepEqual(copy.state(), first.state());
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

test("a queue saved before agent jobs loads, and takes agent jobs after", () => {
  const old = createQueue();
  old.apply({ type: "job", at: 0, name: "Morning refresh", steps: ["a"] });
  const saved = old.save() as Record<string, unknown>;
  delete saved.actions;
  delete saved.nextAction;

  const queue = createQueue();
  queue.load(saved);
  assert.deepEqual(queue.state().actions, []);
  queue.apply({ type: "agent", at: 1, requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "Check", tools: TOOLS });
  queue.apply({ type: "claim", at: 2, worker: "Q-02" });
  queue.apply({ type: "claim", at: 2, worker: "Q-03" });
  queue.apply({ type: "turn", at: 3, worker: "Q-03", task: "T-2", n: 1, run: 1, rec: rec(1, 1, "Q-03", { kind: "propose" }), yield: propose });
  assert.equal(queue.state().actions[0].id, "A-1");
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

test("steps split from one job each get their own turns, so parts running side by side cannot starve the continuation", () => {
  // The review's case: three turns in all, and a split after the first.
  const tight = testQueue();
  tight.submit({ limits: { turns: 3 } });
  tight.claim("Q-02");
  assert.equal(tight.turn("Q-02", "T-1", 1, { yield: spawn("a", "b") }), false);
  assert.equal(tight.jobById("J-1")!.agent!.error, "It had too few turns left to split.");
  assert.equal(tight.jobById("J-1")!.agent!.turns, 0, "the refused turn is not counted");

  const q = testQueue();
  for (const worker of ["Q-02", "Q-03"]) q.claim(worker);
  q.submit({ limits: { turns: 20 } });
  const first = q.claim("Q-02").agent!;
  assert.deepEqual([first.turnsLeft, first.turnsSpare], [12, 20], "a split is paid from the job's turns, not the step's");
  q.turn("Q-02", "T-1", 1);
  // 18 turns left: a third each for the two parts and the continuation.
  q.turn("Q-02", "T-1", 2, { yield: spawn("a", "b") });
  assert.deepEqual(["T-2", "T-3", "T-4"].map((id) => q.task(id)!.budget), [6, 6, 6]);
  const [a, b] = [q.claim("Q-02"), q.claim("Q-03")];
  assert.deepEqual([a.agent!.turnsLeft, b.agent!.turnsLeft], [6, 6]);
  assert.equal(a.agent!.turnsSpare, 6, "the other part and the continuation keep what they were given");
  // Turns taken side by side come out of each part's own budget.
  for (let n = 1; n <= 6; n++) assert.equal(q.turn("Q-02", "T-2", n), true);
  assert.equal(q.turn("Q-03", "T-3", 1), true);
  // Past its budget a part may only answer: anything else is refused and changes nothing.
  const before = q.queue.save();
  assert.equal(q.turn("Q-02", "T-2", 7), false);
  assert.deepEqual(q.queue.save(), before);
  assert.equal(q.turn("Q-02", "T-2", 7, { yield: final("A") }), true);
  assert.equal(q.turn("Q-03", "T-3", 2, { yield: final("B") }), true);
  const merge = q.claim("Q-02");
  assert.equal(merge.agent!.turnsLeft, 6, "the continuation still has all of its turns");
  assert.equal(merge.agent!.turnsSpare, 9, "20 less the 2 + 7 + 2 the finished steps took");

  // A step that finishes early gives its unused turns back: 20 less the 2 + 7 + 2 + 1 taken.
  assert.equal(q.turn("Q-02", "T-4", 1, { yield: propose }), true);
  assert.equal(q.task("T-6")!.budget, 8);
});

test("the turn that answers is always taken, even past the deadline or the job's turns, and nothing else is", () => {
  const q = testQueue();
  q.submit({ limits: { deadlineMs: 60_000 } });
  q.submit({ limits: { deadlineMs: 60_000 } });
  q.claim("Q-02");
  q.claim("Q-03");
  q.tick(61_000);
  assert.equal(q.turn("Q-02", "T-1", 1, { yield: final("Found it, late.") }), true);
  assert.equal(q.jobById("J-1")!.agent!.result, "Found it, late.");
  assert.equal(q.turn("Q-03", "T-2", 1, { yield: spawn("a", "b") }), false);
  assert.equal(q.jobById("J-2")!.agent!.error, "It ran past its 1 minute limit.");

  // A board that ignores its budget still gets to answer on the turn after it.
  const late = testQueue();
  late.submit({ limits: { turns: 2 } });
  late.claim("Q-02");
  late.turn("Q-02", "T-1", 1);
  late.turn("Q-02", "T-1", 2);
  assert.equal(late.turn("Q-02", "T-1", 3, { yield: final("All I have.") }), true);
  assert.equal(late.jobById("J-1")!.agent!.result, "All I have.");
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

test("a deadline that is not a whole number of minutes is told in seconds", () => {
  for (const [deadlineMs, said] of [[30_000, "30 second"], [90_000, "90 second"], [120_000, "2 minute"]] as const) {
    const q = testQueue();
    q.submit({ limits: { deadlineMs } });
    q.tick(deadlineMs + 1);
    q.sweep();
    assert.equal(q.jobById("J-1")!.agent!.error, `It ran past its ${said} limit.`);
  }
});

// Commands a buggy or hostile board could send. None may throw, and none may change anything.
const malformed: Array<[string, Record<string, unknown>]> = [
  ["a part without tools", { yield: { kind: "spawn", children: [{ label: "a", goal: "g", tools: [] }, { label: "b", goal: "g" }] } }],
  ["a split into nothing", { yield: { kind: "spawn", children: [] } }],
  ["a proposal without arguments", { yield: { kind: "propose", tool: "jira.update_issue", why: "w" } }],
  ["a proposal with a list for arguments", { yield: { kind: "propose", tool: "jira.update_issue", args: [], why: "w" } }],
  ["an unknown yield", { yield: { kind: "bogus" } }],
  ["an answer that is not text", { yield: { kind: "final", answer: { text: "hi" } } }],
  ["a failed flag that is not a flag", { yield: { kind: "final", answer: "hi", failed: "yes" } }],
  ["a yield of null", { yield: null }],
  ["no record", { rec: "turn" }],
  ["a reply that is not text", { rec: { reply: 5 } }],
  ["no sha", { rec: { sha: undefined } }],
  ["an observation that is not text", { rec: { observation: 42 } }],
  ["an unknown kind", { rec: { kind: "k".repeat(1_000_000) } }],
  ["a tool name too long", { rec: { tool: "x".repeat(65) } }],
  ["apps that are not a list of names", { rec: { kind: "apps", apps: "jira" } }],
  ["an app name too long", { rec: { kind: "apps", apps: ["x".repeat(65)] } }],
  ["more apps than any job has", { rec: { kind: "apps", apps: Array.from({ length: 17 }, (_, index) => `app${index}`) } }],
  ["ok that is not a flag", { rec: { ok: "yes" } }],
  ["a time that is not a number", { rec: { ms: NaN } }],
];

test("a malformed turn is refused before it changes anything, and so is the same turn sent again", () => {
  for (const [name, fields] of malformed) {
    const q = testQueue();
    q.submit();
    q.claim("Q-02");
    const base = { type: "turn", at: 0, worker: "Q-02", task: "T-1", n: 1, run: 1, rec: rec(1, 1, "Q-02") };
    const command = { ...base, ...fields, ...(isRecord(fields.rec) && { rec: { ...base.rec, ...fields.rec } }) } as Command;
    const before = q.queue.save();
    assert.equal(q.queue.apply(command), false, name);
    assert.deepEqual(q.queue.save(), before, name);
    assert.equal(q.queue.apply(command), false, `${name}, sent again`);
    // The step is still the board's, and a good turn lands.
    assert.equal(q.turn("Q-02", "T-1", 1), true, name);
  }

  // Fields a turn does not have are not kept, however large.
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.queue.apply({ type: "turn", at: 0, worker: "Q-02", task: "T-1", n: 1, run: 1, rec: { ...rec(1, 1, "Q-02"), junk: "j".repeat(1_000_000) } });
  assert.deepEqual(Object.keys(q.task("T-1")!.turns![0]).sort(), ["kind", "ms", "n", "observation", "ok", "reply", "run", "sha", "tool", "worker"]);
});

test("a turn that opens apps keeps which apps it opened, and counts as a turn", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  assert.equal(q.turn("Q-02", "T-1", 1, { rec: { kind: "apps", tool: undefined, ok: undefined, apps: ["slack", "jira"] } }), true);
  assert.deepEqual(q.task("T-1")!.turns![0].apps, ["slack", "jira"]);
  assert.equal(q.jobById("J-1")!.agent!.turns, 1);
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

test("malformed agent, decide and action commands make nothing and throw nothing", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });
  const before = q.queue.save();
  const commands: Command[] = [
    { type: "agent", requestId: "r-9", owner: "o_owner", cap: "cap-1", prompt: 5, tools: TOOLS },
    { type: "agent", requestId: "r-9", owner: "o_owner", cap: "cap-1", prompt: "p", tools: "all" },
    { type: "agent", requestId: "r-9", owner: null, cap: "cap-1", prompt: "p", tools: TOOLS },
    { type: "decide", owner: "o_owner", action: "A-1", approve: "yes" },
    { type: "action", action: "A-1", phase: "begin", attempt: { id: 1 } },
    { type: "action", action: "A-1", phase: "start", attempt: "a1" },
    { type: "action", action: "A-1", phase: "end", attempt: "a1", outcome: 42 },
    { type: "action", action: "A-1", phase: "end", attempt: "a1", ok: "yes" },
  ];
  for (const command of commands) assert.equal(q.queue.apply({ at: 0, ...command }), null, JSON.stringify(command));
  assert.deepEqual(q.queue.save(), before);
  // A good request with the same id is not taken for one of the bad ones.
  assert.equal((q.queue.apply({ type: "agent", at: 0, requestId: "r-9", owner: "o_owner", cap: "cap-1", prompt: "p", tools: TOOLS }) as Job).id, "J-2");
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

test("a split or a proposal sent again after the continuation was claimed is taken as the same turn, and makes nothing twice", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("a", "b") });
  q.claim("Q-02");
  q.turn("Q-02", "T-2", 1, { yield: final("A") });
  q.claim("Q-02");
  q.turn("Q-02", "T-3", 1, { yield: final("B") });
  assert.equal(q.claim("Q-02").task!.id, "T-4");
  const before = q.queue.save();
  assert.equal(q.turn("Q-02", "T-1", 1, { yield: spawn("a", "b") }), true);
  assert.deepEqual(q.queue.save(), before);

  assert.equal(q.turn("Q-02", "T-4", 1, { yield: propose }), true);
  q.decide("A-1", false);
  assert.equal(q.claim("Q-02").task!.id, "T-6");
  const later = q.queue.save();
  assert.equal(q.turn("Q-02", "T-4", 1, { yield: propose }), true);
  assert.deepEqual(q.queue.save(), later);
  assert.equal(q.queue.state().actions.length, 1);
});

test("after a six-way split the continuation is told it has no steps left, and a proposal from it would end the job", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("a", "b", "c", "d", "e", "f") });
  for (const id of ["T-2", "T-3", "T-4", "T-5", "T-6", "T-7"]) {
    assert.equal(q.claim("Q-02").task!.id, id);
    q.turn("Q-02", id, 1, { yield: final(id) });
  }
  const continuation = q.claim("Q-02");
  assert.equal(continuation.agent!.stepsLeft, 0);
  // The loop never offers it; a board that sent it anyway is refused.
  assert.equal(q.turn("Q-02", "T-8", 1, { yield: propose }), false);
  assert.equal(q.jobById("J-1")!.agent!.error, "It needed more than 8 steps.");
});

test("an answer the loop marks failed ends the job as an error on the main line, and a part's is read as a part that could not finish", () => {
  const q = testQueue();
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: spawn("a", "b") });
  q.claim("Q-02");
  q.turn("Q-02", "T-2", 1, { yield: { kind: "final", answer: "Could not get an answer from the model: busy.", failed: true } });
  q.claim("Q-02");
  q.turn("Q-02", "T-3", 1, { yield: final("B found it.") });
  const merge = q.claim("Q-02");
  assert.deepEqual(merge.agent!.children!.map((child) => child.answer), ["Could not finish: Could not get an answer from the model: busy.", "B found it."]);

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

test("every agent step goes to the least loaded board other than the orchestrator, and the orchestrator takes one only when no other board is free", () => {
  const q = testQueue();
  q.elect("Q-01");
  for (const worker of ["Q-01", "Q-02", "Q-03"]) q.claim(worker);
  q.submit();
  q.submit();
  q.submit();
  // Load is what each board holds or is waiting to be handed.
  assert.deepEqual(["T-1", "T-2", "T-3"].map((id) => q.task(id)!.assignee), ["Q-02", "Q-03", "Q-02"]);
  assert.equal(q.claim("Q-01").task, null);

  // Q-02 died while Q-03 is free: the orchestrator leaves Q-02's steps to Q-03, which takes its own first.
  q.expire("Q-02");
  assert.equal(q.claim("Q-01").task, null);
  assert.equal(q.claim("Q-03").task!.id, "T-2");

  // Now every other board up is busy, so the orchestrator helps rather than leave a step waiting.
  assert.equal(q.claim("Q-01").task!.id, "T-1");

  // With no other board up, the orchestrator runs the step itself.
  const alone = testQueue();
  alone.elect("Q-01");
  alone.claim("Q-01");
  alone.submit();
  assert.equal(alone.task("T-1")!.assignee, null);
  assert.equal(alone.claim("Q-01").task!.id, "T-1");
});

test("a step released by a dead board goes to a free board, not to the orchestrator", () => {
  const q = testQueue();
  q.elect("Q-04");
  for (const worker of ["Q-04", "Q-01", "Q-02"]) q.claim(worker);
  q.submit();
  assert.equal(q.task("T-1")!.assignee, "Q-01");
  q.claim("Q-01");
  q.turn("Q-01", "T-1", 1);

  // Q-01 died holding it; the step is back in the queue for anyone, and Q-02 is up with nothing to do.
  q.expire("Q-01");
  assert.equal(q.task("T-1")!.status, "queued");
  assert.equal(q.task("T-1")!.assignee, null);
  assert.equal(q.claim("Q-04").task, null);
  const taken = q.claim("Q-02");
  assert.equal(taken.task!.id, "T-1");
  assert.equal(taken.task!.turns!.length, 1);
});

test("the orchestrator takes an agent step when the only other boards are leaving", () => {
  const q = testQueue();
  q.elect("Q-01");
  for (const worker of ["Q-01", "Q-02"]) q.claim(worker);
  q.queue.apply({ type: "leave", at: 0, worker: "Q-02" });
  q.submit();
  assert.equal(q.task("T-1")!.assignee, null);
  assert.equal(q.claim("Q-01").task!.id, "T-1");
});

test("a board that died unnoticed holds back the orchestrator only until its lease runs out", () => {
  const q = testQueue();
  q.elect("Q-01");
  for (const worker of ["Q-01", "Q-02"]) q.claim(worker);
  q.submit();
  assert.equal(q.task("T-1")!.assignee, "Q-02");
  // Q-02 went quiet, but the queue still has it up and free, so the orchestrator waits for it.
  assert.equal(q.claim("Q-01").task, null);
  // The orchestrator's lease check expires it, and the step is no longer left waiting.
  q.expire("Q-02");
  assert.equal(q.claim("Q-01").task!.id, "T-1");
});

test("a split finishes on the orchestrator and one or two boards, with the orchestrator only helping when they are busy", () => {
  for (const others of [["Q-02"], ["Q-02", "Q-03"]]) {
    const q = testQueue();
    q.elect("Q-01");
    for (const worker of ["Q-01", ...others]) q.claim(worker);
    q.submit();
    const first = q.claim("Q-02");
    q.turn("Q-02", first.task!.id, 1, { yield: spawn("a", "b", "c") });

    // Each round every board asks for work, the orchestrator first, then each finishes what it got.
    for (let round = 0; round < 10 && q.jobById("J-1")!.doneAt === null; round++) {
      const got: Array<[string, ClaimResult]> = [];
      for (const worker of ["Q-01", ...others]) {
        const claimed = q.claim(worker);
        if (!claimed.task) continue;
        // The orchestrator only gets a step when every other board already holds one.
        if (worker === "Q-01") assert.ok(others.every((id) => q.queue.state().tasks.some((task) => task.status === "claimed" && task.worker === id)), `round ${round}`);
        got.push([worker, claimed]);
      }
      for (const [worker, claimed] of got) {
        assert.equal(q.turn(worker, claimed.task!.id, 1, { run: claimed.task!.runs.length, yield: final(`answer from ${worker}`) }), true);
      }
    }
    const job = q.jobById("J-1")!;
    assert.notEqual(job.doneAt, null, `${others.length} other boards`);
    assert.equal(job.agent!.error ?? null, null);
    assert.equal(q.queue.save().tasks.filter((task) => task.job === "J-1" && task.kind === "agent").every((task) => task.status === "done"), true);
  }
});

// A finished job of the most turns a job can take, each as long as the queue keeps: four on the main
// line, then three parts and the continuation with nine each.
function longestJob(q: ReturnType<typeof testQueue>): void {
  q.submit({ prompt: "p".repeat(2000) });
  const long = { reply: "r".repeat(MAX_REPLY), observation: "o".repeat(MAX_OBSERVATION) };
  const step = (turns: number, last: Yield) => {
    const { task } = q.claim("Q-02");
    for (let n = 1; n <= turns; n++) assert.equal(q.turn("Q-02", task!.id, n, { rec: long, ...(n === turns && { yield: last }) }), true);
  };
  step(4, { kind: "spawn", children: ["a", "b", "c"].map((label) => ({ label: label.repeat(40), goal: "g".repeat(1000), tools: [] })) });
  for (let part = 0; part < 4; part++) step(9, final("a".repeat(MAX_ANSWER)));
}

test("the shared state says how many turns each agent step took, not what they were, so the ten kept 40-turn jobs stay small", () => {
  const q = testQueue();
  for (let n = 0; n < 10; n++) longestJob(q);
  const state = q.queue.state();
  assert.equal(state.jobs.filter((job) => job.doneAt !== null && job.agent?.turns === 40).length, 10);
  assert.ok(state.tasks.every((task) => !("turns" in task) && !("goal" in task) && !("answer" in task)));
  assert.deepEqual(state.tasks.filter((task) => task.job === "J-10").map((task) => "turnCount" in task && task.turnCount), [4, 9, 9, 9, 9]);
  // With the turns this would be about 2.9 MB, read by the gateway for every page's poll.
  const size = JSON.stringify(state).length;
  assert.ok(size < 150_000, `${size} bytes`);

  // The job's owner still reads every turn of it.
  const run = q.queue.agentJob("J-10")!;
  assert.deepEqual(run.steps.map((step) => step.turns!.length), [4, 9, 9, 9, 9]);
  assert.ok(run.steps.every((step) => step.turns!.every((turn) => turn.reply.length === MAX_REPLY && turn.observation!.length === MAX_OBSERVATION)));
  assert.deepEqual(run.steps.map((step) => step.goal?.length ?? 0), [0, 1000, 1000, 1000, 0]);
  assert.equal(run.steps.at(-1)!.answer, "a".repeat(MAX_ANSWER));
});

test("agentJob gives one agent job's whole run as a copy, without its tool handle, and nothing for any other job", () => {
  const q = testQueue();
  q.elect("Q-01");
  q.submit();
  q.claim("Q-02");
  q.turn("Q-02", "T-1", 1, { yield: propose });

  const run = q.queue.agentJob("J-1")!;
  assert.equal(run.job.agent!.prompt, "Summarise my Slack threads about the launch");
  assert.deepEqual(run.steps.map((step) => [step.id, step.kind, step.turns?.length]), [["T-1", "agent", 1], ["T-2", "gate", undefined], ["T-3", "agent", 0]]);
  assert.ok(run.steps.every((step) => !("cap" in step)));
  assert.deepEqual(run.actions.map((record) => [record.id, record.status]), [["A-1", "proposed"]]);

  // What it gave back is the caller's own: changing it changes nothing in the queue.
  const before = q.queue.agentJob("J-1");
  run.steps[0].turns!.push(rec(2, 1, "Q-02"));
  run.job.agent!.result = "Changed";
  run.actions[0].status = "done";
  assert.deepEqual(q.queue.agentJob("J-1"), before);

  q.job("Morning refresh", ["Fetch Slack"]);
  q.queue.apply({ type: "plan", at: 0, scenario: "business", prompt: "Go" });
  for (const id of ["J-2", "J-3", "J-99"]) assert.equal(q.queue.agentJob(id), null, id);
});
