import assert from "node:assert/strict";
import { test } from "node:test";
import { createQueue } from "./queue.ts";
import type { ClaimResult, Job, Task } from "./queue.ts";

// The queue only changes through commands, the way Raft feeds it. These helpers
// send one command each, with a clock the test sets.
function testQueue() {
  const queue = createQueue();
  let at = 0;
  const run = (type: string, fields: Record<string, unknown> = {}) => queue.apply({ type, at, ...fields });
  return {
    queue,
    tick: (ms: number) => (at += ms),
    job: (steps: string[], then?: string) => run("job", { name: "Morning refresh", steps, then }) as Job,
    plan: (scenario: string) => run("plan", { scenario, prompt: "Go" }) as Job,
    claim: (worker: string) => (run("claim", { worker }) as ClaimResult).task?.id ?? null,
    claimed: (worker: string) => (run("claim", { worker }) as ClaimResult),
    progress: (worker: string, task: string, progress: number) => run("progress", { worker, task, progress }) as boolean,
    complete: (worker: string, task: string) => run("complete", { worker, task }) as Task | null,
    expire: (worker: string) => run("expire", { worker }),
    leave: (worker: string) => run("leave", { worker }) as boolean,
    task: (id: string) => queue.state().tasks.find((task) => task.id === id)!,
  };
}

test("each step is claimed by one worker only", () => {
  const q = testQueue();
  q.job(["a", "b"]);

  assert.equal(q.claim("Q-01"), "T-1");
  assert.equal(q.claim("Q-02"), "T-2");
  assert.equal(q.claim("Q-03"), null);
});

test("only the claiming worker can complete a step", () => {
  const q = testQueue();
  q.job(["a"]);
  q.claim("Q-01");

  assert.equal(q.complete("Q-02", "T-1"), null);
  assert.equal(q.complete("Q-01", "T-1")?.status, "done");
  assert.equal(q.complete("Q-01", "T-1"), null);
});

test("the last step waits until the others are done", () => {
  const q = testQueue();
  q.job(["Fetch Jira", "Fetch Slack"], "Rank");

  assert.equal(q.claim("Q-01"), "T-1");
  assert.equal(q.claim("Q-02"), "T-2");
  assert.equal(q.claim("Q-03"), null);
  q.complete("Q-01", "T-1");
  assert.equal(q.claim("Q-03"), null);
  q.complete("Q-02", "T-2");
  assert.equal(q.claim("Q-03"), "T-3");
});

test("a step lost by a dead worker resumes from its last checkpoint on another", () => {
  const q = testQueue();
  q.job(["a"]);
  q.claim("Q-01");
  q.tick(1000);
  q.progress("Q-01", "T-1", 0.4);
  q.tick(2000);
  q.expire("Q-01");

  const { task } = q.claimed("Q-02");
  assert.equal(task?.progress, 0.4);
  assert.deepEqual(task?.lostBy, ["Q-01"]);
  // The lost run ends at the last time Q-01 was heard from, and the new one starts at 40%.
  // lostAt is when the orchestrator noticed, at the expire.
  assert.equal(task?.runs[0].lostAt, 3000);
  assert.deepEqual(task?.runs.map(({ worker, start, end, from, to, outcome }) => ({ worker, start, end, from, to, outcome })), [
    { worker: "Q-01", start: 0, end: 1000, from: 0, to: 0.4, outcome: "lost" },
    { worker: "Q-02", start: 3000, end: null, from: 0.4, to: 0.4, outcome: "running" },
  ]);
  assert.equal(q.progress("Q-01", "T-1", 0.9), false);
  assert.equal(q.complete("Q-01", "T-1"), null);
  assert.equal(q.complete("Q-02", "T-1")?.status, "done");
});

test("a worker that restarts under the same name gives up the step it held", () => {
  const q = testQueue();
  q.job(["a", "b"]);
  q.claim("Q-02");

  // Q-02 died and came back before anyone noticed, so it asks for work while still holding T-1.
  assert.equal(q.claim("Q-02"), "T-1");
  assert.deepEqual(q.task("T-1").lostBy, ["Q-02"]);
  assert.equal(q.claim("Q-01"), "T-2");
});

test("a removed worker finishes its step, then is told to leave", () => {
  const q = testQueue();
  q.job(["a", "b"]);
  q.claim("Q-01");
  q.claim("Q-02");
  q.leave("Q-01");

  assert.equal(q.queue.state().workers[0].leaving, true);
  assert.equal(q.complete("Q-01", "T-1")?.status, "done");
  assert.deepEqual(q.claimed("Q-01"), { task: null, leave: true });
  assert.deepEqual(q.queue.state().workers.map((worker) => worker.id), ["Q-02"]);
  assert.equal(q.task("T-2").status, "claimed");
});

