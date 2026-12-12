import { createHash } from "node:crypto";
import { capRefOf, DEFAULT_LIMITS, MAX_ANSWER, MAX_ARGS, MAX_OBSERVATION, MAX_OUTCOME, MAX_REPLY, MAX_TIME_ZONE, partsPayable } from "./agent.ts";
import type { ActionCommand, ActionRecord, AgentCommand, AgentContext, DecideCommand, Decision, Limits, PartAnswer, TurnCommand, TurnRec, Yield } from "./agent.ts";
import type { Json } from "./plan.ts";
import type { Data, Job, Task } from "./queue.ts";

// The queue's side of agent jobs: what applying an agent, turn, decide, action or sweep command
// does to the queue's data. Like the rest of the queue it only reads the command and the data,
// never a clock or the network, so every node that applies the same log ends up the same.

// The last few finished agent jobs keep their steps, so their owners can still read how they ran.
const KEEP_AGENT = 10;
// A write still executing after this long is left for a person to check: whoever was running it
// may have died after the app took it, so trying again could do it twice.
const ACTION_TIMEOUT = 120_000;
// A write nobody decides on, or one approved whose gateway died before running it, would hold its
// job at the gate for ever, since the deadline does not run while a job waits. After a day the
// job carries on as if the person had said no, and its next step tells them so.
const DECISION_TIMEOUT = 24 * 60 * 60_000;
// A board's word for what it sends is not enough, so a split's parts and a proposal's arguments
// are held to the sizes the board's own checks allow.
const MAX_LABEL = 40;
const MAX_GOAL = 1000;
const MAX_TOOL_NAME = 64;
// Far more apps than an agent job can reach.
const MAX_APPS = 16;
const KINDS: Array<TurnRec["kind"]> = ["tool", "apps", "repair", "final", "spawn", "propose"];

// What the agent side needs from the queue. data is read on every call, since loading a saved
// queue replaces it.
export type AgentSeam = {
  data: () => Data;
  log: (at: number, text: string) => void;
  // Boards that can be handed a step, as plan steps are handed out.
  workersFor: () => string[];
  // Ending a step and counting a job's boards, done the same way as for every other step.
  finishRun: (task: Task, at: number) => void;
  nodesOf: (steps: Task[]) => number;
};

const cut = (text: string, max: number) => text.slice(0, max);

// A command is checked field by field before it can change anything. A board's bug or a hand-made
// command must not throw halfway through apply, which Raft counts as applied either way.
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const isFlag = (value: unknown) => value === undefined || typeof value === "boolean";

function wellFormedYield(yielded: unknown): boolean {
  if (!isObject(yielded)) return false;
  switch (yielded.kind) {
    case "final":
      return isString(yielded.answer) && isFlag(yielded.failed);
    case "spawn":
      return Array.isArray(yielded.children) && yielded.children.length > 0 && yielded.children.every((child) => isObject(child) && isString(child.label) && isString(child.goal) && isNames(child.tools));
    case "propose":
      return isString(yielded.tool) && isObject(yielded.args) && isString(yielded.why);
    default:
      return false;
  }
}

function wellFormedTurn({ rec, yield: yielded }: TurnCommand): boolean {
  if (!isObject(rec)) return false;
  const { reply, sha, observation, kind, tool, apps, ok, ms } = rec as Record<string, unknown>;
  return (
    isString(reply) &&
    isString(sha) &&
    (observation === undefined || isString(observation)) &&
    KINDS.includes(kind as TurnRec["kind"]) &&
    (tool === undefined || (isString(tool) && tool.length <= MAX_TOOL_NAME)) &&
    (apps === undefined || (isNames(apps) && apps.length <= MAX_APPS && apps.every((app) => app.length <= MAX_TOOL_NAME))) &&
    isFlag(ok) &&
    Number.isFinite(ms) &&
    (yielded === undefined || wellFormedYield(yielded))
  );
}

// A limit the request asks for is kept only if it is a whole number from 1 up to the default, so
// a bad one cannot switch a limit off or raise it.
function limitsFrom(asked: unknown): Limits {
  const given = isObject(asked) ? asked : {};
  const entries = Object.entries(DEFAULT_LIMITS).map(([name, most]) => {
    const value = given[name];
    return [name, Number.isInteger(value) && (value as number) >= 1 && (value as number) <= most ? value : most];
  });
  return Object.fromEntries(entries) as Limits;
}

