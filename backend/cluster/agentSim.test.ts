import { test } from "node:test";
import { MAX_ANSWER, MAX_ARGS, MAX_OBSERVATION, MAX_REPLY } from "./agent.ts";
import type { ActionRecord, AgentContext, LoopDeps, ToolSpec, TurnRec } from "./agent.ts";
import { Gone, runStep } from "./agentLoop.ts";
import type { Message } from "./llm.ts";
import { createQueue } from "./queue.ts";
import type { ClaimResult, Data, Task } from "./queue.ts";
import type { Command } from "./raft.ts";

// A seeded simulation of a small cluster running agent jobs, checked against the runtime's rules.
//
// What is simulated: one to twelve agent jobs on a cluster of three to five boards. The queue is the
// real one, twice over: the leader applies each command as sent, and a follower applies the same
// command after a trip through JSON, as the other nodes would read it from the log. Each board runs a
// claim loop and the real runStep on every step it claims. Only the outside world is fake: the model,
// the person's apps, the people who approve writes, the gateways that run them, and the network.
//
// What is random, all drawn from one seeded generator, so a seed always replays the same run:
// - the order things happen in. Every call a board makes (claim, model, tool, manifest, turn) waits
//   until all live boards are waiting, then one call is picked to finish and the clock moves on;
// - the model's replies: mostly sensible, sometimes empty, garbled, oversized or asking for something
//   the step may not do (MODEL), and the apps' results, failures and lost access (toolResult);
// - what people and gateways do with a proposed write (PERSON, GATEWAY);
// - faults (FAULTS): boards dying and restarting, commands lost, repeated, delayed or forged, clock
//   jumps, elections. Each is switched on in about half the seeds (SIM_FAULTS=all: every seed; off: none).
// After the fault phase the run drains, with every board alive, until every job has ended.
//
// What is checked, after every command (the numbers mark the checks below):
// 1. A finished job has exactly one outcome and nothing left to run, and no job is ended by the queue
//    refusing what the loop's own checks let through (the "agree" checks).
// 2. A step's turns come only from the board that holds it, in order, within its budget.
// 3. Each turn is kept exactly once, and the job's counts of turns and steps match what it holds.
// 4. A write only moves forward, runs at most once, and only with the arguments its owner approved.
// 5. The follower, and a queue reloaded from a save, hold exactly what the leader holds.
// 6. Replies, results, answers, labels, goals and arguments stay within their size caps.
// 7. Nothing gets stuck: when nothing can move, a sweep is due.
// 8. The shared state never shows a tool handle or a step's private fields.
// A broken rule fails the test with the seed and the last events: SIM_SEED=123 replays one seed.

const SEEDS = Number(process.env.SIM_SEEDS ?? 300);
// SIM_FAULTS=off runs a clean cluster (only the model is sloppy); SIM_FAULTS=all turns every fault on in every seed.
type Profile = "on" | "off" | "all";
const PROFILE = (process.env.SIM_FAULTS ?? "on") as Profile;
const LEASE = 2000;
const FAULT_STEPS = 600;
const MAX_STEPS = 20_000;

// Per scheduler step (or per call, for the delivery faults), once a seed has switched the fault on.
// Each fault is on in about half the seeds, so runs differ in kind as well as in timing.
const FAULTS = {
  kill: 0.02, // a board loses power mid-step; its in-flight command may or may not have landed
  reboot: 0.01, // a board restarts at once mid-commit, and its last turn lands after it has claimed again
  falseExpire: 0.005, // the leader expires a board that is alive but was slow to report
  lostAnswer: 0.04, // per call: the command is applied but the board never hears back, so it retries
  dropped: 0.03, // per call: the command never reaches the leader, so the board retries
  duplicate: 0.03, // per turn: the log delivers the same turn twice
  stale: 0.02, // an old turn is delivered again, possibly after its step was reassigned
  heartbeat: 0.08, // a heartbeat lands; false means the step was taken back and the board drops it
  cancel: 0.003, // the person stops a job
  clockJump: 0.002, // the clock jumps by up to 20 minutes, past most deadlines
  dayJump: 0.001, // nobody touches the cluster for a day
  malformed: 0.02, // a hand-made or garbled command
  rogue: 0.004, // a broken board sends a fenced turn its loop would never send
  election: 0.002, // a new orchestrator is elected
};
type Fault = keyof typeof FAULTS;

// The model: mostly well-formed replies, with these rates of sloppiness and failure.
const MODEL = { transient: 0.03, fatal: 0.003, empty: 0.03, garbage: 0.04, fence: 0.1, prose: 0.08, sloppy: 0.1, apps: 0.1, spawn: 0.12, propose: 0.15 };
// What a person does with a proposal, and what the gateway that runs an approved one does.
const PERSON = { approve: 0.6, reject: 0.25 }; // otherwise never answers
// unknown: the app took the write and no clear answer came back, so the gateway ends it with ok null.
const GATEWAY = { ok: 0.5, fail: 0.15, unknown: 0.1, hang: 0.1, race: 0.1 }; // otherwise a late "no" before it begins

// Refusals that end a job, which a board's loop should never trigger: its checks are meant to match the queue's.
const REFUSALS: Array<[string, RegExp]> = [["agree-args", /too long to show/], ["agree-split", /too few turns left to split/], ["agree-propose", /no turns left to carry on/], ["agree-steps", /needed more than/], ["agree-child", /more than read and answer/], ["agree-tool", /which it was not given/]];

