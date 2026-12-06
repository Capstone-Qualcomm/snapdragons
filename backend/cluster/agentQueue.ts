import { DEFAULT_LIMITS, MAX_TIME_ZONE } from "./agent.ts";
import type { AgentCommand, AgentContext, Limits } from "./agent.ts";
import type { Data, Job, Task } from "./queue.ts";

// The queue's side of agent jobs: what applying an agent, turn, decide, action or sweep command
// does to the queue's data. Like the rest of the queue it only reads the command and the data,
// never a clock or the network, so every node that applies the same log ends up the same.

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

export function createAgentQueue({ data, log, finishRun, nodesOf }: AgentSeam) {
  const jobById = (id: string | null) => data().jobs.find((job) => job.id === id);
  const stepsOf = (job: Job) => data().tasks.filter((task) => task.job === job.id);

  function addTask(job: Job, input: string, fields: Partial<Task>): Task {
    const task: Task = { id: `T-${data().nextTask++}`, input, status: "queued", worker: null, lostBy: [], job: job.id, after: [], progress: 0, runs: [], ...fields };
    data().tasks.push(task);
    return task;
  }

  const addStep = (job: Job, input: string, fields: Partial<Task>) => addTask(job, input, { kind: "agent", turns: [], ...fields });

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
    addStep(job, `Work out: ${cut(prompt, 80)}`, { label: "Work it out", tools, cap });
    // The prompt is the person's own words, and events are shown to everyone.
    log(at, `${job.id} queued as an agent job`);
    return job;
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
      turnsLeft: agent.limits.stepTurns - task.turns!.length,
      stepsLeft: agent.limits.steps - agent.steps,
      turnsSpare: agent.limits.turns - agent.turns,
      history,
    };
  }

  return { submit, context };
}
