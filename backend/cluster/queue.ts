import type { ActionCommand, ActionRecord, AgentCommand, AgentContext, AgentJob, DecideCommand, TurnCommand, TurnRec } from "./agent.ts";
import { createAgentQueue } from "./agentQueue.ts";
import type { Found, Icon, Json, Meter, Preview, StepOutput } from "./plan.ts";
import type { Command } from "./raft.ts";
import { leadersOf, MAX_RANK_ROWS, RANK_BATCH } from "./rankList.ts";
import { scenarioById } from "./scenarios/index.ts";
import { retiredById } from "./scenarios/retired.ts";

// The queue every node keeps a copy of. It only changes through apply(), which
// Raft calls with each committed command in log order, so every copy stays the
// same. Commands carry the orchestrator's clock in `at`, so applying one never reads
// this node's own clock.

// One stretch of work on a step by one node. A step that a node lost when it
// died has a "lost" run, then a new run on another node starting where it stopped.
// lostAt is when the orchestrator noticed the board had stopped responding and took the step back.
export type Run = { worker: string; start: number; heardAt: number; end: number | null; from: number; to: number; outcome: "running" | "done" | "lost"; lostAt?: number };

export type Task = {
  id: string;
  input: string;
  status: "queued" | "claimed" | "done";
  worker: string | null;
  // Workers that held this task and went quiet before finishing it, oldest first.
  lostBy: string[];
  job: string | null;
  // Tasks that have to be done before this one can be claimed.
  after: string[];
  // The last checkpoint, from 0 to 1. A node picking up a lost step starts here.
  progress: number;
  runs: Run[];
  // Steps of an Assistant plan also carry what to do and what came of it.
  // input is then the plain-English instruction the board was given.
  skill?: string;
  label?: string;
  icon?: Icon;
  // Its real input in small, and what it has found, for the page to draw.
  preview?: Preview;
  found?: Found | null;
  // What a live step has done so far (say, the emails it has read), so a board taking it over picks up after it.
  partial?: Json;
  scenario?: string;
  params?: Json;
  output?: StepOutput | null;
  stage?: number;
  durationMs?: number;
  meter?: Meter;
  // The board the orchestrator handed it to. Anyone may take it once that board is down or busy.
  assignee?: string | null;
  // Planning and merging steps only the current orchestrator runs.
  role?: "orchestrator";
  // A refresh step that loads one source's list ("slack"), and the gateway's handle for the browser
  // that asked, or null when nobody did. Only the gateway knows whose sign-in a handle stands for.
  source?: string;
  asker?: string | null;
  // A refresh's ranking step: a batch of rows the board ranks with the model (params { from, to }, set once
  // the fetches are done), or the orchestrator's merge of the batches (params { orders }). Like a fetch it
  // carries the asker, since the rows are that browser's; its output holds row numbers only.
  rank?: "batch" | "merge";
  // A step of an agent job, or the gate where one waits for a person's decision. A step keeps its
  // committed turns, so a board taking it over starts after the last one.
  kind?: "agent" | "gate";
  turns?: TurnRec[];
  tools?: string[];
  // The gateway's handle for the job's tools. Like asker, only the board running the step gets it.
  cap?: string;
  // A child is one part of a split job: it reads toward its goal and gives an answer.
  child?: boolean;
  goal?: string;
  answer?: string;
  // The turns an agent step may take, fixed when it is made out of what the job has left, so steps
  // running side by side cannot use up each other's turns.
  budget?: number;
};

export type Plan = { scenario: string; prompt: string; pace: number; stage: number; stages: Array<{ label: string; short: string; icon: Icon }>; result: Json | null; error?: string };
export type Job = { id: string; name: string; queuedAt: number; doneAt: number | null; nodes: number | null; plan?: Plan; agent?: AgentJob };
export type Worker = { id: string; alive: boolean; leaving: boolean; done: number };
export type ClusterEvent = { at: number; text: string };
// When each orchestrator took over, from the empty entry it commits first.
export type Term = { term: number; orchestrator: string; at: number };
// An agent step comes with what its board needs to write the prompt.
export type ClaimResult = { task: Task | null; leave?: boolean; agent?: AgentContext };
export type Reminder = { id: string; source: "slack" | "outlook" | "teams"; messageId: string; title: string; from: string; url: string; dueAt: number; createdAt: number };