// Sorted keys, so the same arguments always hash the same however they were written.
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

// Proposed arguments as every copy reads them. The orchestrator applies the command as it was sent
// and the others read it from JSON, where an undefined field goes and NaN becomes null, so what is
// kept and hashed is the JSON form.
const asSent = (args: Record<string, Json>) => JSON.parse(JSON.stringify(args)) as Record<string, Json>;

// How long proposed arguments are, as they are kept and hashed. The board's checks measure with this
// too, so a proposal they let through is never too long here.
export const argsLength = (args: Record<string, Json>) => canonical(asSent(args)).length;

function actionSha(tool: string, args: Record<string, Json>): string {
  return createHash("sha256").update(`${tool}\n${canonical(args)}`).digest("hex");
}

// Time spent waiting for a person does not count, and nothing runs out while it waits.
function pastDeadline(job: Job, at: number): boolean {
  const agent = job.agent!;
  return agent.waitingSince === null && at - job.queuedAt - agent.waitedMs > agent.limits.deadlineMs;
}

// In whole minutes, or in seconds when the limit is not a whole number of minutes.
function lateReason(job: Job): string {
  const ms = job.agent!.limits.deadlineMs;
  return `It ran past its ${ms % 60_000 === 0 ? `${ms / 60_000} minute` : `${Math.ceil(ms / 1000)} second`} limit.`;
}

// Why the job cannot take one more turn, or null if it can. The step budgets keep a working board
// well inside the job's own limit, so that check only stops a board that ignores its budget.
function overLimit(job: Job, at: number): string | null {
  const { turns, limits } = job.agent!;
  if (turns + 1 > limits.turns) return `It used all ${limits.turns} turns.`;
  return pastDeadline(job, at) ? lateReason(job) : null;
}

const executingTooLong = (record: ActionRecord, at: number) => record.status === "executing" && at - record.startedAt! > ACTION_TIMEOUT;
const undecidedTooLong = (record: ActionRecord, at: number) => (record.status === "proposed" || record.status === "approved") && at - record.proposedAt > DECISION_TIMEOUT;

// What a continuation is told about the write it waited on.
function outcomeOf(record: ActionRecord): string {
  if (record.status === "rejected") return record.outcome ?? "The person said no.";
  if (record.status === "done") return `Done: ${record.outcome}`;
  if (record.status === "failed") return `Failed: ${record.outcome}`;
  // The gateway's own sentence when it ended the write unanswered; none when the sweep found it left running.
  return record.outcome ? `Unknown: ${record.outcome}` : "Unknown: check the app before trying again.";
}

// What a step was told about the write it waited on.
function decisionOf(record: ActionRecord): Decision {
  return { tool: record.tool, args: record.args, approved: record.status !== "rejected", outcome: outcomeOf(record), ...(record.status === "uncertain" && { unknown: true as const }), ...(record.status === "failed" && { failed: true as const }) };
}

