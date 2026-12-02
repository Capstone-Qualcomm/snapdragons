import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { ActionRecord, AgentCommand, TurnRec, Yield } from "./agent.ts";
import { createQueue } from "./queue.ts";
import type { ClaimResult, Job } from "./queue.ts";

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