// requests are the gateway's last few job and plan requests, by the id it gave each, and the job each made.
// actions are the writes agent jobs proposed.
export type Data = { nextTask: number; nextJob: number; tasks: Task[]; jobs: Job[]; workers: Worker[]; events: ClusterEvent[]; terms: Term[]; requests: Array<{ id: string; job: string }>; reminders: Record<string, Reminder[]>; actions: ActionRecord[]; nextAction: number };

// Old finished work is dropped past these, so an always-on cluster does not grow forever.
// The last two plans and their steps are kept, so their results stay on screen.
const KEEP_DONE = 80;
const KEEP_JOBS = 30;
const KEEP_EVENTS = 60;
const KEEP_PLANS = 2;
const KEEP_REQUESTS = 20;
// Bound the replicated reminder state, then trim abandoned or long-expired entries on writes.
const MAX_REMINDERS_PER_SESSION = 100;
const MAX_REMINDERS_TOTAL = 10_000;
const REMINDER_MAX_AGE_MS = 180 * 24 * 60 * 60_000;
const REMINDER_EXPIRED_RETENTION_MS = 30 * 24 * 60 * 60_000;

const percent = (progress: number) => `${Math.round(progress * 100)}%`;

export function createQueue() {
  let data: Data = { nextTask: 1, nextJob: 1, tasks: [], jobs: [], workers: [], events: [], terms: [], requests: [], reminders: {}, actions: [], nextAction: 1 };

  function log(at: number, text: string): void {
    data.events.push({ at, text });
    if (data.events.length > KEEP_EVENTS) data.events.shift();
  }

  const workerById = (id: string) => data.workers.find((worker) => worker.id === id);
  const held = (worker: string) => data.tasks.filter((task) => task.status === "claimed" && task.worker === worker);
  const currentRun = (task: Task) => task.runs.at(-1)!;
  // How many boards finished a job's steps, for its "done on N nodes".
  const nodesOf = (steps: Task[]) => new Set(steps.flatMap((step) => step.runs.filter((run) => run.outcome === "done").map((run) => run.worker))).size;

  // A step finished by the board holding it: its bar full, its run closed, and one more step to that board's name.
  function finishRun(task: Task, at: number): void {
    task.status = "done";
    task.progress = 1;
    Object.assign(currentRun(task), { end: at, heardAt: at, to: 1, outcome: "done" });
    const entry = workerById(task.worker!);
    if (entry) entry.done += 1;
  }

  function pruneReminders(at: number): void {
    for (const [sid, reminders] of Object.entries(data.reminders)) {
      const kept = reminders.filter((reminder) =>
        reminder.createdAt >= at - REMINDER_MAX_AGE_MS && reminder.dueAt >= at - REMINDER_EXPIRED_RETENTION_MS,
      );
      if (kept.length) data.reminders[sid] = kept;
      else delete data.reminders[sid];
    }
  }

  function reminderCount(): number {
    return Object.values(data.reminders).reduce((count, reminders) => count + reminders.length, 0);
  }

  // A step waiting on others can be claimed once they are all done. A task
  // dropped from the history was done, so a missing id counts as done.
  function ready(task: Task): boolean {
    return task.status === "queued" && task.after.every((id) => !data.tasks.some((other) => other.id === id && other.status !== "done"));
  }

  // The orchestrator as of the last election this queue saw, so every copy agrees on it.
  const orchestrator = () => data.terms.at(-1)?.orchestrator ?? null;
  // Boards that can be handed a plan step: up, staying, and not the orchestrator.
  const available = (id: string) => {
    const entry = workerById(id);
    return !!entry && entry.alive && !entry.leaving && id !== orchestrator();
  };
  const workersFor = () => data.workers.filter((worker) => available(worker.id)).map((worker) => worker.id);
  const agents = createAgentQueue({ data: () => data, log, workersFor, finishRun, nodesOf });

  // The orchestrator plans and merges; the other boards do the plan's steps.
  // With no other board up, the orchestrator does them itself so the plan still finishes.
  // An agent step goes to the orchestrator only when every other board is busy or there is none,
  // so it does not sit waiting, but it never beats a free board to one.
  // A gate waits for a person, so no board ever takes it.
  function may(worker: string, task: Task): boolean {
    if (task.kind === "gate") return false;
    if (task.role === "orchestrator") return worker === orchestrator();
    if (task.skill && worker === orchestrator()) return workersFor().length === 0;
    if (task.kind === "agent" && worker === orchestrator()) return workersFor().every((id) => held(id).length > 0);
    return true;
  }

  // Its own step first, then one nobody can take, then one waiting on a board that is busy.
  function pick(worker: string): Task | undefined {
    const open = data.tasks.filter((task) => ready(task) && may(worker, task));
    return (
      open.find((task) => task.assignee === worker) ??
      open.find((task) => !task.assignee || !available(task.assignee)) ??
      open.find((task) => held(task.assignee!).length > 0)
    );
  }

  function join(worker: string, at: number): Worker {
    let entry = workerById(worker);
    if (!entry) {
      entry = { id: worker, alive: true, leaving: false, done: 0 };
      data.workers.push(entry);
      log(at, `${worker} joined`);
    } else if (!entry.alive) {
      entry.alive = true;
      log(at, `${worker} is back`);
    }
    return entry;
  }

  // The step goes back in the queue with its checkpoint, for the next node that asks.
  function release(task: Task, at: number): void {
    const run = currentRun(task);
    run.end = run.heardAt;
    run.outcome = "lost";
    run.lostAt = at;
    task.lostBy.push(task.worker!);
    task.status = "queued";
    task.worker = null;
    if (task.assignee) task.assignee = null;
    log(at, `${task.id} back in the queue at ${percent(task.progress)}, from ${task.lostBy.at(-1)}`);
  }

  // With fetch, each step loads the source at the same place in fetch.sources, as fetch.asker. A refresh
  // saved before boards fetched has no fetch, and replays from a saved log as it was. With rank, the then
  // step is the first batch of the boards' ranking (planRank); a refresh saved before that has a then step
  // that only stands in for the work.
  function addJob(name: string, steps: string[], then: string | undefined, at: number, fetch?: { sources: string[]; asker: string | null }, rank?: boolean): Job {
    const job: Job = { id: `J-${data.nextJob++}`, name, queuedAt: at, doneAt: null, nodes: null };
    const add = (input: string, after: string[] = [], source?: string) => {
      const task: Task = { id: `T-${data.nextTask++}`, input, status: "queued", worker: null, lostBy: [], job: job.id, after, progress: 0, runs: [], ...(source && { source, asker: fetch!.asker }) };
      data.tasks.push(task);
      return task;
    };
    const fetches = steps.map((step, index) => add(step, [], fetch?.sources[index]));
    if (then) {
      const last = add(then, fetches.map((task) => task.id));
      if (rank && fetch) Object.assign(last, { rank: "batch", asker: fetch.asker });
    }
    data.jobs.push(job);
    // Only finished jobs are dropped, so a long queue of unfinished ones keeps every record.
    trimJobs();
    log(at, `${job.id} ${name} queued as ${steps.length + (then ? 1 : 0)} steps`);
    return job;
  }

  // A refresh's ranking, planned from what its fetches loaded. Once the last fetch is done, the waiting batch
  // gets the first RANK_BATCH rows and each further RANK_BATCH goes to its own batch, handed to the boards in
  // turn so they rank at once. Once every batch is done, the orchestrator merges them (more than one only).
  // Pure: only the fetch outputs' counts and the batches' orders, so every copy plans the same steps.
  function planRank(job: Job, at: number): void {
    const steps = data.tasks.filter((task) => task.job === job.id);
    const batches = steps.filter((task) => task.rank === "batch");
    const first = batches[0];
    if (!first) return;
    if (first.params === undefined) {
      if (steps.some((task) => task.source && task.status !== "done")) return;
      const loaded = steps.reduce((sum, task) => sum + (task.source ? Number((task.output?.data as { count?: unknown } | null)?.count) || 0 : 0), 0);
      const total = Math.min(loaded, MAX_RANK_ROWS);
      first.params = { from: 0, to: Math.min(RANK_BATCH, total) };
      if (total <= RANK_BATCH) return;
      const pool = workersFor();
      const label = (from: number, to: number) => `Rank items ${from + 1}–${to}`;
      first.input = label(0, RANK_BATCH);
      first.assignee = pool[0] ?? null;
      for (let from = RANK_BATCH; from < total; from += RANK_BATCH) {
        const to = Math.min(from + RANK_BATCH, total);
        data.tasks.push({ id: `T-${data.nextTask++}`, input: label(from, to), status: "queued", worker: null, lostBy: [], job: job.id, after: [], progress: 0, runs: [], rank: "batch", asker: first.asker, params: { from, to }, assignee: pool.length ? pool[(from / RANK_BATCH) % pool.length] : null });
      }
      log(at, `${orchestrator() ?? "The orchestrator"} split ranking ${total} items into ${Math.ceil(total / RANK_BATCH)} batches`);
      return;
    }
    if (batches.length < 2 || steps.some((task) => task.rank === "merge") || batches.some((task) => task.status !== "done")) return;
    // A batch that could not rank leaves nothing to merge, so the merge says so instead of calling the model.
    const orders = batches.map((task) => (task.output?.data as { order?: string[] } | null)?.order ?? null);
    const ranked = orders.every((order) => Array.isArray(order));
    data.tasks.push({ id: `T-${data.nextTask++}`, input: "Rank across the batches", status: "queued", worker: null, lostBy: [], job: job.id, after: [], progress: 0, runs: [], rank: "merge", asker: first.asker, params: ranked ? { orders: orders as string[][], leaders: leadersOf(orders as string[][]) } : { orders: null }, role: "orchestrator" });
  }

  // A scenario a plan can be made of: one the Assistant runs, or a retired one that only a saved log still names.
  const planned = (id: string) => scenarioById(id) ?? retiredById(id);

  // An Assistant plan: the scenario's first stage is queued now, and each next
  // stage is planned from the outputs of the one before when its last step is done.
  function addPlan(id: string, prompt: string, pace: number, at: number, context?: Json): Job {
    const scenario = planned(id);
    if (!scenario) throw new Error(`No scenario ${id}.`);
    const job: Job = { id: `J-${data.nextJob++}`, name: scenario.title, queuedAt: at, doneAt: null, nodes: null, plan: { scenario: id, prompt, pace, stage: -1, stages: scenario.stages.map(({ label, short, icon }) => ({ label, short, icon })), result: null } };
    data.jobs.push(job);
    // A retired scenario's question was about the person's own items, and events are shown to everyone.
    log(at, `${orchestrator() ?? "The orchestrator"} got ${scenarioById(id) ? `a job: "${prompt}"` : "a private job"}`);
    startStage(job, 0, at, context);
    trimJobs();
    return job;
  }

  function doneSteps(job: Job) {
    return data.tasks
      .filter((task) => task.job === job.id && task.status === "done" && task.output)
      .map((task) => ({ skill: task.skill!, stage: task.stage!, params: task.params ?? null, output: task.output!, worker: task.runs.at(-1)!.worker }));
  }

  // context is what an old request brought along (the person's open items); only the first stage sees it, and it is not kept on the job.
  function startStage(job: Job, stage: number, at: number, context?: Json): void {
    const plan = job.plan!;
    const scenario = planned(plan.scenario)!;
    if (stage >= scenario.stages.length) return finishPlan(job, at);
    let specs;
    try {
      specs = scenario.stages[stage].plan(doneSteps(job), plan.prompt, context);
    } catch (cause) {
      plan.error = `Stage ${stage + 1} could not be planned: ${(cause as Error).message}`;
      return finishPlan(job, at);
    }
    plan.stage = stage;
    if (!specs.length) return startStage(job, stage + 1, at);

    // Hand each step to a board: the ones that ran the last stage, or the ones that did not, as the step asks.
    const pool = workersFor();
    const previous = [...new Set(data.tasks.filter((task) => task.job === job.id && task.stage === stage - 1 && task.status === "done").map((task) => task.runs.at(-1)!.worker))].filter((id) => pool.includes(id));
    const fresh = pool.filter((id) => !previous.includes(id));
    const load = new Map<string, number>();
    for (const spec of specs) {
      const order = spec.assign === "previous" ? [...previous, ...fresh] : spec.assign === "fresh" ? [...fresh, ...previous] : pool;
      let assignee: string | null = null;
      if (spec.role !== "orchestrator") {
        for (const id of order) if (assignee === null || (load.get(id) ?? 0) < (load.get(assignee) ?? 0)) assignee = id;
        if (assignee) load.set(assignee, (load.get(assignee) ?? 0) + 1);
      }
      data.tasks.push({
        id: `T-${data.nextTask++}`,
        input: spec.instruction,
        status: "queued",
        worker: null,
        lostBy: [],
        job: job.id,
        after: [],
        progress: 0,
        runs: [],
        skill: spec.skill,
        label: spec.label,
        icon: spec.icon,
        ...(spec.preview && { preview: spec.preview }),
        scenario: plan.scenario,
        params: spec.params,
        output: null,
        stage,
        durationMs: Math.round(spec.ms * plan.pace),
        ...(spec.meter && { meter: spec.meter }),
        assignee,
        ...(spec.role && { role: spec.role }),
      });
    }
    log(at, `${orchestrator() ?? "The orchestrator"} planned step ${stage + 1} of ${scenario.stages.length}, ${scenario.stages[stage].label.toLowerCase()}: ${specs.length} ${specs.length === 1 ? "task" : "tasks"}`);
  }

  // A finished or stopped plan's steps keep what the page draws (summaries, findings, previews)
  // and drop their working data: the inputs and outputs the next stage read, and checkpoints.
  // That data is most of the queue, and boards on a slow link get the whole queue when they catch up.
  function lighten(job: Job): void {
    for (const task of data.tasks) {
      if (task.job !== job.id) continue;
      delete task.partial;
      if (task.params !== undefined) task.params = null;
      if (task.output) task.output = { ...task.output, data: null };
    }
  }

  function finishPlan(job: Job, at: number): void {
    const steps = data.tasks.filter((task) => task.job === job.id);
    const last = steps.filter((task) => task.stage === job.plan!.stage && task.output).at(-1);
    job.plan!.result = last?.output?.data ?? null;
    lighten(job);
    job.doneAt = at;
    job.nodes = nodesOf(steps);
    log(at, `Plan ${job.id} done in ${((at - job.queuedAt) / 1000).toFixed(1)} s on ${job.nodes} nodes`);
  }

  // Stop: the plan's unfinished steps are dropped, so a board still on one finds it gone when it reports.
  function cancel(id: string, at: number): Job | null {
    const job = data.jobs.find((entry) => entry.id === id);
    if (job?.agent) return agents.cancel(job, at);
    if (!job?.plan || job.doneAt !== null) return null;
    data.tasks = data.tasks.filter((task) => task.job !== id || task.status === "done");
    job.plan.error = "Stopped before it finished.";
    job.doneAt = at;
    lighten(job);
    log(at, `Plan ${job.id} stopped`);
    return job;
  }

  // Finished refreshes go first; the last plans and agent jobs stay so their results can still be read.
  function trimJobs(): void {
    const plans = data.jobs.filter((job) => job.plan).slice(-KEEP_PLANS).map((job) => job.id);
    const kept = [...plans, ...agents.kept()];
    const oldestDone = data.jobs.findIndex((old) => old.doneAt !== null && !kept.includes(old.id));
    if (data.jobs.length > KEEP_JOBS && oldestDone !== -1) {
      const [old] = data.jobs.splice(oldestDone, 1);
      // An agent job's steps hold its whole transcript, so they and its writes go with it.
      if (old.agent) {
        data.tasks = data.tasks.filter((task) => task.job !== old.id);
        data.actions = data.actions.filter((record) => record.job !== old.id);
      }
    }
  }

  // Old finished steps are dropped, all the excess at once, so a burst of steps cannot leave old ones
  // piling up. A running plan's later stages read its earlier steps' outputs, so those are never
  // dropped, and neither are the steps of a running or recent agent job. A running refresh plans and merges
  // its ranking from its finished fetches and batches, so its steps stay too.
  function trimTasks(): void {
    const plans = data.jobs.filter((entry) => entry.plan);
    const kept = new Set([...plans.slice(-KEEP_PLANS), ...data.jobs.filter((entry) => entry.doneAt === null)].map((entry) => entry.id).concat(agents.kept()));
    const finished = data.tasks.filter((candidate) => candidate.status === "done" && !kept.has(candidate.job ?? ""));
    for (const old of finished.slice(0, Math.max(0, finished.length - KEEP_DONE))) data.tasks.splice(data.tasks.indexOf(old), 1);
  }

  function addAgent(command: AgentCommand, at: number): Job | null {
    const job = agents.submit(command, at);
    if (job) trimJobs();
    return job;
  }

  function claim(worker: string, at: number): ClaimResult {
    const entry = join(worker, at);
    // A node only asks for work when it is idle, so anything it still holds
    // was dropped by an earlier run of it that died.
    for (const task of held(worker)) release(task, at);
    if (entry.leaving) {
      data.workers.splice(data.workers.indexOf(entry), 1);
      log(at, `${worker} finished its work and left`);
      return { task: null, leave: true };
    }
    const task = pick(worker);
    if (!task) return { task: null };
    task.status = "claimed";
    task.worker = worker;
    task.runs.push({ worker, start: at, heardAt: at, end: null, from: task.progress, to: task.progress, outcome: "running" });
    const from = task.lostBy.at(-1);
    // An agent step's input is the person's own words, and events are shown to everyone.
    const named = task.kind === "agent" ? task.id : `${task.id} (${task.input})`;
    log(at, from ? `${worker} resumed ${named} at ${percent(task.progress)}, lost by ${from}` : `${worker} claimed ${named}`);
    // On the orchestrator the result is not copied on its way to the board, and the board's loop
    // must not be able to change the queue's own step.
    if (task.kind === "agent") return structuredClone({ task, agent: agents.context(task) });
    return { task };
  }

  // A busy node reports how far it got. Returns false if the step is no longer its own.
  function progress(worker: string, id: string, value: number, at: number, found?: Found, partial?: Json): boolean {
    const task = data.tasks.find((candidate) => candidate.id === id);
    if (!task || task.status !== "claimed" || task.worker !== worker) return false;
    // A live step's findings grow as it reads, so each report replaces the last.
    if (found) task.found = found;
    if (partial !== undefined) task.partial = partial;
    // A value that is not a finite number moves nothing: NaN would be kept on the leader and turn into null
    // on the followers, which read the command as JSON, and a saved log holds such a beat as null, which
    // still counted as a beat before. So the beat counts, and every copy keeps the bar where it was.
    if (Number.isFinite(value)) task.progress = Math.min(Math.max(task.progress, value), 0.99);
    const run = currentRun(task);
    run.to = task.progress;
    run.heardAt = at;
    return true;
  }

  // Only the worker holding the claim can finish the task. A worker that lost
  // its lease and comes back late gets null here, so it cannot overwrite the new owner.
  // An agent step ends with its last turn instead.
  function complete(worker: string, id: string, at: number, output?: StepOutput): Task | null {
    const task = data.tasks.find((candidate) => candidate.id === id);
    if (!task || task.kind || task.status !== "claimed" || task.worker !== worker) return null;
    finishRun(task, at);
    // The output holds everything the checkpoint did.
    delete task.partial;
    if (task.skill || task.source || task.rank) task.output = output ?? { summary: "Finished without a result", short: "Done", data: null };
    log(at, `${worker} completed ${task.id}`);

    const job = data.jobs.find((candidate) => candidate.id === task.job);
    const steps = data.tasks.filter((candidate) => candidate.job === task.job);
    if (job?.plan) {
      // The stage is done when its last step is; the orchestrator then plans the next from what came back.
      if (steps.every((step) => step.status === "done")) startStage(job, job.plan.stage + 1, at);
    } else if (job) {
      // A refresh's ranking may add steps now, which then keep the job open.
      planRank(job, at);
      const all = data.tasks.filter((candidate) => candidate.job === job.id);
      if (all.every((step) => step.status === "done")) {
        job.doneAt = at;
        job.nodes = nodesOf(all);
        log(at, `${job.id} done in ${((at - job.queuedAt) / 1000).toFixed(1)} s on ${job.nodes} nodes`);
      }
    }

    trimTasks();
    return task;
  }

  // The orchestrator decided this node has been quiet too long. Its steps go back in the queue.
  function expire(worker: string, at: number): void {
    const entry = workerById(worker);
    if (!entry?.alive) return;
    entry.alive = false;
    log(at, `${worker} stopped responding`);
    for (const task of held(worker)) release(task, at);
    // It was already on its way out, so it is not coming back.
    if (entry.leaving) data.workers.splice(data.workers.indexOf(entry), 1);
  }

  // Remove: a working node finishes its step first; a dead one is dropped now.
  // Returns false when no other node would be left working. Removals go through
  // the log one at a time, so two at once cannot both take the last two nodes.
  function leave(worker: string, at: number): boolean {
    const entry = workerById(worker);
    if (!entry) return true;
    if (!entry.alive) {
      data.workers.splice(data.workers.indexOf(entry), 1);
      log(at, `${worker} removed`);
      return true;
    }
    if (entry.leaving) return true;
    if (!data.workers.some((other) => other !== entry && other.alive && !other.leaving)) return false;
    entry.leaving = true;
    log(at, `${worker} will leave after its current step`);
    return true;
  }

  function apply(command: Command): unknown {
    const at = command.at as number;
    const worker = command.worker as string;
    switch (command.type) {
      case "noop":
        data.terms.push({ term: command.term as number, orchestrator: command.orchestrator as string, at });
        if (data.terms.length > KEEP_EVENTS) data.terms.shift();
        log(at, `${command.orchestrator} elected orchestrator for term ${command.term}`);
        return null;
      case "config":
        // A new cluster's first entry has no time, since every member writes it the same; its joins say the same thing.
        if (at !== undefined) log(at, `Members are now ${(command.members as string[]).join(", ") || "none"}`);
        return null;
      case "job":
      case "plan":
      case "agent": {
        // The gateway sends a request again when the orchestrator died before answering it, so a request
        // the queue already took gets back the job it made instead of making a second one.
        const seen = data.requests.find((request) => request.id === command.requestId);
        if (seen) return data.jobs.find((job) => job.id === seen.job) ?? null;
        const job =
          command.type === "job"
            ? addJob(command.name as string, command.steps as string[], command.then as string | undefined, at, command.fetch as { sources: string[]; asker: string | null } | undefined, command.rank === true)
            : command.type === "plan"
              ? addPlan(command.scenario as string, command.prompt as string, (command.pace as number) || 1, at, command.context as Json | undefined)
              : addAgent(command as unknown as AgentCommand, at);
        // An agent request with fields of the wrong kind makes nothing.
        if (!job) return null;
        if (typeof command.requestId === "string") data.requests.push({ id: command.requestId, job: job.id });
        if (data.requests.length > KEEP_REQUESTS) data.requests.shift();
        return job;
      }
      case "cancel":
        return cancel(command.job as string, at);
      case "claim":
        return claim(worker, at);
      case "progress":
        return progress(worker, command.task as string, command.progress as number, at, command.found as Found | undefined, command.partial as Json | undefined);
      case "complete":
        return complete(worker, command.task as string, at, command.output as StepOutput | undefined);
      case "expire":
        return expire(worker, at);
      case "leave":
        return leave(worker, at);
      case "turn": {
        const accepted = agents.turn(command as unknown as TurnCommand, at);
        // A turn can finish a step, the way complete() does for other steps.
        trimTasks();
        return accepted;
      }
      case "decide":
        return agents.decide(command as unknown as DecideCommand, at);
      case "action":
        return agents.action(command as unknown as ActionCommand, at);
      case "sweep":
        return agents.sweep(at);
      case "reminder-save": {
        const sid = command.sid as string;
        const reminder = command.reminder as Reminder;
        if (!/^[0-9a-f]{64}$/.test(sid) || !reminder || typeof reminder.id !== "string") return false;
        pruneReminders(at);
        const reminders = data.reminders[sid] ?? [];
        const index = reminders.findIndex((entry) => entry.id === reminder.id);
        if (index < 0 && (reminders.length >= MAX_REMINDERS_PER_SESSION || reminderCount() >= MAX_REMINDERS_TOTAL)) return false;
        if (index >= 0) reminders[index] = reminder;
        else reminders.push(reminder);
        data.reminders[sid] = reminders;
        return reminder;
      }
      case "reminder-clear": {
        const sid = command.sid as string;
        const id = command.reminderId as string;
        if (!/^[0-9a-f]{64}$/.test(sid) || typeof id !== "string") return false;
        pruneReminders(at);
        data.reminders[sid] = (data.reminders[sid] ?? []).filter((entry) => entry.id !== id);
        if (!data.reminders[sid].length) delete data.reminders[sid];
        return true;
      }
      default:
        return null;
    }
  }

  // Whether a claim from this worker would change anything. An idle node asks
  // twice a second, and most of those asks do not need to go through the log.
  function claimChangesState(worker: string): boolean {
    const entry = workerById(worker);
    return !entry || !entry.alive || entry.leaving || held(worker).length > 0 || pick(worker) !== undefined;
  }

  function state() {
    const workers = data.workers.map((worker) => {
      const current = held(worker.id)[0];
      return { ...worker, current: current?.id ?? null, takenFrom: current?.lostBy.at(-1) ?? null };
    });
    // Newest first, the way the Cluster view shows them. Every open page reads this, so a refresh's
    // handle and an agent step's tool handle stay out: a board gets them with the step it claims, and nothing else needs them.
    // An agent step's turns, goal and answer stay out too: they are most of the queue, and only the job's
    // owner reads them, from agentJob. The Cluster view only needs how many turns a step took.
    // Proposed writes are here for their owner's page: the gateway keeps them, like an agent job's prompt, from everyone else.
    const tasks = data.tasks.map(({ asker: _asker, cap: _cap, turns, goal: _goal, answer: _answer, ...task }) => (turns ? { ...task, turnCount: turns.length } : task));
    return { tasks, jobs: data.jobs, workers, terms: data.terms, events: [...data.events].reverse(), actions: data.actions };
  }

  return {
    apply,
    claimChangesState,
    state,
    agentDue: agents.due,
    agentJob: agents.detail,
    save: () => structuredClone(data),
    load: (saved: unknown) => {
      data = structuredClone(saved as Data);
      // A queue saved before requests were kept has none.
      data.requests ??= [];
      data.reminders ??= {};
      // And one saved before agent jobs has no actions.
      data.actions ??= [];
      data.nextAction ??= 1;
    },
    reminders: (sid: string) => structuredClone(data.reminders[sid] ?? []),
  };
}

export type Queue = ReturnType<typeof createQueue>;
