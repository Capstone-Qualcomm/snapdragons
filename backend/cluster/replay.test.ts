import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createQueue } from "./queue.ts";
import type { Command } from "./raft.ts";
import { runSkill } from "./scenarios/index.ts";

// A board that restarts replays the part of its log no snapshot holds yet. A log written before agent
// jobs must replay to the same queue, with every job and step under the id it had, or the claims and
// completes saved after it name the wrong ones.

const item = (source: string, n: number) => ({ source, id: `${source}-${n}`, title: `${source} item ${n}`, context: "open", details: `details of ${source} ${n}` });
// Two Jira items, 31 GitHub ones (two boards' worth) and a Slack one, as the gateway sent a "mywork" question.
const ITEMS = [item("jira", 1), item("jira", 2), ...Array.from({ length: 31 }, (_, n) => item("github", n + 1)), item("slack", 1)];
const REFRESH = { type: "job", name: "Morning refresh", steps: ["Fetch Jira", "Fetch Slack", "Fetch GitHub", "Fetch Outlook", "Fetch Teams"], then: "Rank the day", fetch: { sources: ["jira", "slack", "github", "outlook", "teams"], asker: "11111111-2222-3333-4444-555555555555" } };

// The log as origin/main's gateway and boards wrote it (commit 0646788): a refresh, a "mywork" question
// carried through both its stages, then an "ask" plan and a refresh, the plan stopped by its id.
// Each board's step is a claim, a beat, a beat whose NaN progress the log saved as null, and a complete.
function oldLog(): Command[] {
  let clock = 1_000_000;
  const log: Command[] = [{ type: "config", members: ["Q-01", "Q-02", "Q-03"] }];
  const add = (command: Command) => log.push({ ...command, at: (clock += 100) });
  const loaded = (source: string) => ({ summary: "Loaded 3", short: "3", data: { source, count: 3 } });
  const read = (label: string) => ({ summary: `Read ${label}`, short: "2 findings", data: { label, bullets: [`${label} first`, `${label} second`] } });
  const work = (worker: string, task: string, output?: unknown) => {
    add({ type: "claim", worker });
    add({ type: "progress", worker, task, progress: 0.4, found: { pages: [["seen"]] }, partial: { read: 1 } });
    add({ type: "progress", worker, task, progress: null });
    add({ type: "complete", worker, task, ...(output !== undefined && { output }) });
  };
  const idle = (...workers: string[]) => workers.forEach((worker) => add({ type: "claim", worker }));

  add({ type: "noop", term: 1, orchestrator: "Q-01" });
  idle("Q-01", "Q-02", "Q-03");
  add({ ...REFRESH, requestId: "req-1" });
  add({ type: "plan", scenario: "mywork", prompt: "What do I need to do today?", pace: 1, context: ITEMS, requestId: "req-2" });
  work("Q-02", "T-7", read("Jira"));
  work("Q-03", "T-8", read("GitHub 1"));
  work("Q-01", "T-1", loaded("jira"));
  work("Q-02", "T-9", read("GitHub 2"));
  work("Q-03", "T-10", read("Slack"));
  work("Q-01", "T-2", loaded("slack"));
  work("Q-02", "T-3", loaded("github"));
  work("Q-03", "T-4", loaded("outlook"));
  work("Q-01", "T-5", loaded("teams"));
  work("Q-02", "T-6");
  idle("Q-03");
  work("Q-01", "T-11", { summary: "Answer", short: "Answer", data: { headline: "Two things today", stats: [], sections: [{ title: "Answer", kind: "text", body: "Do it." }] } });
  idle("Q-02", "Q-03", "Q-01");
  add({ type: "plan", scenario: "ask", prompt: "Plan a team offsite", pace: 1, requestId: "req-3" });
  add({ ...REFRESH, requestId: "req-4" });
  idle("Q-02");
  add({ type: "cancel", job: "J-3" });
  add({ type: "cancel", job: "J-4" });
  add({ type: "complete", worker: "Q-02", task: "T-13", output: { summary: "Loaded 1", short: "1", data: null } });
  add({ type: "expire", worker: "Q-03" });
  work("Q-02", "T-14", loaded("slack"));
  work("Q-03", "T-15", loaded("github"));
  work("Q-01", "T-16", loaded("outlook"));
  work("Q-02", "T-17", loaded("teams"));
  work("Q-03", "T-18");
  idle("Q-01", "Q-02", "Q-03", "Q-01");
  return log;
}

