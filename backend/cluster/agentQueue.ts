import { DEFAULT_LIMITS, MAX_ANSWER, MAX_OBSERVATION, MAX_REPLY, MAX_TIME_ZONE, partsPayable } from "./agent.ts";
import type { AgentCommand, AgentContext, Decision, Limits, PartAnswer, TurnCommand, TurnRec, Yield } from "./agent.ts";
import type { Data, Job, Task } from "./queue.ts";

// The queue's side of agent jobs: what applying an agent, turn, decide, action or sweep command
// does to the queue's data. Like the rest of the queue it only reads the command and the data,
// never a clock or the network, so every node that applies the same log ends up the same.

// A board's word for what it sends is not enough, so a split's parts and a proposal's arguments
// are held to the sizes the board's own checks allow.
const MAX_LABEL = 40;
const MAX_GOAL = 1000;

// What the agent side needs from the queue. data is read on every call, since loading a saved
// queue replaces it.
export type AgentSeam = {
  data: () => Data;
  log: (at: number, text: string) => void;
  // Ending a step and counting a job's boards, done the same way as for every other step.
  finishRun: (task: Task, at: number) => void;
  nodesOf: (steps: Task[]) => number;
};

const cut = (text: string, max: number) => text.slice(0, max);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";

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

// Why the job cannot take one more turn, or null if it can. The step budgets keep a working board
// well inside the job's own limit, so that check only stops a board that ignores its budget.
function overLimit(job: Job, at: number): string | null {
  const { turns, limits } = job.agent!;
  if (turns + 1 > limits.turns) return `It used all ${limits.turns} turns.`;
  return null;
}

export function createAgentQueue({ data, log, finishRun, nodesOf }: AgentSeam) {
  const taskById = (id: string) => data().tasks.find((task) => task.id === id);
  const jobById = (id: string | null) => data().jobs.find((job) => job.id === id);
  const stepsOf = (job: Job) => data().tasks.filter((task) => task.job === job.id);

  function addTask(job: Job, input: string, fields: Partial<Task>): Task {
    const task: Task = { id: `T-${data().nextTask++}`, input, status: "queued", worker: null, lostBy: [], job: job.id, after: [], progress: 0, runs: [], ...fields };
    data().tasks.push(task);
    return task;
  }

  const addStep = (job: Job, input: string, fields: Partial<Task>) => addTask(job, input, { kind: "agent", turns: [], ...fields });

  // Turns the job can still hand out: its limit, less what its finished steps took and what its
  // unfinished ones were given, so a step that answers early gives back what it did not use. ending
  // is the step whose last turn is being taken, counted with that turn.
  function spare(job: Job, ending: Task, taken: number): number {
    const steps = stepsOf(job).filter((step) => step.kind === "agent");
    return job.agent!.limits.turns - steps.reduce((sum, step) => sum + (step === ending ? taken : step.status === "done" ? step.turns!.length : step.budget!), 0);
  }

  function submit(command: AgentCommand, at: number): Job {
    const { owner, prompt, tools, cap } = command;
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
      agent: { owner, prompt, tools, limits, turns: 0, steps: 1, waitedMs: 0, waitingSince: null, result: null, ...(zoned && { timeZone }) },
    };
    data().jobs.push(job);
    addStep(job, `Work out: ${cut(prompt, 80)}`, { label: "Work it out", tools, cap, budget: Math.min(limits.stepTurns, limits.turns) });
    // The prompt is the person's own words, and events are shown to everyone.
    log(at, `${job.id} queued as an agent job`);
    return job;
  }

  function fail(job: Job, reason: string, at: number): void {
    job.agent!.error = reason;
    job.doneAt = at;
    data().tasks = data().tasks.filter((task) => task.job !== job.id || task.status === "done");
    log(at, `${job.id} stopped: ${reason}`);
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
    return null;
  }

  // A turn is taken only from the board holding the step, in its current claim, in order. The same
  // turn sent again (the board did not hear back the first time) is accepted without being kept twice.
  // False tells the board the step is no longer its own, or that the job has just ended.
  function turn(command: TurnCommand, at: number): boolean {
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

    const { rec } = command;
    const kept: TurnRec = { ...rec, n: command.n, run: command.run, worker: command.worker, reply: cut(rec.reply, MAX_REPLY), ...(rec.observation !== undefined && { observation: cut(rec.observation, MAX_OBSERVATION) }) };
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
    if (yielded.kind !== "final") return;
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

  // What a step waited on: its parts' answers, or the decision on a write. Read from the steps and
  // writes the job already keeps, so nothing is held twice in the log.
  function waitedOn(task: Task, steps: Task[]): { children?: PartAnswer[]; decision?: Decision } {
    const before = steps.filter((step) => task.after.includes(step.id));
    const children = before.filter((step) => step.child).map((step) => ({ label: step.label!, goal: step.goal!, answer: step.answer ?? "No answer." }));
    return { ...(children.length > 0 && { children }) };
  }

  // Everything a board needs to write the step's prompt: the request, what the main line did
  // before, and what the step was waiting on.
  function context(task: Task): AgentContext {
    const job = jobById(task.job)!;
    const agent = job.agent!;
    const steps = stepsOf(job);
    const history = steps.filter((step) => step.kind === "agent" && !step.child && step.status === "done").map((step) => ({ task: step.label!, turns: step.turns! }));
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

  return { submit, turn, context };
}