export function createAgentQueue({ data, log, workersFor, finishRun, nodesOf }: AgentSeam) {
  const taskById = (id: string) => data().tasks.find((task) => task.id === id);
  const jobById = (id: string | null) => data().jobs.find((job) => job.id === id);
  const actionById = (id: string) => data().actions.find((record) => record.id === id);
  const stepsOf = (job: Job) => data().tasks.filter((task) => task.job === job.id);

  function addTask(job: Job, input: string, fields: Partial<Task>): Task {
    const task: Task = { id: `T-${data().nextTask++}`, input, status: "queued", worker: null, lostBy: [], job: job.id, after: [], progress: 0, runs: [], ...fields };
    data().tasks.push(task);
    return task;
  }

  // The board with the fewest agent steps held or waiting for it. Every agent step is handed out this
  // way: the orchestrator's own claims need no network hop, so it would otherwise win nearly every
  // step, and the model work would crowd the node that keeps the log. null when no other board is up.
  // A free board may take a step whose board is down or busy; the orchestrator may only when every
  // other board is busy or there is none (see may in queue.ts), so the step still runs.
  function leastLoaded(): string | null {
    const load = (id: string) => data().tasks.filter((task) => task.kind === "agent" && (task.status === "claimed" ? task.worker === id : task.status === "queued" && task.assignee === id)).length;
    let least: string | null = null;
    for (const id of workersFor()) if (least === null || load(id) < load(least)) least = id;
    return least;
  }

  const addStep = (job: Job, input: string, fields: Partial<Task>) => addTask(job, input, { kind: "agent", turns: [], assignee: leastLoaded(), ...fields });

  // Turns the job can still hand out: its limit, less what its finished steps took and what its
  // unfinished ones were given, so a step that answers early gives back what it did not use. ending
  // is the step whose last turn is being taken, counted with that turn.
  function spare(job: Job, ending: Task, taken: number): number {
    const steps = stepsOf(job).filter((step) => step.kind === "agent");
    return job.agent!.limits.turns - steps.reduce((sum, step) => sum + (step === ending ? taken : step.status === "done" ? step.turns!.length : step.budget!), 0);
  }

  function submit(command: AgentCommand, at: number): Job | null {
    const { owner, prompt, tools, cap } = command;
    if (!isString(owner) || !isString(prompt) || !isNames(tools) || !isString(cap)) return null;
    const limits = limitsFrom(command.limits);
    // The gateway checked the time zone against its own ICU data. Here it is only kept, never looked up,
    // since another node's ICU data could differ and applying a command must come out the same on every node.
    const { timeZone } = command;
    const zoned = isString(timeZone) && timeZone !== "" && timeZone.length <= MAX_TIME_ZONE;
    const job: Job = {
      id: `J-${data().nextJob++}`,
      name: cut(prompt, 60),
      queuedAt: at,
      doneAt: null,
      nodes: null,
      agent: { owner, prompt, tools, limits, turns: 0, steps: 1, waitedMs: 0, waitingSince: null, result: null, ...(zoned && { timeZone }), capRef: capRefOf(cap) },
    };
    data().jobs.push(job);
    addStep(job, `Work out: ${cut(prompt, 80)}`, { label: "Work it out", tools, cap, budget: Math.min(limits.stepTurns, limits.turns) });
    // The prompt is the person's own words, and events are shown to everyone.
    log(at, `${job.id} queued as an agent job`);
    return job;
  }

  // Writes it was waiting to make are closed too, so nothing is run for a job that has stopped.
  function fail(job: Job, reason: string, at: number): void {
    job.agent!.error = reason;
    job.doneAt = at;
    data().tasks = data().tasks.filter((task) => task.job !== job.id || task.status === "done");
    for (const record of data().actions) {
      if (record.job === job.id && (record.status === "proposed" || record.status === "approved")) Object.assign(record, { status: "rejected", outcome: "The job stopped before it ran." });
    }
    log(at, `${job.id} stopped: ${reason}`);
  }

  function cancel(job: Job, at: number): Job | null {
    if (job.doneAt !== null) return null;
    fail(job, "Stopped before it finished.", at);
    return job;
  }

  function finishGate(job: Job, record: ActionRecord, at: number): void {
    const gate = taskById(record.gate);
    if (gate) Object.assign(gate, { status: "done", progress: 1 });
    const agent = job.agent!;
    if (agent.waitingSince !== null) agent.waitedMs += at - agent.waitingSince;
    agent.waitingSince = null;
  }

  // Why a step's last turn breaks the job's rules, or null if it does not. Checked before the turn is
  // kept, so a refused turn leaves nothing behind but the job's failure.
  function refusal(job: Job, task: Task, yielded: Yield): string | null {
    const agent = job.agent!;
    if (yielded.kind === "final") return null;
    // A child's loop is never offered these, so one arriving means a broken board.
    if (task.child) return "A part of the job tried to do more than read and answer.";
    const parts = yielded.kind === "spawn" ? Math.min(yielded.children.length, agent.limits.fanout) : 0;
    if (agent.steps + parts + 1 > agent.limits.steps) return `It needed more than ${agent.limits.steps} steps.`;
    // Each part and the continuation need at least a turn each: the rule is partsPayable in agent.ts,
    // which agentProtocol's checks read too, with spare counted down from AgentContext.turnsSpare.
    const payable = partsPayable(spare(job, task, task.turns!.length + 1));
    if (yielded.kind === "spawn") return parts > payable ? "It had too few turns left to split." : null;
    if (parts > payable) return "It had no turns left to carry on after the decision.";
    if (!agent.tools.includes(yielded.tool)) return `It proposed ${yielded.tool}, which it was not given.`;
    if (argsLength(yielded.args) > MAX_ARGS) return `It proposed ${yielded.tool} with arguments too long to show the person.`;
    return null;
  }

  // A turn is taken only from the board holding the step, in its current claim, in order. The same
  // turn sent again (the board did not hear back the first time) is accepted without being kept twice.
  // False tells the board the step is no longer its own, or that the job has just ended.
  function turn(command: TurnCommand, at: number): boolean {
    if (!wellFormedTurn(command)) return false;
    const task = taskById(command.task);
    const job = task && jobById(task.job);
    if (!task || task.kind !== "agent" || !job?.agent) return false;
    const turns = task.turns!;
    const fenced = task.status === "claimed" && task.worker === command.worker && command.run === task.runs.length && command.n === turns.length + 1;
    if (!fenced) {
      const earlier = turns[command.n - 1];
      return !!earlier && earlier.run === command.run && earlier.sha === command.rec.sha;
    }

    // An answer is always taken, even late or over budget: ending a job that has its answer with an
    // error would help nobody. Any other turn past the job's limits ends the job.
    const answering = command.yield?.kind === "final";
    const over = answering ? null : overLimit(job, at);
    if (over) {
      fail(job, over, at);
      return false;
    }
    // A board that ignores its step's budget is not given more; its loop stops, and the board that
    // claims the step next is told it has no turns left, so it answers.
    if (!answering && command.n > task.budget!) return false;
    const refused = command.yield ? refusal(job, task, command.yield) : null;
    if (refused) {
      fail(job, refused, at);
      return false;
    }

    // Only the fields a turn has are kept, and their sizes are cut here too, since a board's word for them is not enough.
    const { rec } = command;
    const kept: TurnRec = {
      n: command.n,
      run: command.run,
      worker: command.worker,
      kind: rec.kind,
      ...(rec.tool !== undefined && { tool: rec.tool }),
      ...(rec.apps !== undefined && { apps: [...rec.apps] }),
      ...(rec.ok !== undefined && { ok: rec.ok }),
      reply: cut(rec.reply, MAX_REPLY),
      ...(rec.observation !== undefined && { observation: cut(rec.observation, MAX_OBSERVATION) }),
      sha: rec.sha,
      ms: rec.ms,
    };
    turns.push(kept);
    job.agent.turns += 1;
    task.runs.at(-1)!.heardAt = at;
    log(at, `${command.worker} took turn ${command.n} of ${task.id}${kept.tool ? `: ${kept.tool}` : ""}`);
    if (command.yield) settle(job, task, command.yield, at);
    return true;
  }

  // A step's last turn ends it, and what it yielded decides what runs next.
  function settle(job: Job, task: Task, yielded: Yield, at: number): void {
    finishRun(task, at);
    if (yielded.kind === "spawn") return spawn(job, task, yielded.children.slice(0, job.agent!.limits.fanout), at);
    if (yielded.kind === "propose") return propose(job, task, yielded, at);
    // A child's answer is read by the continuation waiting on it, which becomes ready on its own. One
    // that could not finish says so, and the continuation still has the other parts.
    if (task.child) {
      task.answer = cut(yielded.failed ? `Could not finish: ${yielded.answer}` : yielded.answer, MAX_ANSWER);
      return;
    }
    task.answer = cut(yielded.answer, MAX_ANSWER);
    job.doneAt = at;
    if (yielded.failed) {
      job.agent!.error = task.answer;
      // The step's words can quote the model or an app, and events are shown to everyone.
      log(at, `${job.id} stopped: its last step could not finish`);
      return;
    }
    job.agent!.result = task.answer;
    job.nodes = nodesOf(stepsOf(job));
    log(at, `${job.id} answered in ${((at - job.queuedAt) / 1000).toFixed(1)} s on ${job.nodes} nodes`);
  }

  // The parts share what the job has left with the continuation, evenly, so the parts run side by
  // side on the least loaded boards without using up each other's turns. The continuation can be
  // claimed once every part is done. A part that names no tools gets none.
  function spawn(job: Job, task: Task, children: Array<{ label: string; goal: string; tools: string[] }>, at: number): void {
    const { tools, limits } = job.agent!;
    const left = spare(job, task, task.turns!.length);
    const budget = Math.min(limits.stepTurns, Math.floor(left / (children.length + 1)));
    const ids = children.map((child) => {
      const label = cut(child.label, MAX_LABEL);
      return addStep(job, label, { child: true, goal: cut(child.goal, MAX_GOAL), label, tools: child.tools.filter((tool) => tools.includes(tool)), cap: task.cap, budget }).id;
    });
    addStep(job, "Put together what the parts found", { label: "Put it together", tools: task.tools, cap: task.cap, after: ids, budget: Math.min(limits.stepTurns, left - ids.length * budget) });
    job.agent!.steps += ids.length + 1;
    log(at, `${task.id} split ${job.id} into ${ids.length} parts`);
  }

  // The job waits at a gate nobody can claim until the person decides and the write is done.
  function propose(job: Job, task: Task, { tool, args: sent, why }: Extract<Yield, { kind: "propose" }>, at: number): void {
    const args = asSent(sent);
    const budget = Math.min(job.agent!.limits.stepTurns, spare(job, task, task.turns!.length));
    const gate = addTask(job, `Waiting for approval: ${tool}`, { kind: "gate", label: "Approval" });
    addStep(job, "Carry on after the decision", { label: "Continue", tools: task.tools, cap: task.cap, after: [gate.id], budget });
    data().actions.push({ id: `A-${data().nextAction++}`, job: job.id, gate: gate.id, tool, args, why, sha: actionSha(tool, args), status: "proposed", proposedAt: at });
    job.agent!.waitingSince = at;
    job.agent!.steps += 1;
    log(at, `${job.id} waits for approval of ${tool}`);
  }

  // Only the person who asked can decide. A yes sent again (the gateway did not hear back) gets the
  // same record, and a no after a yes still stops a write nobody has begun to run.
  function decide(command: DecideCommand, at: number): ActionRecord | null {
    if (typeof command.approve !== "boolean") return null;
    const record = actionById(command.action);
    const job = record && jobById(record.job);
    if (!record || job?.agent?.owner !== command.owner) return null;
    if (record.status === "approved" && command.approve) return record;
    if (record.status !== "proposed" && !(record.status === "approved" && !command.approve)) return null;
    if (command.approve) {
      record.status = "approved";
      log(at, `${job.id}: ${record.tool} approved`);
    } else {
      record.status = "rejected";
      finishGate(job, record, at);
      log(at, `${job.id}: ${record.tool} turned down`);
    }
    return record;
  }

  // begin is the gateway's claim on running the write: only one attempt gets the record back, and
  // only that attempt may say how it went. The same attempt asking again gets the same answer. end's
  // ok is null when the app was sent the write and no clear answer came back, so it may have been
  // made: the record is uncertain at once, for the person to check, rather than failed and asked again.
  function action(command: ActionCommand, at: number): ActionRecord | null {
    if ((command.phase !== "begin" && command.phase !== "end") || !isString(command.attempt) || !(command.ok === null || isFlag(command.ok)) || !(command.outcome === undefined || isString(command.outcome))) return null;
    const record = actionById(command.action);
    if (!record) return null;
    if (command.phase === "begin") {
      if (record.status === "executing" && record.attempt === command.attempt) return record;
      if (record.status !== "approved") return null;
      Object.assign(record, { status: "executing", attempt: command.attempt, startedAt: at });
      log(at, `${record.job} is running ${record.tool}`);
      return record;
    }
    if (record.attempt !== command.attempt) return null;
    // An end already taken has its outcome. One the sweep marked uncertain has none, and its attempt is
    // too late to say how it went.
    if (record.outcome !== undefined && (record.status === "done" || record.status === "failed" || record.status === "uncertain")) return record;
    if (record.status !== "executing") return null;
    Object.assign(record, { status: command.ok === null ? "uncertain" : command.ok ? "done" : "failed", outcome: cut(command.outcome ?? "", MAX_OUTCOME) });
    const job = jobById(record.job);
    if (job) finishGate(job, record, at);
    log(at, `${record.job} ran ${record.tool}: ${record.status}`);
    return record;
  }

  function sweep(at: number): void {
    for (const record of data().actions.filter((entry) => executingTooLong(entry, at))) {
      record.status = "uncertain";
      const job = jobById(record.job);
      if (job) finishGate(job, record, at);
      log(at, `${record.job}: ${record.tool} took too long to answer, so it may or may not have happened`);
    }
    for (const record of data().actions.filter((entry) => undecidedTooLong(entry, at))) {
      Object.assign(record, { status: "rejected", outcome: "No decision in a day." });
      const job = jobById(record.job);
      if (job) finishGate(job, record, at);
      log(at, `${record.job}: ${record.tool} was not run, since nobody decided on it in a day`);
    }
    for (const job of data().jobs) if (job.agent && job.doneAt === null && pastDeadline(job, at)) fail(job, lateReason(job), at);
  }

  // Whether a sweep would change anything, so the orchestrator's timer sends one only then.
  function due(now: number): boolean {
    return data().jobs.some((job) => job.agent && job.doneAt === null && pastDeadline(job, now)) || data().actions.some((record) => executingTooLong(record, now) || undecidedTooLong(record, now));
  }

  // What a step waited on: its parts' answers, or the decision on a write. Read from the steps and
  // writes the job already keeps, so nothing is held twice in the log.
  function waitedOn(task: Task, steps: Task[]): { children?: PartAnswer[]; decision?: Decision } {
    const before = steps.filter((step) => task.after.includes(step.id));
    const children = before.filter((step) => step.child).map((step) => ({ label: step.label!, goal: step.goal!, answer: step.answer ?? "No answer." }));
    const gate = before.find((step) => step.kind === "gate");
    const record = gate && data().actions.find((entry) => entry.gate === gate.id);
    return { ...(children.length > 0 && { children }), ...(record && { decision: decisionOf(record) }) };
  }

  // Everything a board needs to write the step's prompt: the request, what the main line did
  // before and what each of those steps waited on, and what this step was waiting on.
  function context(task: Task): AgentContext {
    const job = jobById(task.job)!;
    const agent = job.agent!;
    const steps = stepsOf(job);
    const history = steps.filter((step) => step.kind === "agent" && !step.child && step.status === "done").map((step) => ({ task: step.label!, turns: step.turns!, ...waitedOn(step, steps) }));
    return {
      job: job.id,
      prompt: agent.prompt,
      askedAt: job.queuedAt,
      ...(agent.timeZone !== undefined && { timeZone: agent.timeZone }),
      goal: task.goal ?? null,
      tools: task.tools!,
      cap: task.cap!,
      child: !!task.child,
      turnsLeft: task.budget! - task.turns!.length,
      stepsLeft: agent.limits.steps - agent.steps,
      turnsSpare: spare(job, task, task.turns!.length),
      history,
      ...waitedOn(task, steps),
    };
  }

  // Agent jobs whose steps are never trimmed: the unfinished ones, and the last few finished.
  function kept(): string[] {
    const agentJobs = data().jobs.filter((job) => job.agent);
    return [...agentJobs.filter((job) => job.doneAt === null), ...agentJobs.filter((job) => job.doneAt !== null).slice(-KEEP_AGENT)].map((job) => job.id);
  }

  // One job's whole run, for its owner's page: its steps with their turns, goals and answers, and its
  // writes. The shared state leaves these out, since every open page reads it about once a second.
  // A copy, so the caller cannot change the queue; the tool handle stays out, as it does everywhere but the claim.
  function detail(id: string) {
    const job = jobById(id);
    if (!job?.agent) return null;
    return structuredClone({ job, steps: stepsOf(job).map(({ cap: _cap, ...step }) => step), actions: data().actions.filter((record) => record.job === id) });
  }

  return { submit, turn, decide, action, sweep, cancel, due, context, kept, detail };
}