// What each command came to: a job's or a step's id, a claim's step id (or null), or the plain answer.
const answer = (result: any) => (result && typeof result === "object" ? ("task" in result ? result.task?.id ?? null : result.id) : result ?? null);

test("a log from before agent jobs, a retired scenario's question in it, replays to the queue it made then", () => {
  const queue = createQueue();
  // As a restarting board reads it: from JSON.
  const answers = oldLog().map((command) => answer(queue.apply(JSON.parse(JSON.stringify(command)))));

  // Everything below is what origin/main's createQueue (0646788) gives for this same log, run from
  // `git show origin/main:backend/cluster/queue.ts` and the files it imports.
  const beat = (task: string) => [task, true, true, task];
  assert.deepEqual(answers, [
    null, null, null, null, null, "J-1", "J-2",
    ...["T-7", "T-8", "T-1", "T-9", "T-10", "T-2", "T-3", "T-4", "T-5", "T-6"].flatMap(beat),
    null, ...beat("T-11"), null, null, null,
    "J-3", "J-4", "T-13", "J-3", null, "T-13", null,
    ...["T-14", "T-15", "T-16", "T-17", "T-18"].flatMap(beat),
    null, null, null, null,
  ]);
  const saved = queue.save();
  assert.deepEqual([saved.nextJob, saved.nextTask], [5, 19]);
  assert.deepEqual(saved.jobs.map((job) => [job.id, job.name, job.doneAt, job.plan?.scenario ?? null, job.plan?.stage ?? null, job.plan?.error ?? null]), [
    ["J-1", "Morning refresh", 1_004_600, null, null, null],
    ["J-2", "Your work, answered by the boards", 1_005_100, "mywork", 1, null],
    ["J-3", "Your own job, live", 1_005_800, "ask", 0, "Stopped before it finished."],
    ["J-4", "Morning refresh", 1_008_100, null, null, null],
  ]);
  assert.deepEqual(saved.tasks.map((task) => [task.id, task.job, task.status, task.worker, task.skill ?? task.source ?? null]), [
    ["T-1", "J-1", "done", "Q-01", "jira"], ["T-2", "J-1", "done", "Q-01", "slack"], ["T-3", "J-1", "done", "Q-02", "github"],
    ["T-4", "J-1", "done", "Q-03", "outlook"], ["T-5", "J-1", "done", "Q-01", "teams"], ["T-6", "J-1", "done", "Q-02", null],
    ["T-7", "J-2", "done", "Q-02", "read"], ["T-8", "J-2", "done", "Q-03", "read"], ["T-9", "J-2", "done", "Q-02", "read"],
    ["T-10", "J-2", "done", "Q-03", "read"], ["T-11", "J-2", "done", "Q-01", "combine"],
    ["T-13", "J-4", "done", "Q-02", "jira"], ["T-14", "J-4", "done", "Q-02", "slack"], ["T-15", "J-4", "done", "Q-03", "github"],
    ["T-16", "J-4", "done", "Q-01", "outlook"], ["T-17", "J-4", "done", "Q-02", "teams"], ["T-18", "J-4", "done", "Q-03", null],
  ]);
  // The question was the person's own, and the events are shown to everyone.
  assert.ok(saved.events.some((event) => event.text === "Q-01 got a private job"));
  // And the whole queue, every field of every step, run and event, as main's came out. What agent
  // jobs added (no writes proposed yet) was not in it.
  const { actions, nextAction, ...rest } = saved;
  assert.deepEqual([actions, nextAction], [[], 1]);
  assert.equal(createHash("sha256").update(JSON.stringify(rest)).digest("hex"), "0f0e2181d0ce9abb200e5b4f68f31cbbc9b84f93c9b1cbcbbdc4c8ee44b225fb");
});

test("a retired scenario's step has no skill, so a board that takes one finishes it as failed", () => {
  assert.throws(() => runSkill("mywork", "read", { prompt: "p", label: "Jira", items: [] }), /No skill read in scenario mywork/);
});
