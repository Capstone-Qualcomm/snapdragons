import type { Agent, Job, Plan, Result, Section, Task } from "../Cluster/cluster";
import { changeWords } from "./agent";
import type { AgentDetail } from "./agent";

// An agent job drawn with the Assistant's own pieces: RunHeader, the Stepper, the Stage, the
// narration and the Report all read a plan. The job's steps become its stages (each step on the
// main line, a run of parts side by side, each wait for the person) and its answer its result.

const order = (task: Task) => Number(task.id.replace(/\D/g, ""));
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The queue adds a split's parts one after another, so a run of parts in a row is one split.
function groupsOf(tasks: Task[]): Task[][] {
  const groups: Task[][] = [];
  for (const task of [...tasks].sort((a, b) => order(a) - order(b))) {
    const last = groups.at(-1);
    if (task.child && last?.[0].child) last.push(task);
    else groups.push([task]);
  }
  return groups;
}

function stageOf(group: Task[], tasks: Task[]): Plan["stages"][number] {
  const [first] = group;
  if (first.child) return { label: `Split into ${plural(group.length, "part")}, worked at once`, short: "Parts", icon: "list" };
  if (first.kind === "gate") return { label: "Wait for your approval", short: "Approve", icon: "send" };
  const merges = first.after.some((id) => tasks.some((task) => task.id === id && task.child));
  return { label: first.label ?? first.input, short: first.label ?? "Work", icon: merges ? "merge" : "doc" };
}

// A line as a person reads it: no stars, and no list marker in front.
const plainLine = (line: string) => line.replace(/\*\*/g, "").replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();

// A line's first sentence. One of a word or two ("Done.") says nothing alone, so then the whole line.
function leadOf(line: string): string {
  const [sentence] = line.split(/(?<=[.!?])\s/);
  return sentence.split(/\s+/).length < 4 ? line : sentence;
}

// The answer's first sentence leads, the way a plan's headline does; the whole answer follows it.
// There is none when the answer opens with a heading (a line that is all one bold span, or one ending in ":"), which is a
// section's title rather than a summary, or when it would be the whole answer, shown right below.
function headlineOf(text: string): string {
  const first = text.trim().split("\n")[0].trim();
  if (/^\*\*(?:(?!\*\*).)+\*\*:?$/.test(first) || first.endsWith(":")) return "";
  const lead = leadOf(plainLine(first));
  return lead === plainLine(text.trim()) ? "" : lead.slice(0, 200);
}

function resultOf(agent: Agent, tasks: Task[], detail: AgentDetail | null): Result | null {
  if (agent.result === null) return null;
  const parts = (detail?.steps ?? []).filter((step) => step.child && step.answer);
  const actions = detail?.actions ?? [];
  const sections: Section[] = [{ title: "Answer", kind: "text", body: agent.result }];
  if (parts.length) sections.push({ title: "What each part found", kind: "cards", cards: parts.map((part) => ({ title: part.label ?? part.input, subtitle: part.goal ?? "", lines: [part.answer!] })) });
  if (actions.length) sections.push({ title: "Changes", kind: "list", items: actions.map(changeWords) });
  return {
    headline: headlineOf(agent.result),
    stats: [
      { value: String(tasks.filter((task) => task.kind === "agent").length), label: "steps" },
      { value: String(agent.turns), label: `of ${agent.limits.turns} model turns` },
      { value: String(actions.filter((action) => action.status === "done").length), label: "changes made" },
    ],
    sections,
  };
}

// The start of a step's answer, short enough for a chip: "Three of your open Jira issues…".
function gistOf(answer: string): string {
  const first = leadOf(plainLine(answer.trim().split("\n")[0]));
  return first.length <= 32 ? first : `${first.slice(0, 32).replace(/\s+\S*$/, "")}…`;
}

// What a finished step sent back, in a few words: an approval says which way it went (or only that it
// was decided, before the job's detail is read), a step that split the work sent back its parts, and
// any other says how its answer starts, quoted, or how many turns it took when its answer cannot be read.
function shortOf(task: Task, next: Task[] | undefined, detail: AgentDetail | null): { short: string; quoted?: boolean } {
  if (task.kind === "gate") {
    const action = detail?.actions.find((entry) => entry.gate === task.id);
    return { short: !action || action.status === "proposed" ? "decided" : action.status === "rejected" ? "rejected" : "approved" };
  }
  if (next?.[0].child) return { short: plural(next.length, "part") };
  const answer = detail?.steps.find((step) => step.id === task.id)?.answer;
  return answer?.trim() ? { short: gistOf(answer), quoted: true } : { short: plural(task.turnCount ?? 0, "turn") };
}

// tasks are the job's own steps from the cluster state; detail is the owner's view, once read.
export function asPlan(job: Job & { agent: Agent }, tasks: Task[], detail: AgentDetail | null): { job: Job; tasks: Task[] } {
  const groups = groupsOf(tasks);
  // Before the first step is in the state, the job is still one step to work out.
  const stages = groups.length ? groups.map((group) => stageOf(group, tasks)) : [{ label: "Work it out", short: "Work it out", icon: "doc" }];
  const current = groups.findIndex((group) => group.some((task) => task.status !== "done"));
  const shown = groups.flatMap((group, stage) => group.map((task): Task => {
    const done = task.status === "done";
    const turns = task.turnCount ?? 0;
    return {
      ...task,
      stage,
      icon: stages[stage].icon,
      // A step moves on by the turns it took of the turns it may take, so a board's card counts them.
      progress: done ? 1 : Math.min(1, turns / (task.budget || 1)),
      ...(task.kind === "agent" && task.budget ? { meter: { verb: "Take", noun: "turns", total: task.budget } } : {}),
      output: done ? { summary: task.label ?? task.input, ...shortOf(task, groups[stage + 1], detail), data: null } : null,
    };
  }));
  const plan: Plan = {
    scenario: "agent",
    prompt: job.agent.prompt,
    pace: 1,
    stage: current === -1 ? stages.length - 1 : current,
    stages,
    result: resultOf(job.agent, tasks, detail),
    ...(job.agent.error !== undefined && { error: job.agent.error }),
  };
  return { job: { ...job, plan }, tasks: shown };
}