test("two removals at once cannot take the last two working nodes", () => {
  const q = testQueue();
  q.claim("Q-01");
  q.claim("Q-02");

  assert.equal(q.leave("Q-01"), true);
  assert.equal(q.leave("Q-02"), false);
  assert.deepEqual(q.queue.state().workers.map((worker) => worker.leaving), [true, false]);
});

test("a finished job records how long it took and how many nodes ran it", () => {
  const q = testQueue();
  const job = q.job(["a", "b"], "c");
  q.claim("Q-01");
  q.claim("Q-02");
  q.tick(3000);
  q.complete("Q-01", "T-1");
  q.complete("Q-02", "T-2");
  q.claim("Q-02");
  q.tick(3000);
  q.complete("Q-02", "T-3");

  assert.deepEqual(q.queue.state().jobs.find((entry) => entry.id === job.id), { id: "J-1", name: "Morning refresh", queuedAt: 0, doneAt: 6000, nodes: 2 });
});

test("old done tasks and events are dropped, done counts are kept", () => {
  const q = testQueue();
  for (let n = 1; n <= 100; n++) {
    q.job([`step ${n}`]);
    q.complete("Q-01", q.claim("Q-01")!);
  }

  const { tasks, workers, events, jobs } = q.queue.state();
  assert.equal(tasks.length, 80);
  assert.equal(jobs.length, 30);
  assert.equal(workers[0].done, 100);
  assert.equal(events.length, 60);
  assert.match(events[0].text, /^J-100 done/);
});

test("a running plan keeps the steps its later stages read, however much other work finishes", () => {
  const q = testQueue();
  const drain = () => {
    for (let id = q.claim("Q-01"); id; id = q.claim("Q-01")) q.complete("Q-01", id);
  };
  // With no orchestrator elected, nobody can take the merge step, so J-1 stays unfinished after its first stage.
  q.plan("business");
  drain();
  q.plan("business");
  q.plan("business");
  for (let n = 1; n <= 100; n++) {
    q.job([`step ${n}`]);
    drain();
  }

  assert.equal(q.queue.state().jobs[0].doneAt, null);
  assert.equal(q.queue.state().tasks.filter((task) => task.job === "J-1" && task.status === "done").length, 4);
});

test("unfinished jobs are kept however many are queued", () => {
  const q = testQueue();
  for (let n = 1; n <= 35; n++) q.job([`step ${n}`]);

  assert.deepEqual(q.queue.state().jobs.map((job) => job.id), Array.from({ length: 35 }, (_, n) => `J-${n + 1}`));
});

test("reminders prune abandoned and long-expired entries, replace existing items, and enforce limits", () => {
  const queue = createQueue();
  const now = 1_000_000_000_000;
  const active = "a".repeat(64);
  const abandoned = "b".repeat(64);
  const expired = "c".repeat(64);
  const add = (sid: string, id: string, createdAt: number, dueAt: number) => queue.apply({
    type: "reminder-save",
    sid,
    reminder: { id, source: "teams", messageId: id, title: id, from: "Sam", url: "", dueAt, createdAt },
    at: now,
  });

  add(abandoned, "teams:abandoned", now - 181 * 24 * 60 * 60_000, now + 60_000);
  add(expired, "teams:expired", now - 10_000, now - 31 * 24 * 60 * 60_000);
  add(active, "teams:active", now, now + 60_000);
  assert.deepEqual(queue.reminders(abandoned), []);
  assert.deepEqual(queue.reminders(expired), []);
  assert.equal(queue.reminders(active).length, 1);

  for (let index = 0; index < 99; index++) add(active, `teams:${index}`, now, now + 60_000);
  assert.equal(queue.reminders(active).length, 100);
  assert.equal(add(active, "teams:over-limit", now, now + 60_000), false);
  assert.notEqual(add(active, "teams:0", now, now + 120_000), false, "updating an existing reminder is allowed at the limit");
  assert.equal(queue.reminders(active).length, 100);
});

test("reminder storage enforces a global limit across sessions", () => {
  const queue = createQueue();
  const saved = queue.save() as { reminders: Record<string, Array<{ id: string; createdAt: number; dueAt: number }>> };
  for (let session = 0; session < 100; session++) {
    const sid = session.toString(16).padStart(64, "0");
    saved.reminders[sid] = Array.from({ length: 100 }, (_, index) => ({ id: `teams:${session}:${index}`, createdAt: 1_000_000_000_000, dueAt: 1_000_000_060_000 }));
  }
  queue.load(saved);

  assert.equal(queue.apply({
    type: "reminder-save",
    sid: "f".repeat(64),
    at: 1_000_000_000_000,
    reminder: { id: "teams:new", source: "teams", messageId: "new", title: "new", from: "Sam", url: "", dueAt: 1_000_000_060_000, createdAt: 1_000_000_000_000 },
  }), false);
});