// Seeds that once broke a rule, kept as regression cases: each must now run clean. A fix can change a
// run before it reaches the old fault (26 no longer gets that far), so 143 is kept too: without the fix,
// it still breaks the same rule.
const REGRESSIONS: Array<{ seed: number; profile: Profile; found: string }> = [
  { seed: 26, profile: "on", found: "agree-args: a proposal whose arguments were too long for the queue ended the job instead of getting a repair turn" },
  { seed: 143, profile: "on", found: "agree-args, as for seed 26" },
  { seed: 20075, profile: "off", found: "agree-split: a split the job had too few turns left for ended the job instead of getting a repair turn" },
];

const MANIFEST: ToolSpec[] = [
  { name: "mail.search", source: "mail", write: false, description: "Search mail", params: { query: { type: "string", description: "Words" }, limit: { type: "number", description: "How many" } }, required: ["query"] },
  { name: "cal.events", source: "cal", write: false, description: "List events", params: { day: { type: "string", description: "Which day", enum: ["today", "tomorrow"] } }, required: [] },
  { name: "docs.read", source: "docs", write: false, description: "Read a doc", params: { id: { type: "string", description: "Doc id" } }, required: ["id"] },
  { name: "mail.send", source: "mail", write: true, description: "Send mail", params: { to: { type: "string", description: "To" }, body: { type: "string", description: "Body" } }, required: ["to", "body"] },
  { name: "cal.create", source: "cal", write: true, description: "Add an event", params: { title: { type: "string", description: "Title" }, urgent: { type: "boolean", description: "Urgent" } }, required: ["title"] },
];
const TERMINAL: ActionRecord["status"][] = ["rejected", "done", "failed", "uncertain"];
const EDGES: Record<string, string[]> = { proposed: ["approved", "rejected"], approved: ["executing", "rejected"], executing: ["done", "failed", "uncertain"] };

// ---- Randomness.

function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return Object.assign(next, { int, chance: (p: number) => next() < p, pick: <T>(xs: T[]): T => xs[int(xs.length)], text: (n: number) => "lorem ipsum ".repeat(Math.ceil(n / 12)).slice(0, n) });
}
type Rng = ReturnType<typeof prng>;

// ---- The model and the person's apps.

function argsFor(r: Rng, tool: ToolSpec) {
  const value = (name: string) => { const p = tool.params[name]; const one = p.enum ? r.pick(p.enum) : p.type === "number" ? r.int(20) : p.type === "boolean" ? r.chance(0.5) : r.text(5 + r.int(30)); return p.type === "strings" ? [one] : one; };
  return Object.fromEntries(Object.keys(tool.params).filter((name) => tool.required.includes(name) || r.chance(0.3)).map((name) => [name, value(name)]));
}

function toolAction(r: Rng, reads: ToolSpec[]) {
  if (!reads.length || r.chance(MODEL.sloppy)) return r.pick([{ type: "tool", tool: "web.search", args: {} }, { type: "tool", tool: "mail.search", args: { query: 5 } }, { type: "tool", tool: "docs.read", args: { id: "x", page: 2 } }, { type: "tool", tool: "mail.send", args: { to: "a", body: "b" } }]);
  const tool = r.pick(reads);
  return { type: "tool", tool: tool.name, args: argsFor(r, tool) };
}

function appsAction(r: Rng, reads: ToolSpec[], writes: ToolSpec[]) {
  const apps = [...new Set([...reads, ...writes].map((tool) => tool.source))];
  if (!apps.length || r.chance(MODEL.sloppy)) return r.pick([{ type: "apps", apps: [] }, { type: "apps", apps: ["web"] }, { type: "apps", apps: "mail" }]);
  return { type: "apps", apps: [r.pick(apps)] };
}

function spawnAction(r: Rng, reads: ToolSpec[]) {
  const tasks = Array.from({ length: 1 + r.int(7) }, (_, i) => ({ label: `Part ${i + 1}`, goal: `Find part ${i + 1} of it.`, ...(r.chance(0.5) && reads.length && { tools: [r.pick(reads).name] }) }));
  if (r.chance(MODEL.sloppy)) tasks[0] = r.pick([{ label: "", goal: "x" }, { label: r.text(60), goal: "x" }, { label: "Write", goal: "x", tools: ["mail.send"] }]);
  return { type: "spawn", tasks };
}

function proposeAction(r: Rng, writes: ToolSpec[], reads: ToolSpec[]) {
  const tool = r.pick(writes);
  if (r.chance(MODEL.sloppy)) return r.pick([{ type: "propose", tool: reads[0]?.name ?? "web.search", args: {}, why: "x" }, { type: "propose", tool: "mail.send", args: { to: "a", body: r.text(9000) }, why: "Too long" }, { type: "propose", tool: tool.name, args: argsFor(r, tool) }]);
  return { type: "propose", tool: tool.name, args: argsFor(r, tool), why: "The person asked for this." };
}

function finalAction(r: Rng) {
  const answer = r.chance(MODEL.sloppy) ? r.pick(["", "   ", { summary: "an object", items: [1, 2] }]) : r.chance(0.1) ? r.text(3500 + r.int(3000)) : r.text(20 + r.int(400));
  return { type: "final", answer };
}

