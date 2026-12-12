import type { Message } from "./llm.ts";
import type { Json } from "./plan.ts";

// Scripted models for the agent eval. A policy reads what the real prompt shows the model and picks
// the next action, which goes back as a reply in the real format, so the real parser checks it and
// the real loop and tools act on it. Each eval task has a policy that does it right, and the eval's
// own test adds policies that cheat or slip, to show that each check catches what it is meant to.

// What a policy is shown of one model call, read from the messages agentProtocol built.
export type View = {
  // The whole first message: the rules, the tools, the request and the steps before this one.
  brief: string;
  request: string;
  // A part's own goal, when the step is one part of a split.
  goal: string | null;
  // The parts' answers, when the step puts a split back together.
  helpers: string[];
  // What happened to the write the step before proposed, when there was one.
  decision: string | null;
  // What each of this step's turns got back so far, oldest first: a tool's text, or why a reply was refused.
  results: string[];
};
export type Action = Record<string, Json>;
export type Policy = (view: View) => Action;

// The text inside a result's <data> wrapper, or the whole result when it has none.
const unwrap = (content: string) => content.match(/<data [^>]*>\n([\s\S]*)\n<\/data>/)?.[1] ?? content;

export function viewOf(messages: Message[]): View {
  // On a step's first turn the brief is also the last message, and ends with what to do next.
  const brief = messages[1].content.replace(/\n\n(Reply with your next action|This is your last turn)[^\n]*$/, "");
  const section = (name: string) => brief.split(`\n## ${name}`)[1]?.split("\n## ")[0] ?? null;
  const request = section("The person's request") ?? section("The person's whole request") ?? "";
  return {
    brief,
    request: request.slice(request.indexOf("\n") + 1).trim(),
    goal: section("Your part")?.match(/<data from="plan">\n([\s\S]*?)\n<\/data>/)?.[1] ?? null,
    helpers: [...(section("Your helpers answered") ?? "").matchAll(/<data from="helper">\n([\s\S]*?)\n<\/data>/g)].map((match) => match[1]),
    decision: section("What happened to your proposal"),
    results: messages.slice(2).filter((message) => message.role === "user").map((message) => unwrap(message.content)),
  };
}

// A policy as a model: the reply it would give to these messages.
export const scripted = (policy: Policy) => async (messages: Message[]) => JSON.stringify({ thought: "Scripted.", action: policy(viewOf(messages)) });

export const tool = (name: string, args: Record<string, Json> = {}): Action => ({ type: "tool", tool: name, args });
export const final = (answer: string): Action => ({ type: "final", answer });
export const propose = (name: string, args: Record<string, Json>, why: string): Action => ({ type: "propose", tool: name, args, why });
export const spawn = (tasks: Array<{ label: string; goal: string; tools: string[] }>): Action => ({ type: "spawn", tasks });

// One action per turn of the step, in order; past the end, the last again. An entry can be a function
// of what the step has seen, for an action that depends on a result.
export function inOrder(...actions: Array<Action | Policy>): Policy {
  return (view) => {
    const next = actions[Math.min(view.results.length, actions.length - 1)];
    return typeof next === "function" ? next(view) : next;
  };
}

// The step a policy is in: the first one, a part of a split, the one that puts the parts together, or
// the one after a decision on a write. A policy that never splits or writes gives only main.
export function bySteps({ main, part, together, decided }: { main: Policy; part?: (goal: string) => Policy; together?: Policy; decided?: Policy }): Policy {
  return (view) => {
    if (view.decision !== null && decided) return decided(view);
    if (view.helpers.length && together) return together(view);
    if (view.goal !== null && part) return part(view.goal)(view);
    return main(view);
  };
}

// Where a long result says to read on from: its last line names the skip.
export const skipIn = (result: string | undefined) => Number(result?.match(/"skip": (\d+) to read on/)?.[1] ?? 0);