test("a saved copy loads into another queue unchanged", () => {
  const q = testQueue();
  q.job(["a", "b"]);
  q.claim("Q-01");
  const copy = createQueue();
  copy.load(q.queue.save());

  assert.deepEqual(copy.state(), q.queue.state());
});

test("a new cluster's first membership entry, which has no time, adds no event", () => {
  const queue = createQueue();
  queue.apply({ type: "config", members: ["Q-01", "Q-02"] });
  queue.apply({ type: "config", members: ["Q-01", "Q-02", "Q-03"], at: 5 });

  assert.deepEqual(queue.state().events, [{ at: 5, text: "Members are now Q-01, Q-02, Q-03" }]);
});

test("a request sent again after its orchestrator died gets the job it made the first time", () => {
  const q = testQueue();
  const first = q.queue.apply({ type: "plan", scenario: "student", prompt: "Go", requestId: "r-1", at: 0 }) as Job;
  const again = q.queue.apply({ type: "plan", scenario: "student", prompt: "Go", requestId: "r-1", at: 0 }) as Job;
  assert.equal(again.id, first.id);
  assert.equal(q.queue.state().jobs.length, 1);
  assert.notEqual((q.queue.apply({ type: "plan", scenario: "student", prompt: "Go", requestId: "r-2", at: 0 }) as Job).id, first.id);
});

test("a fetching refresh marks each step with its source and the asker, and the ranking step with neither", () => {
  const queue = createQueue();
  queue.apply({ type: "job", at: 0, name: "Morning refresh", steps: ["Fetch Jira tickets", "Fetch Slack messages"], then: "Rank today's list", fetch: { sources: ["jira", "slack"], asker: "handle-1" } });
  const claim = (worker: string) => (queue.apply({ type: "claim", at: 1, worker }) as ClaimResult).task!;

  // A board gets the asker with the step it claims, so it can fetch as that browser.
  assert.deepEqual([claim("Q-01"), claim("Q-02")].map((task) => [task.source, task.asker]), [["jira", "handle-1"], ["slack", "handle-1"]]);
  queue.apply({ type: "complete", at: 2, worker: "Q-01", task: "T-1", output: { summary: "Loaded 4 Jira tickets", short: "4 tickets", data: { source: "jira", count: 4 } } });
  queue.apply({ type: "complete", at: 3, worker: "Q-02", task: "T-2" });
  const rank = claim("Q-03");
  assert.equal(rank.source, undefined);
  assert.equal("asker" in rank, false);

  const tasks = queue.state().tasks;
  assert.equal(tasks.find((task) => task.id === "T-1")!.output!.summary, "Loaded 4 Jira tickets");
  // A fetch that came back without an output still says it finished.
  assert.equal(tasks.find((task) => task.id === "T-2")!.output!.summary, "Finished without a result");
  // Every open page reads the state, so the asker never appears in it.
  assert.ok(tasks.every((task) => !("asker" in task)));
});

test("a refresh nobody asked for fetches as nobody", () => {
  const queue = createQueue();
  queue.apply({ type: "job", at: 0, name: "Morning refresh", steps: ["Fetch Slack messages"], fetch: { sources: ["slack"], asker: null } });
  const { task } = queue.apply({ type: "claim", at: 1, worker: "Q-01" }) as ClaimResult;
  assert.equal(task!.source, "slack");
  assert.equal(task!.asker, null);
});

test("a refresh saved before boards fetched replays as it was: no sources, no askers, no outputs", () => {
  const queue = createQueue();
  queue.apply({ type: "job", at: 0, name: "Morning refresh", steps: ["Fetch Jira tickets"], then: "Rank today's list" });
  const { task } = queue.apply({ type: "claim", at: 1, worker: "Q-01" }) as ClaimResult;
  assert.deepEqual(Object.keys(task!).sort(), ["after", "id", "input", "job", "lostBy", "progress", "runs", "status", "worker"]);
  queue.apply({ type: "complete", at: 2, worker: "Q-01", task: "T-1", output: { summary: "ignored", short: "", data: null } });
  assert.equal(queue.state().tasks[0].output, undefined);
});