// A pure function of the PRNG and what the step has seen: more likely to answer the longer the step runs.
function modelReply(r: Rng, ctx: AgentContext, turnsInStep: number, lastTurn: boolean): string {
  if (r.chance(MODEL.transient)) throw new Error(r.pick(["fetch failed", "HTTP 503 from the model"]));
  if (r.chance(MODEL.fatal)) throw new Error("The prompt was blocked.");
  if (r.chance(MODEL.empty)) return r.pick(["", "  "]);
  if (r.chance(MODEL.garbage)) return r.pick(["Let me look at the mail first.", '{"thought": "cut off', "[1, 2]", '{"thought": "x", "action": "tool"}', '{"action": {"type": "dance"}}']);
  const reads = MANIFEST.filter((tool) => !tool.write && ctx.tools.includes(tool.name));
  const writes = MANIFEST.filter((tool) => tool.write && ctx.tools.includes(tool.name));
  const pFinal = lastTurn ? 0.9 : ctx.children || ctx.decision ? 0.6 : Math.min(0.8, 0.1 + 0.08 * turnsInStep);
  const action = r.chance(pFinal) ? finalAction(r) : r.chance(MODEL.apps) ? appsAction(r, reads, ctx.child ? [] : writes) : r.chance(MODEL.spawn) ? spawnAction(r, reads) : writes.length && r.chance(MODEL.propose) ? proposeAction(r, writes, reads) : toolAction(r, reads);
  const json = JSON.stringify({ thought: "Next.", action });
  return r.chance(MODEL.fence) ? `\`\`\`json\n${json}\n\`\`\`` : r.chance(MODEL.prose) ? `Here is my next action:\n${json}\nThanks.` : json;
}

function toolResult(r: Rng): { ok: boolean; text: string } {
  if (r.chance(0.05)) throw new Error("fetch failed");
  if (r.chance(0.01)) throw new Error("The tool crashed.");
  if (r.chance(0.003)) throw new Gone("access ended");
  const size = r.chance(0.05) ? 4000 + r.int(5000) : r.chance(0.15) ? 1000 + r.int(3000) : 20 + r.int(300);
  return { ok: !r.chance(0.1), text: r.text(size) };
}

// Errors grouped for the outcome counters.
function errorKind(error: string): string {
  const kinds: Array<[RegExp, string]> = [
    [/Stopped before/, "cancelled"],
    [/minute limit|second limit/, "deadline"],
    [/used all/, "job turns used up"],
    [/too few turns left to split/, "split: too few turns"],
    [/needed more than/, "too many steps"],
    [/no turns left to carry on/, "propose: no turns left"],
    [/^Ran out of turns\. So far/, "step ran out of turns, with findings"],
    [/^Ran out of turns/, "step ran out of turns"],
    [/valid next step[^]*\nSo far/, "bad replies, with findings"],
    [/valid next step/, "bad replies"],
    [/answer from the model/, "model call failed"],
    [/can no longer use your apps/, "access gone"],
    [/could not be listed/, "manifest unreachable"],
    [/more than read and answer/, "rogue: child yield"],
    [/too long to show/, "proposal args too long"],
    [/which it was not given/, "rogue: bad proposal"],
  ];
  return kinds.find(([pattern]) => pattern.test(error))?.[1] ?? `other: ${error.slice(0, 40)}`;
}

// ---- One run.

type Op = { kind: string; idle?: boolean; signal?: AbortSignal; fire: () => void; lose: () => void };
type Board = { id: string; alive: boolean; gen: number; op: Op | null; step: { ctrl: AbortController; task: string } | null };
type Fate = { person: "approve" | "reject" | "never"; gateway: string; stage: number; attempt?: string };
export type Stats = { runs: number; faults: Record<string, number>; yields: Record<string, number>; outcomes: Record<string, number> };

export async function simulate(seed: number, stats: Stats, profile: Profile = PROFILE): Promise<void> {
  const r = prng(seed);
  const leader = createQueue();
  const follower = createQueue();
  const on = Object.fromEntries(Object.keys(FAULTS).map((name) => [name, profile !== "off" && (profile === "all" || r.chance(0.5))])) as Record<Fault, boolean>;
  const fired = new Set<string>();
  const fault = (name: Fault) => on[name] && r.chance(FAULTS[name]) && (fired.add(name), true);
  const boards: Board[] = Array.from({ length: 3 + r.int(3) }, (_, i) => ({ id: `B${i + 1}`, alive: true, gen: 0, op: null, step: null }));
  const trace: string[] = [];
  const caps: string[] = [];
  const sentTurns: Command[] = [];
  const delayed: Command[] = [];
  let rebooting = false;
  const lastSeen = new Map<string, number>();
  const fates = new Map<string, Fate>();
  const writes = new Map<string, number>();
  const ownerSaidYes = new Set<string>();
  const prevTurns = new Map<string, string[]>();
  const rogueSteps = new Set<string>();
  const prevActions = new Map<string, { status: string; args: string; outcome?: string }>();
  let clock = 1_000_000;
  let term = 1;

  const note = (text: string) => { trace.push(`${clock} ${text}`); if (trace.length > 80) trace.shift(); };
  // Kept as well as thrown: a throw inside a board's call would only look like a failed call to runStep, which retries.
  let failure: Error | null = null;
  function violate(id: string, message: string): never {
    throw (failure ??= new Error(`Invariant "${id}" broken with SIM_SEED=${seed}: ${message}\nLast events:\n  ${trace.join("\n  ")}`));
  }
  const expect = (ok: boolean, id: string, message: () => string) => ok || violate(id, message());

  // Sends a command through the log: the leader applies it as sent, the follower as JSON, and then the invariants run.
  function apply(command: Command): unknown {
    const sent: Command = { ...command, at: clock };
    const wire = JSON.stringify(sent);
    let result: unknown;
    try {
      result = leader.apply(sent);
      follower.apply(JSON.parse(wire));
    } catch (cause) {
      violate("no-throw", `apply threw ${(cause as Error).stack} for ${wire.slice(0, 300)}`);
    }
    note(`${wire.slice(0, 140)} -> ${JSON.stringify(result ?? null).slice(0, 60)}`);
    if (typeof sent.worker === "string") lastSeen.set(sent.worker, clock);
    checkAll();
    return result;
  }

  // ---- Invariants.

  // 2, 3, 6: a step's turns are numbered 1..k from the claims that held it, in claim order, within budget and caps, and only grow.
  function checkSteps(d: Data): void {
    for (const t of d.tasks.filter((task) => task.kind === "agent")) {
      const turns = t.turns!;
      turns.forEach((turn, i) => {
        expect(turn.n === i + 1 && (i === 0 || turn.run >= turns[i - 1].run), "fence", () => `${t.id} turns out of order: ${turns.map((x) => `${x.n}/${x.run}`)}`);
        expect(turn.run >= 1 && turn.run <= t.runs.length && t.runs[turn.run - 1].worker === turn.worker, "fence", () => `${t.id} turn ${turn.n} from run ${turn.run} by ${turn.worker} matches no claim`);
        expect(turn.reply.length <= MAX_REPLY && (turn.observation ?? "").length <= MAX_OBSERVATION, "limits", () => `${t.id} turn ${turn.n} over a size cap`);
      });
      const before = prevTurns.get(t.id) ?? [];
      expect(before.every((sha, i) => turns[i]?.sha === sha), "exactly-once", () => `${t.id} lost or rewrote a stored turn`);
      for (const turn of turns.slice(before.length)) {
        expect(turn.run === t.runs.length, "fence", () => `${t.id} stored turn ${turn.n} from run ${turn.run} after run ${t.runs.length} began`);
        stats.yields[turn.kind] = (stats.yields[turn.kind] ?? 0) + 1;
      }
      prevTurns.set(t.id, turns.map((turn) => turn.sha));
      // Only a broken board fills the budget without answering; the next claim then gets one turn to answer in.
      const answering = turns.length === t.budget! + 1 && turns.at(-1)!.kind === "final" && rogueSteps.has(t.id);
      expect(turns.length <= t.budget! || answering, "step-budget", () => `${t.id} took ${turns.length} turns on a budget of ${t.budget}`);
      expect((t.answer ?? "").length <= MAX_ANSWER && (t.label ?? "").length <= 40 && (t.goal ?? "").length <= 1000, "limits", () => `${t.id} answer, label or goal over its cap`);
      expect(!t.child || !turns.some((turn) => turn.kind === "propose" || turn.kind === "spawn"), "writes", () => `child ${t.id} stored a ${turns.at(-1)!.kind}`);
    }
  }

  // 1, 3, 6: a job's counters match its steps while it runs; a finished one has exactly one outcome and nothing left to run.
  function checkJobs(d: Data): void {
    for (const job of d.jobs.filter((entry) => entry.agent)) {
      const a = job.agent!;
      const steps = d.tasks.filter((task) => task.job === job.id);
      const agentSteps = steps.filter((task) => task.kind === "agent");
      const actions = d.actions.filter((record) => record.job === job.id);
      // Steps a broken board filled each took one answering turn past their budget (checked in checkSteps).
      const answered = agentSteps.filter((task) => task.turns!.length > task.budget!).length;
      expect(a.turns <= a.limits.turns + answered && a.steps <= a.limits.steps, "job-limits", () => `${job.id} used ${a.turns}/${a.limits.turns} turns, ${a.steps}/${a.limits.steps} steps`);
      expect(steps.every((task) => task.after.length <= a.limits.fanout), "job-limits", () => `${job.id} split wider than ${a.limits.fanout}`);
      if (job.doneAt === null) {
        expect(a.result === null && a.error === undefined, "termination", () => `${job.id} has an outcome but no doneAt`);
        expect(agentSteps.reduce((sum, task) => sum + task.turns!.length, 0) === a.turns, "exactly-once", () => `${job.id} counts ${a.turns} turns but stores ${agentSteps.map((t) => t.turns!.length)}`);
        expect(agentSteps.length === a.steps, "exactly-once", () => `${job.id} counts ${a.steps} steps but has ${agentSteps.length}`);
        const gates = steps.filter((task) => task.kind === "gate");
        const proposers = agentSteps.filter((task) => task.status === "done" && task.turns!.at(-1)?.kind === "propose");
        expect(gates.length === actions.length && proposers.length === actions.length && actions.every((record) => gates.some((gate) => gate.id === record.gate)), "exactly-once", () => `${job.id} has ${gates.length} gates, ${proposers.length} proposals, ${actions.length} actions`);
      } else {
        expect((a.result !== null) !== (a.error !== undefined), "termination", () => `${job.id} finished with result=${a.result !== null} error=${a.error !== undefined}`);
        expect((a.result ?? a.error ?? "").length <= MAX_ANSWER, "limits", () => `${job.id} outcome over MAX_ANSWER`);
        expect(steps.every((task) => task.status === "done"), "termination", () => `${job.id} finished with steps ${steps.filter((t) => t.status !== "done").map((t) => `${t.id}:${t.status}`)}`);
        expect(actions.every((record) => record.status !== "proposed" && record.status !== "approved"), "writes", () => `${job.id} finished with a write still waiting`);
      }
    }
  }

  // 4, 6: a write only moves along proposed → approved → executing → done|failed|uncertain (uncertain from the
  // gateway's end when no clear answer came back, or from the sweep when none came at all), or to rejected,
  // and its arguments never change. Once settled it never changes again.
  function checkActions(d: Data): void {
    for (const record of d.actions) {
      const prev = prevActions.get(record.id);
      const args = JSON.stringify(record.args);
      expect(prev ? prev.status === record.status || EDGES[prev.status]?.includes(record.status) : record.status === "proposed", "writes", () => `${record.id} went ${prev?.status ?? "(new)"} -> ${record.status}`);
      expect(!prev || prev.args === args, "writes", () => `${record.id} arguments changed`);
      expect(!prev || !TERMINAL.includes(prev.status as ActionRecord["status"]) || prev.outcome === record.outcome, "writes", () => `${record.id} changed its outcome after it settled`);
      expect(record.status === "proposed" || record.status === "rejected" || ownerSaidYes.has(record.id), "writes", () => `${record.id} is ${record.status} but its owner never approved it`);
      expect(args.length <= MAX_ARGS && (record.outcome ?? "").length <= 2000, "limits", () => `${record.id} args or outcome over its cap`);
      prevActions.set(record.id, { status: record.status, args, outcome: record.outcome });
    }
  }

  // 8: the shared state never shows a tool handle or a step's turns, goal or answer; a job's page never shows the handle.
  function checkShape(d: Data): void {
    const shown = leader.state();
    const text = JSON.stringify(shown);
    expect(caps.every((cap) => !text.includes(cap)) && shown.tasks.every((task) => !["cap", "turns", "goal", "answer"].some((key) => key in task)), "privacy", () => "state() leaks a step's private fields");
    for (const job of d.jobs) expect(!caps.some((cap) => JSON.stringify(leader.agentJob(job.id) ?? null).includes(cap)), "privacy", () => `agentJob(${job.id}) shows a tool handle`);
  }

  // 5: the follower that read the log as JSON holds the same queue. Compared as JSON that keeps NaN and -0 apart from null and 0.
  const exact = (data: unknown) => JSON.stringify(data, (_key, v) => (typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0)) ? `#${Object.is(v, -0) ? "-0" : v}` : v));
  function checkReplica(d: Data): void {
    expect(exact(follower.save()) === exact(d), "replica", () => `follower differs from leader: ${exact(follower.save()).slice(0, 300)}`);
  }

  // The leader's data as of the last command; the scheduler reads it too, since only commands change it.
  let snap = leader.save();
  let commands = 0;
  function checkAll(): void {
    const d = (snap = leader.save());
    checkSteps(d);
    checkJobs(d);
    checkActions(d);
    checkReplica(d);
    if (++commands % 8 === 0) checkShape(d); // the slowest check, so on every 8th command and at the end
  }

  // ---- Boards: each a claim loop running the real runStep. Each call waits as an op until the scheduler fires it.

  function wait<T>(b: Board, gen: number, kind: string, run: () => T, signal?: AbortSignal, lose = () => {}): Promise<T> {
    if (b.gen !== gen) return new Promise(() => {}); // a dead board's leftover coroutine never moves again
    return new Promise<T>((resolve, reject) => {
      const settle = (f: () => void) => { b.op = null; f(); };
      b.op = { kind, signal, lose, fire: () => settle(() => { try { resolve(run()); } catch (e) { reject(e); } }), idle: kind === "claim" && !leader.claimChangesState(b.id) };
      b.op.lose = () => settle(() => { lose(); reject(signal?.reason ?? new Error("fetch failed")); });
    });
  }

  // A command as the network delivers it: applied and answered, applied but unanswered, lost, or held up
  // in the network to land later (by then its board may have died, come back and claimed the step again).
  function call(b: Board, gen: number, command: Command, signal?: AbortSignal): Promise<unknown> {
    const send = () => {
      // 2: the loop keeps its last turn of the budget for an answer.
      const budget = snap.tasks.find((task) => task.id === command.task)?.budget ?? Infinity;
      expect(command.type !== "turn" || (command.n as number) < budget || (command.yield as { kind?: string } | undefined)?.kind === "final", "step-budget", () => `${b.id} sent non-final turn ${command.n} of ${command.task} on a budget of ${budget}`);
      const jobId = snap.tasks.find((task) => task.id === command.task)?.job;
      const jobError = () => snap.jobs.find((job) => job.id === jobId)?.agent?.error;
      const errorBefore = jobError();
      const result = command.type === "claim" && !leader.claimChangesState(b.id) ? { task: null } : apply(command);
      if (command.type === "turn") {
        sentTurns.push(structuredClone(command));
        // 3: a turn the queue said yes to is the turn it keeps at that place.
        const kept = snap.tasks.find((task) => task.id === command.task)?.turns?.[(command.n as number) - 1];
        expect(result !== true || !kept || (kept.sha === (command.rec as TurnRec).sha && kept.run === command.run), "exactly-once", () => `${command.task} acknowledged turn ${command.n} of run ${command.run} but keeps a different one`);
        // 1: what the loop's own checks let through, the queue does not refuse by ending the job.
        const error = errorBefore === undefined ? (jobError() ?? "") : "";
        for (const [id, pattern] of REFUSALS) expect(!pattern.test(error), id, () => `${b.id}'s loop sent a ${(command.yield as { kind?: string })?.kind} the queue refused: ${error}`);
        if (fault("duplicate")) apply(command);
      }
      return result;
    };
    const delay = () => command.type === "turn" && (rebooting || r.chance(0.5)) && delayed.push(structuredClone(command));
    return wait(b, gen, command.type, () => {
      if (fault("dropped")) throw (delay(), new Error("fetch failed"));
      const result = send();
      if (fault("lostAnswer")) throw new Error("fetch failed");
      return result;
    }, signal, () => (rebooting || r.chance(0.5) ? delay() : send()));
  }

  async function work(b: Board, gen: number, task: Task, agent: AgentContext): Promise<void> {
    const ctrl = new AbortController();
    b.step = { ctrl, task: task.id };
    const before = task.turns!.length;
    const deps: LoopDeps = {
      model: (messages: Message[], signal) => {
        const taken = messages.filter((m) => m.role === "assistant").length;
        return wait(b, gen, "model", () => modelReply(r, agent, taken, agent.turnsLeft - (taken - before) <= 1), signal);
      },
      manifest: (signal) => wait(b, gen, "manifest", () => { if (r.chance(0.03)) throw new Error("HTTP 503"); if (r.chance(0.004)) throw new Gone("gone"); return { tools: MANIFEST, about: [] }; }, signal),
      tool: (_name, _args, signal) => wait(b, gen, "tool", () => toolResult(r), signal),
      commit: async (turn) => (await call(b, gen, { type: "turn", worker: b.id, task: task.id, ...turn }, ctrl.signal)) === true,
      now: () => clock,
    };
    try {
      await runStep(task, agent, deps, ctrl.signal, { backoffMs: 0 });
    } catch (cause) {
      if (b.gen === gen) violate("no-throw", `runStep rejected on ${b.id}: ${(cause as Error).stack}`);
    }
    if (b.gen === gen) b.step = null;
  }

  async function boardLoop(b: Board, gen: number): Promise<void> {
    while (b.gen === gen) {
      const claimed = (await call(b, gen, { type: "claim", worker: b.id }).catch(() => null)) as ClaimResult | null;
      if (claimed?.task && claimed.agent) await work(b, gen, claimed.task, claimed.agent);
    }
  }

  // The board drops its step (its op fails as a fetch would; an in-flight turn may or may not have landed).
  function dropStep(b: Board): void {
    b.step?.ctrl.abort();
    if (b.op?.signal?.aborted) b.op.lose();
  }
  // Its in-flight claim or turn lands half the time; either way it never hears back.
  function kill(b: Board): void {
    note(`${b.id} dies`);
    b.op?.lose();
    b.step?.ctrl.abort();
    Object.assign(b, { alive: false, gen: b.gen + 1, op: null, step: null });
  }
  function revive(b: Board): void {
    note(`${b.id} comes back`);
    Object.assign(b, { alive: true, gen: b.gen + 1 });
    void boardLoop(b, b.gen);
  }

  // Every live board is waiting on an op (a board in runStep's backoff sleep wakes on a real timer).
  async function quiesce(): Promise<void> {
    for (let spins = 0; boards.some((b) => b.alive && !b.op); spins++) {
      if (spins > 100_000) violate("no-throw", "a board is neither waiting on a call nor finished");
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // ---- The people and gateways.

  // Writes a person or gateway would act on next. A fate is drawn for each write when it first appears.
  const pickWeighted = (weights: Record<string, number>) => { let roll = r(); for (const [name, p] of Object.entries(weights)) if ((roll -= p) < 0) return name; return "other"; };
  function moves(d: Data): ActionRecord[] {
    for (const record of d.actions) if (!fates.has(record.id)) fates.set(record.id, { person: pickWeighted(PERSON).replace("other", "never") as Fate["person"], gateway: pickWeighted(GATEWAY).replace("other", "lateNo"), stage: 0 });
    return d.actions.filter((record) => {
      const fate = fates.get(record.id)!;
      return (record.status === "proposed" && fate.stage === 0 && fate.person !== "never") || (fate.stage === 1 && record.status === "approved") || (fate.stage === 2 && fate.gateway !== "hang");
    });
  }

  // One move for one write: a person's decision, a gateway's begin (and the write), or its end.
  function personOrGateway(d: Data): boolean {
    const candidates = moves(d);
    if (!candidates.length) return false;
    const record = r.pick(candidates);
    const fate = fates.get(record.id)!;
    const owner = d.jobs.find((job) => job.id === record.job)!.agent!.owner;
    if (fate.stage === 0) {
      if (fate.person === "approve") ownerSaidYes.add(record.id);
      apply({ type: "decide", owner, action: record.id, approve: fate.person === "approve" });
      if (r.chance(0.1)) apply({ type: "decide", owner, action: record.id, approve: fate.person === "approve" });
      fate.stage = fate.person === "approve" ? 1 : 3;
    } else if (fate.stage === 1) {
      if (fate.gateway === "lateNo") return apply({ type: "decide", owner, action: record.id, approve: false }), (fate.stage = 3), true;
      for (const attempt of fate.gateway === "race" ? ["g1", "g2"] : ["g1"]) {
        const begun = apply({ type: "action", action: record.id, phase: "begin", attempt }) as ActionRecord | null;
        if (begun?.status !== "executing" || begun.attempt !== attempt) continue;
        // The person's app takes the write, once per action, with the arguments the person approved.
        writes.set(record.id, (writes.get(record.id) ?? 0) + 1);
        expect(writes.get(record.id) === 1, "writes", () => `${record.id} was written ${writes.get(record.id)} times`);
        expect(JSON.stringify(begun.args) === prevActions.get(record.id)?.args, "writes", () => `${record.id} ran with arguments nobody approved`);
        fate.attempt = attempt;
      }
      fate.stage = fate.attempt ? 2 : 3;
    } else {
      const ok = fate.gateway === "unknown" ? null : fate.gateway !== "fail";
      const outcome = r.text(r.int(3000));
      const ended = apply({ type: "action", action: record.id, phase: "end", attempt: fate.attempt, ok, outcome }) as ActionRecord | null;
      // 4: the end lands as the gateway said, with its outcome, unless the sweep already marked the write
      // uncertain, which it keeps.
      const want = ok === null ? "uncertain" : ok ? "done" : "failed";
      expect(record.status === "uncertain" ? ended === null : ended?.status === want && ended.outcome === outcome.slice(0, 2000), "writes", () => `${record.id} was ${record.status}, ended ok=${ok}, and became ${ended?.status ?? "nothing"}`);
      fate.stage = 3;
    }
    return true;
  }

  // ---- Faults that are not about one call.

  function malformed(d: Data): Command {
    const task = r.pick(d.tasks)?.id ?? "T-1";
    const action = (r.pick(d.actions.filter((record) => record.status === "proposed" || record.status === "approved")) ?? r.pick(d.actions))?.id ?? "A-1";
    return r.pick([
      { type: "turn", worker: "B1", task, run: 1, n: 1, rec: null },
      { type: "turn", worker: "B1", task, run: "1", n: "1", rec: { reply: 5 } },
      { type: "turn", worker: "B1", task, run: 1, n: 1, rec: { kind: "final", reply: "", sha: "", ms: Number.NaN }, yield: { kind: "final", answer: "x" } },
      { type: "turn", worker: "B1", task, run: 1, n: 1, rec: { kind: "spawn", reply: "", sha: "", ms: 1 }, yield: { kind: "spawn", children: "all" } },
      { type: "decide", owner: "someone-else", action, approve: true },
      { type: "decide", owner: d.jobs.find((job) => job.id === d.actions.find((x) => x.id === action)?.job)?.agent?.owner === "o-0" ? "o-1" : "o-0", action, approve: r.chance(0.5) }, // another person's
      { type: "decide", owner: "o-1", action, approve: "yes" },
      { type: "action", action, phase: "middle", attempt: "g1" },
      { type: "action", action, phase: "end", attempt: 7, ok: "yes" },
      { type: "agent", requestId: "bad-1", owner: 5, cap: "x", prompt: "p", tools: "all" },
      { type: "agent", requestId: "bad-2", owner: "o-1", cap: null, prompt: "p", tools: [] },
      { type: "cancel", job: { id: "J-1" } },
      { type: "sweep" },
    ]);
  }

  // A fenced turn a broken board could send for a step it holds: the queue must refuse or contain it.
  function rogue(d: Data): Command | null {
    const task = r.pick(d.tasks.filter((t) => t.kind === "agent" && t.status === "claimed"));
    if (!task) return null;
    rogueSteps.add(task.id);
    const yields = [
      { kind: "propose", tool: "mail.send", args: { to: "a", body: "b" }, why: "child" },
      { kind: "spawn", children: Array.from({ length: 30 }, () => ({ label: r.text(500), goal: r.text(3000), tools: ["mail.send", "docs.read"] })) },
      { kind: "propose", tool: "bank.transfer", args: {}, why: "not given" },
      { kind: "propose", tool: "mail.send", args: { to: "a", body: r.text(9000) }, why: "big" },
      { kind: "final", answer: r.text(20_000) },
      undefined,
    ];
    const yielded = r.pick(yields);
    const n = r.chance(0.5) ? task.turns!.length + 1 : task.budget! + 1;
    const rec = { n, run: task.runs.length, worker: task.worker, kind: yielded?.kind ?? "tool", reply: r.text(5000), observation: r.text(9000), sha: `rogue-${n}`, ms: 1 };
    return { type: "turn", worker: task.worker, task: task.id, run: task.runs.length, n, rec, ...(yielded && { yield: yielded }) };
  }

  function submitJob(index: number): void {
    const cap = `cap-${seed}-${index}-secret`;
    caps.push(cap);
    const tools = MANIFEST.map((tool) => tool.name).filter(() => r.chance(0.7)).concat(r.chance(0.2) ? ["ghost.tool"] : []);
    const limits = r.chance(0.5) ? undefined : { turns: 3 + r.int(38), stepTurns: 2 + r.int(11), steps: 2 + r.int(7), fanout: 1 + r.int(6), deadlineMs: r.chance(0.2) ? "soon" : 30_000 + r.int(870_000) };
    const command = { type: "agent", requestId: `req-${index}`, owner: `o-${index % 2}`, cap, prompt: `Request ${index}: sort out my week`, tools, limits };
    apply(command);
    if (r.chance(0.1)) apply(command); // the gateway sent it again
  }

  // ---- The scheduler.

  // A few seeds run a dozen jobs, enough to reach the queue's trimming of finished agent jobs.
  const jobsPlanned = r.chance(0.05) ? 12 : 1 + r.int(3);
  const submitAt = Array.from({ length: jobsPlanned }, (_, i) => (i === 0 ? 0 : r.int(50 * jobsPlanned))).sort((x, y) => x - y);
  apply({ type: "noop", term, orchestrator: "B1" });
  for (const b of boards) void boardLoop(b, b.gen);
  const DURATION: Record<string, () => number> = { claim: () => 5, turn: () => 10, manifest: () => 20, tool: () => 50 + r.int(1500), model: () => 200 + r.int(4000) };
  let submitted = 0;
  let stalled = 0;

  for (let step = 0; ; step++) {
    expect(step < MAX_STEPS, "termination", () => `no end after ${MAX_STEPS} steps: ${JSON.stringify(leader.state().jobs.map((j) => [j.id, j.doneAt]))}`);
    await quiesce();
    if (failure) throw failure;
    while (submitted < jobsPlanned && submitAt[submitted] <= step) submitJob(++submitted);
    const faulting = step < FAULT_STEPS;

    // The leader's timers: expire boards it has not heard from, and sweep when something is due.
    for (const b of boards) if (b.alive) lastSeen.set(b.id, clock);
    for (const worker of snap.workers) if (worker.alive && clock - (lastSeen.get(worker.id) ?? clock) > LEASE) apply({ type: "expire", worker: worker.id });
    if (leader.agentDue(clock) && r.chance(0.5)) apply({ type: "sweep" });

    if (faulting) {
      const alive = boards.filter((b) => b.alive);
      if (alive.length && fault("kill")) kill(r.pick(alive));
      const committing = boards.filter((b) => b.alive && b.op?.kind === "turn");
      if (committing.length && fault("reboot")) {
        const b = r.pick(committing);
        rebooting = true;
        kill(b);
        rebooting = false;
        revive(b);
      }
      if (alive.length && fault("falseExpire")) apply({ type: "expire", worker: r.pick(alive).id });
      const busy = boards.filter((b) => b.alive && b.step);
      if (busy.length && fault("heartbeat")) {
        const b = r.pick(busy);
        if (apply({ type: "progress", worker: b.id, task: b.step!.task, progress: r() }) === false) dropStep(b);
      }
      if (sentTurns.length && fault("stale")) apply(structuredClone(r.pick(sentTurns)));
      if (delayed.length && r.chance(0.05)) apply(delayed.splice(r.int(delayed.length), 1)[0]);
      const open = snap.jobs.filter((job) => job.doneAt === null);
      if (open.length && fault("cancel")) apply({ type: "cancel", job: r.pick(open).id });
      if (fault("clockJump")) clock += r.int(20 * 60_000);
      if (fault("dayJump")) clock += 24 * 60 * 60_000 + 1;
      if (fault("malformed")) apply(malformed(snap));
      const forged = fault("rogue") && rogue(snap);
      if (forged) apply(forged);
      if (fault("election")) apply({ type: "noop", term: ++term, orchestrator: r.pick(boards).id });
    }
    // A dead board restarts under its own name: after the leader expired it, or (a quick reboot) before; in the drain, at once.
    for (const b of boards) if (!b.alive && (!faulting || r.chance(snap.workers.find((w) => w.id === b.id)?.alive ? 0.01 : 0.03))) revive(b);
    if (r.chance(faulting ? 0.15 : 0.5) && personOrGateway(snap)) continue;

    // Finished: every job has ended and every write is settled.
    if (submitted === jobsPlanned && snap.jobs.every((job) => job.doneAt !== null) && snap.actions.every((record) => TERMINAL.includes(record.status))) break;
    const ready = boards.filter((b) => b.alive && b.op);
    for (const b of ready) b.op!.idle = b.op!.kind === "claim" && !leader.claimChangesState(b.id);
    // 1, 7: nothing can move. If a sweep would not help even after a day, the job is stuck for good.
    if (!faulting && boards.every((b) => b.alive) && ready.every((b) => b.op!.idle) && !moves(snap).length) {
      if (leader.agentDue(clock)) { apply({ type: "sweep" }); continue; }
      expect(++stalled < 3, "liveness", () => `stuck: no board can claim, no sweep is due\n${JSON.stringify(leader.save(), null, 1).slice(0, 4000)}`);
      clock += 25 * 60 * 60_000;
      continue;
    }
    stalled = 0;
    if (!ready.length) { clock += 100; continue; }
    const busy = ready.filter((b) => !b.op!.idle);
    const b = busy.length && r.chance(0.8) ? r.pick(busy) : r.pick(ready);
    clock += DURATION[b.op!.kind]?.() ?? 1;
    b.op!.fire();
  }

  // 5, 8: at rest, a queue reloaded from a save holds what the leader holds (the follower was compared
  // after every command), and nothing private shows.
  checkShape(snap);
  const reloaded = createQueue();
  reloaded.load(JSON.parse(JSON.stringify(snap)));
  expect(exact(reloaded.save()) === exact(snap), "replica", () => "a reloaded queue differs from the leader at rest");
  for (const b of boards) Object.assign(b, { gen: b.gen + 1, alive: false });
  for (const job of leader.save().jobs) {
    const outcome = job.agent!.error === undefined ? "result" : errorKind(job.agent!.error);
    stats.outcomes[outcome] = (stats.outcomes[outcome] ?? 0) + 1;
  }
  for (const name of fired) stats.faults[name] = (stats.faults[name] ?? 0) + 1;
  stats.runs += 1;
}

const newStats = (): Stats => ({ runs: 0, faults: {}, yields: {}, outcomes: {} });

test(`agent runtime holds its invariants across ${process.env.SIM_SEED ? `seed ${process.env.SIM_SEED}` : `${SEEDS} random seeds`}`, async (t) => {
  const stats = newStats();
  const seeds = process.env.SIM_SEED ? [Number(process.env.SIM_SEED)] : Array.from({ length: SEEDS }, (_, i) => i + 1);
  for (const seed of seeds) await simulate(seed, stats);
  t.diagnostic(`runs ${stats.runs}; runs with each fault: ${JSON.stringify(stats.faults)}`);
  t.diagnostic(`turns committed by kind: ${JSON.stringify(stats.yields)}`);
  t.diagnostic(`job outcomes: ${JSON.stringify(stats.outcomes)}`);
});

for (const { seed, profile, found } of REGRESSIONS) {
  test(`seed ${seed} (SIM_FAULTS=${profile}) runs clean, where it once found ${found}`, () => simulate(seed, newStats(), profile));
}