// A refresh whose boards rank the list: Q-01 is the orchestrator, and the fetches load `counts` items.
function rankingRefresh(counts: number[]) {
  const queue = createQueue();
  let at = 0;
  const run = (type: string, fields: Record<string, unknown> = {}) => queue.apply({ type, at: ++at, ...fields });
  run("noop", { term: 1, orchestrator: "Q-01" });
  const sources = counts.map((_, index) => ["jira", "slack", "github"][index]);
  const job = run("job", { name: "Morning refresh", steps: sources.map((source) => `Fetch ${source}`), then: "Rank today's list", fetch: { sources, asker: "handle-1" }, rank: true }) as Job;
  for (const worker of ["Q-01", "Q-02", "Q-03"]) run("claim", { worker });
  const claim = (worker: string) => (run("claim", { worker }) as ClaimResult).task;
  const complete = (worker: string, task: string, output?: unknown) => run("complete", { worker, task, ...(output !== undefined && { output }) });
  // The three claims above took the fetches (and nothing, past them); finish each with its count.
  const fetches = queue.state().tasks.filter((task) => task.source);
  fetches.forEach((task, index) => complete(task.worker!, task.id, { summary: "", short: "", data: { source: task.source!, count: counts[index] } }));
  const steps = () => queue.state().tasks.filter((task) => task.job === job.id);
  const ranks = () => steps().filter((task) => task.rank);
  return { queue, job, claim, complete, steps, ranks, done: () => queue.state().jobs.find((entry) => entry.id === job.id)!.doneAt !== null };
}

test("a short list is ranked by the refresh's one ranking step, on a board, with the asker", () => {
  const r = rankingRefresh([30, 40]);
  assert.deepEqual(r.ranks().map((task) => [task.input, task.rank, task.params]), [["Rank today's list", "batch", { from: 0, to: 70 }]]);
  const task = r.claim("Q-02")!;
  assert.equal(task.asker, "handle-1");
  r.complete("Q-02", task.id, { summary: "Ranked 70 items", short: "Ranked", data: { order: ["1", "0"] } });
  assert.ok(r.done());
});

test("a long list is split into batches across the boards, then merged by the orchestrator", () => {
  const r = rankingRefresh([150, 60, 40]);
  const batches = r.ranks();
  assert.deepEqual(batches.map((task) => [task.input, task.params]), [["Rank items 1–100", { from: 0, to: 100 }], ["Rank items 101–200", { from: 100, to: 200 }], ["Rank items 201–250", { from: 200, to: 250 }]]);
  // Each batch is handed to a board other than the orchestrator, in turn.
  assert.deepEqual(batches.map((task) => task.assignee), ["Q-02", "Q-03", "Q-02"]);
  assert.equal(r.done(), false);

  const order = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => String(to - 1 - index));
  for (const task of batches) {
    const { from, to } = task.params as { from: number; to: number };
    const claimed = r.claim(task.assignee!)!;
    r.complete(task.assignee!, claimed.id, { summary: "", short: "Ranked", data: { order: order(from, to) } });
  }
  const merge = r.ranks().find((task) => task.rank === "merge")!;
  assert.equal(merge.role, "orchestrator");
  // 33 leaders from each batch go to the model again.
  assert.equal((merge.params as { leaders: string[] }).leaders.length, 99);
  assert.equal(r.claim("Q-02"), null);
  const claimed = r.claim("Q-01")!;
  assert.equal(claimed.id, merge.id);
  assert.equal(r.done(), false);
  r.complete("Q-01", claimed.id, { summary: "", short: "Ranked", data: { order: [] } });
  assert.ok(r.done());
});

test("a batch that could not rank leaves the merge nothing to merge", () => {
  const r = rankingRefresh([120]);
  for (const task of r.ranks()) {
    const claimed = r.claim(task.assignee!)!;
    r.complete(task.assignee!, claimed.id, { summary: "Not ranked: the model failed", short: "Not ranked", data: claimed.params && (claimed.params as { from: number }).from === 0 ? null : { order: ["100"] } });
  }
  assert.deepEqual(r.ranks().find((task) => task.rank === "merge")!.params, { orders: null });
});

test("a running refresh keeps its finished fetches while many other steps finish, so its ranking can still be planned", () => {
  const queue = createQueue();
  let at = 0;
  const run = (type: string, fields: Record<string, unknown> = {}) => queue.apply({ type, at: ++at, ...fields });
  run("job", { name: "Morning refresh", steps: ["Fetch jira", "Fetch slack"], then: "Rank today's list", fetch: { sources: ["jira", "slack"], asker: "handle-1" }, rank: true });
  const jira = (run("claim", { worker: "Q-01" }) as ClaimResult).task!;
  run("complete", { worker: "Q-01", task: jira.id, output: { summary: "", short: "", data: { source: "jira", count: 150 } } });
  // 90 one-step jobs finish while Slack is still loading.
  const slack = (run("claim", { worker: "Q-02" }) as ClaimResult).task!;
  for (let index = 0; index < 90; index++) {
    run("job", { name: "Other", steps: ["x"] });
    const task = (run("claim", { worker: "Q-03" }) as ClaimResult).task!;
    run("complete", { worker: "Q-03", task: task.id });
  }
  run("complete", { worker: "Q-02", task: slack.id, output: { summary: "", short: "", data: { source: "slack", count: 0 } } });
  assert.deepEqual(queue.state().tasks.filter((task) => task.rank).map((task) => task.params), [{ from: 0, to: 100 }, { from: 100, to: 150 }]);
});
