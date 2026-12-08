import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_OBSERVATION } from "./agent.ts";
import type { AgentContext, LoopDeps, ToolSpec, TurnCommand, TurnRec } from "./agent.ts";
import { Gone, runStep } from "./agentLoop.ts";
import type { ClaimedStep } from "./agentLoop.ts";
import { turnSha } from "./agentProtocol.ts";
import { specsFor } from "./agentTools.ts";
import type { Json } from "./plan.ts";
import type { Message } from "./llm.ts";
import { createQueue } from "./queue.ts";
import type { ClaimResult } from "./queue.ts";
import type { Command } from "./raft.ts";

const MANIFEST: ToolSpec[] = [
  { name: "jira.my_issues", source: "jira", write: false, description: "Jira issues assigned to the person.", params: {}, required: [] },
  { name: "slack.messages", source: "slack", write: false, description: "Recent Slack messages.", params: {}, required: [] },
  { name: "slack.thread", source: "slack", write: false, description: "One Slack message with its replies.", params: { id: { type: "string", description: "The message id." } }, required: ["id"] },
  { name: "notion.pages", source: "notion", write: false, description: "The person's Notion pages.", params: {}, required: [] },
  { name: "slack.send", source: "slack", write: true, description: "Reply in a Slack thread.", params: { id: { type: "string", description: "The message id." }, text: { type: "string", description: "What to say." } }, required: ["id", "text"] },
];
const TOOLS = MANIFEST.map((tool) => tool.name);

const context = (extra: Partial<AgentContext> = {}): AgentContext => ({ job: "J-1", prompt: "What is blocking my sprint?", askedAt: 0, goal: null, tools: TOOLS, cap: "cap-1", child: false, turnsLeft: 12, stepsLeft: 7, turnsSpare: 40, history: [], ...extra });
const step = (turns: TurnRec[] = [], runs = 1): ClaimedStep => ({ worker: "Q-02", turns, runs: Array.from({ length: runs }, () => ({})) });

const reply = (action: Record<string, Json>) => JSON.stringify({ thought: "next", action });
const tool = (name: string, args: Record<string, Json> = {}) => reply({ type: "tool", tool: name, args });
const final = (answer: string) => reply({ type: "final", answer });

// A scripted model answers each call with the next entry: a reply, an error to throw, or a function of the call.
type Script = Array<string | Error | ((messages: Message[], signal: AbortSignal) => Promise<string>)>;

function fakes(script: Script, { results, ...overrides }: Partial<LoopDeps> & { results?: Record<string, { ok: boolean; text: string }> } = {}) {
  const prompts: Message[][] = [];
  const toolCalls: string[] = [];
  const commits: Array<Omit<TurnCommand, "type" | "worker" | "task">> = [];
  let clock = 1000;
  const deps: LoopDeps = {
    manifest: async () => ({ tools: MANIFEST, about: [] }),
    model: async (messages, signal) => {
      prompts.push(messages);
      const next = script.shift();
      if (next === undefined) throw new Error("The script ran out.");
      if (next instanceof Error) throw next;
      return typeof next === "string" ? next : next(messages, signal);
    },
    tool: async (name) => {
      toolCalls.push(name);
      return results?.[name] ?? { ok: true, text: `${name} result ${toolCalls.length}` };
    },
    commit: async (command) => {
      commits.push(command);
      return true;
    },
    now: () => (clock += 5),
    ...overrides,
  };
  return { deps, prompts, toolCalls, commits };
}

// One committed turn in a line: "3/1 tool jira.my_issues ok", "4/1 final → final".
const line = ({ n, run, rec, yield: ending }: Omit<TurnCommand, "type" | "worker" | "task">) =>
  [`${n}/${run}`, rec.kind, rec.tool, rec.ok === undefined ? undefined : rec.ok ? "ok" : "failed", ending && `→ ${ending.kind}`].filter(Boolean).join(" ");
const lines = (commits: Array<Omit<TurnCommand, "type" | "worker" | "task">>) => commits.map(line);
const answerOf = (commits: Array<Omit<TurnCommand, "type" | "worker" | "task">>) => {
  const ending = commits.at(-1)?.yield;
  return ending?.kind === "final" ? ending.answer : assert.fail(`no final answer: ${JSON.stringify(ending)}`);
};
const signal = () => new AbortController().signal;

test("tool, tool, final: each turn is committed in order with its record", async () => {
  const { deps, commits } = fakes([tool("jira.my_issues"), tool("slack.thread", { id: "C1:2" }), final("Two issues block the sprint.")]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 tool jira.my_issues ok", "2/1 tool slack.thread ok", "3/1 final → final"]);
  assert.equal(answerOf(commits), "Two issues block the sprint.");
  const first = commits[0].rec;
  assert.equal(first.worker, "Q-02");
  assert.equal(first.observation, "jira.my_issues result 1");
  assert.equal(first.sha, turnSha(first.reply, first.observation));
  assert.equal(first.ms, 5, "from the injected clock");
  assert.equal(commits[2].rec.observation, undefined);
});

test("a step taken over resumes after its committed turns and never asks the model for them again", async () => {
  const done = [1, 2].map((n): TurnRec => ({ n, run: 1, worker: "Q-03", kind: "tool", tool: "jira.my_issues", ok: true, reply: tool("jira.my_issues"), observation: `issues ${n}`, sha: "s", ms: 1 }));
  const { deps, commits, prompts } = fakes([final("Done.")]);
  await runStep(step(done, 2), context({ turnsLeft: 10 }), deps, signal(), { backoffMs: 1 });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].map((message) => message.role).join(" "), "system user assistant user assistant user", "the committed turns are replayed");
  assert.deepEqual(lines(commits), ["3/2 final → final"]);
});

test("a bad reply gets a repair turn with the reason, and the model's next reply carries on", async () => {
  const { deps, commits, prompts } = fakes(["", tool("jira.search"), tool("jira.my_issues"), final("Done.")]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 repair failed", "2/1 repair failed", "3/1 tool jira.my_issues ok", "4/1 final → final"]);
  assert.equal(commits[0].rec.observation, "empty reply");
  assert.match(prompts[2].at(-1)!.content, /^Your last reply could not be used: Unknown tool "jira\.search"/);
});

test("a third bad reply in a row ends the step with the reason, counting repairs committed before a takeover", async () => {
  const { deps, commits } = fakes(["nope", "still nope", "never"]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 repair failed", "2/1 repair failed", "3/1 final → final"]);
  assert.match(answerOf(commits), /^I could not work out a valid next step: Your reply was not JSON/);

  const repaired = commits.slice(0, 2).map((command) => command.rec);
  const resumed = fakes(["again not JSON"]);
  await runStep(step(repaired, 2), context(), resumed.deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(resumed.commits), ["3/2 final → final"]);
});

test("a step that gives up on bad replies still passes on what its tools found, as a failure", async () => {
  const { deps, commits } = fakes([tool("jira.my_issues"), tool("slack.messages"), "nope", "still nope", "never"]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 tool jira.my_issues ok", "2/1 tool slack.messages ok", "3/1 repair failed", "4/1 repair failed", "5/1 final → final"]);
  assert.deepEqual(commits[4].yield, { kind: "final", answer: 'I could not work out a valid next step: Your reply was not JSON. Reply with only one JSON object: {"thought": "…", "action": {…}}.\nSo far: slack.messages result 2', failed: true });
});

test("a write called as a tool is refused without running it, and the model then proposes it", async () => {
  const args = { id: "C1:2", text: "On it" };
  const { deps, commits, toolCalls } = fakes([tool("slack.send", args), reply({ type: "propose", tool: "slack.send", args, why: "You asked me to reply." })]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 tool slack.send failed", "2/1 propose slack.send → propose"]);
  assert.equal(commits[0].rec.observation, "That tool changes something, so propose it instead.");
  assert.deepEqual(toolCalls, []);
  assert.deepEqual(commits[1].yield, { kind: "propose", tool: "slack.send", args, why: "You asked me to reply." });
});

test("a proposal the tool's own check refuses is a repair turn, not a card, and the corrected one is proposed", async () => {
  const manifest = [...MANIFEST, ...specsFor(["jira.update_issue"])];
  const propose = (args: Record<string, Json>) => reply({ type: "propose", tool: "jira.update_issue", args, why: "You asked me to close it." });
  const { deps, commits } = fakes([propose({ key: "APP-12" }), propose({ key: "APP-12", transitionId: "31" })], { manifest: async () => ({ tools: manifest, about: [] }) });
  await runStep(step(), context({ tools: manifest.map((spec) => spec.name) }), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 repair failed", "2/1 propose jira.update_issue → propose"]);
  assert.match(commits[0].rec.observation!, /^Give at least one change: transitionId, /);
  assert.equal(commits[0].yield, undefined, "nothing is put to the person");
});

test("a spawn ends the step with its children, each given the step's read tools unless it named some", async () => {
  const { deps, commits } = fakes([reply({ type: "spawn", tasks: [{ label: "Jira", goal: "List my issues.", tools: ["jira.my_issues"] }, { label: "Slack", goal: "Find the thread." }] })]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 spawn → spawn"]);
  assert.deepEqual(commits[0].yield, {
    kind: "spawn",
    children: [
      { label: "Jira", goal: "List my issues.", tools: ["jira.my_issues"] },
      { label: "Slack", goal: "Find the thread.", tools: ["jira.my_issues", "slack.messages", "slack.thread", "notion.pages"] },
    ],
  });
});

test("when the queue says the step is no longer this board's, the loop stops at once", async () => {
  const { deps, commits, prompts } = fakes([tool("jira.my_issues"), final("Done.")]);
  deps.commit = async (command) => {
    commits.push(command);
    return false;
  };
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.equal(commits.length, 1);
  assert.equal(prompts.length, 1);
});

test("a commit that throws is sent again unchanged until it lands, and the step carries on", async () => {
  let failures = 2;
  const { deps, commits } = fakes([tool("jira.my_issues"), final("Done.")]);
  deps.commit = async (command) => {
    commits.push(command);
    if (command.n === 1 && failures-- > 0) throw new Error("There is no orchestrator right now.");
    return true;
  };
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 tool jira.my_issues ok", "1/1 tool jira.my_issues ok", "1/1 tool jira.my_issues ok", "2/1 final → final"]);
  assert.equal(new Set(commits.slice(0, 3).map((command) => command.rec.sha)).size, 1, "the same turn each time");
  assert.equal(commits[0], commits[2], "the very same command");
});

test("a model call that fails for a passing reason is tried again, and one that keeps failing ends the step", async () => {
  const busy = new Error("The model call failed (HTTP 503).");
  const flaky = fakes([busy, busy, final("Done.")]);
  await runStep(step(), context(), flaky.deps, signal(), { backoffMs: 1 });
  assert.equal(flaky.prompts.length, 3);
  assert.deepEqual(lines(flaky.commits), ["1/1 final → final"]);
  assert.equal(answerOf(flaky.commits), "Done.");

  const down = fakes([...Array(33).fill(busy), final("never asked")]);
  const startedAt = Date.now();
  await runStep(step(), context(), down.deps, signal(), { backoffMs: 1 });
  assert.equal(down.prompts.length, 33, "the first try and 32 more");
  // 1 + 2 + 4 + 29 × 8 = 239 pauses of backoffMs: about a minute at the default 250 ms.
  assert.ok(Date.now() - startedAt >= 239, `gave up after ${Date.now() - startedAt} ms`);
  assert.deepEqual(lines(down.commits), ["1/1 final → final"]);
  assert.equal(answerOf(down.commits), "Could not get an answer from the model: The model call failed (HTTP 503).");
  assert.equal(down.commits[0].rec.reply, "", "no reply was made up");

  const blocked = fakes([new Error("Model Armor blocked the prompt."), final("never asked")]);
  await runStep(step(), context(), blocked.deps, signal(), { backoffMs: 1 });
  assert.equal(blocked.prompts.length, 1, "a failure that would repeat is not tried again");
  assert.equal(answerOf(blocked.commits), "Could not get an answer from the model: Model Armor blocked the prompt.");
});

test("a tool that cannot be reached is tried again, then fails that turn only, and the model tries another way", async () => {
  let calls = 0;
  const down = fakes([tool("jira.my_issues"), tool("slack.messages"), final("Jira is down, but Slack says…")], { tool: async (name) => (name === "jira.my_issues" ? (calls++, Promise.reject(new TypeError("fetch failed"))) : { ok: true, text: "messages" }) });
  await runStep(step(), context(), down.deps, signal(), { backoffMs: 1 });
  assert.equal(calls, 33, "the first try and 32 more");
  assert.deepEqual(lines(down.commits), ["1/1 tool jira.my_issues failed", "2/1 tool slack.messages ok", "3/1 final → final"]);
  assert.equal(down.commits[0].rec.observation, "fetch failed", "the model is shown why, not a made-up result");
  assert.match(down.prompts[1].at(-1)!.content, /^The tool failed:\n<data tool="jira\.my_issues">\nfetch failed\n<\/data>/);
  assert.equal(answerOf(down.commits), "Jira is down, but Slack says…");

  // An error that would repeat is not tried again, and is a failed turn the same way.
  calls = 0;
  const broken = fakes([tool("jira.my_issues"), final("Jira would not answer.")], { tool: async () => (calls++, Promise.reject(new Error("The tool crashed."))) });
  await runStep(step(), context(), broken.deps, signal(), { backoffMs: 1 });
  assert.equal(calls, 1);
  assert.deepEqual(lines(broken.commits), ["1/1 tool jira.my_issues failed", "2/1 final → final"]);
  assert.equal(broken.commits[0].rec.observation, "The tool crashed.");
});

test("a read the app failed is run again when the model asks for it again, and only the step's turns bound how often", async () => {
  let calls = 0;
  const busy = { ok: false, text: "Jira did not answer in time (HTTP 504)." };
  const flaky = fakes([tool("jira.my_issues"), tool("jira.my_issues"), final("Two issues.")], { tool: async () => (++calls === 1 ? busy : { ok: true, text: "2 issues" }) });
  await runStep(step(), context(), flaky.deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(flaky.commits), ["1/1 tool jira.my_issues failed", "2/1 tool jira.my_issues ok", "3/1 final → final"]);
  assert.match(flaky.prompts[1].at(-1)!.content, /^The tool failed:\n<data tool="jira\.my_issues">\nJira did not answer in time \(HTTP 504\)\.\n<\/data>/);
  assert.equal(flaky.prompts[2].at(-1)!.content, '<data tool="jira.my_issues">\n2 issues\n</data>\n\nReply with your next action as one JSON object.');

  // A model that keeps asking for the same failing read runs out of the step's turns, as with any other loop.
  const stuck = fakes([tool("jira.my_issues"), tool("jira.my_issues"), tool("jira.my_issues")], { tool: async () => busy });
  await runStep(step(), context({ turnsLeft: 3 }), stuck.deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(stuck.commits), ["1/1 tool jira.my_issues failed", "2/1 tool jira.my_issues failed", "3/1 final → final"]);
  assert.deepEqual(stuck.commits[2].yield, { kind: "final", answer: "Ran out of turns before finding anything.", failed: true });
});

test("an abort during the model call commits nothing and calls no tool", async () => {
  const controller = new AbortController();
  // The model ignores the signal and answers anyway, as a slow call can.
  const { deps, commits, toolCalls } = fakes([async () => (controller.abort(), tool("jira.my_issues"))]);
  await runStep(step(), context(), deps, controller.signal, { backoffMs: 1 });
  assert.deepEqual(commits, []);
  assert.deepEqual(toolCalls, []);
});

test("an abort during a tool call commits nothing", async () => {
  const controller = new AbortController();
  const { deps, commits } = fakes([tool("jira.my_issues")], { tool: async () => (controller.abort(), { ok: true, text: "late" }) });
  await runStep(step(), context(), deps, controller.signal, { backoffMs: 1 });
  assert.deepEqual(commits, []);
});

test("an abort during a backoff ends the step at once", async () => {
  const controller = new AbortController();
  const { deps } = fakes([final("Done.")], { commit: async () => Promise.reject(new Error("There is no orchestrator right now.")) });
  setTimeout(() => controller.abort(), 30);
  const startedAt = Date.now();
  await runStep(step(), context(), deps, controller.signal, { backoffMs: 10_000 });
  assert.ok(Date.now() - startedAt < 1000, `took ${Date.now() - startedAt} ms`);
});

test("on its last turn the model is told to answer, and an answer ends the step", async () => {
  const { deps, commits, prompts } = fakes([final("All I found.")]);
  await runStep(step(), context({ turnsLeft: 1 }), deps, signal(), { backoffMs: 1 });
  assert.match(prompts[0].at(-1)!.content, /This is your last turn in this step\. Reply with a "final" action now/);
  assert.deepEqual(lines(commits), ["1/1 final → final"]);
  assert.equal(answerOf(commits), "All I found.");
});

test("a step that uses up its turns without answering fails with what it last found, and runs no last tool", async () => {
  const { deps, commits, prompts, toolCalls } = fakes([tool("jira.my_issues"), tool("slack.messages"), tool("notion.pages")]);
  await runStep(step(), context({ turnsLeft: 3 }), deps, signal(), { backoffMs: 1 });
  assert.equal(prompts.length, 3);
  assert.ok(!prompts[1].at(-1)!.content.includes("last turn"));
  assert.ok(prompts[2].at(-1)!.content.includes("last turn"));
  assert.deepEqual(toolCalls, ["jira.my_issues", "slack.messages"]);
  assert.deepEqual(lines(commits), ["1/1 tool jira.my_issues ok", "2/1 tool slack.messages ok", "3/1 final → final"]);
  assert.deepEqual(commits[2].yield, { kind: "final", answer: "Ran out of turns. So far: slack.messages result 2", failed: true });
});

const apps = (...names: string[]) => reply({ type: "apps", apps: names });

test("a step opens the apps it needs, is shown their tools from its next turn, and a board taking over shows the same", async () => {
  const { deps, commits, prompts, toolCalls } = fakes([apps("Slack", "notion"), tool("slack.thread", { id: "C1:2" }), final("Ana is waiting.")]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 apps", "2/1 tool slack.thread ok", "3/1 final → final"]);
  assert.deepEqual(toolCalls, ["slack.thread"], "opening apps runs no tool");
  const { rec } = commits[0];
  assert.deepEqual(rec.apps, ["slack", "notion"]);
  assert.equal(rec.observation, 'Open now: Slack, Notion. Their tools are listed in full under "## Tools" in the first message.');
  assert.equal(rec.sha, turnSha(rec.reply, rec.observation));
  assert.ok(!prompts[0][1].content.includes("- slack.thread:"), "nothing is open at first");
  assert.match(prompts[1][1].content, /\n- slack\.thread: .*\n {2}- id \(string, required\)/);
  assert.match(prompts[1][1].content, /\n- Jira: jira\.my_issues\.\n/);

  // Another board that takes the step over after the apps turn builds the same prompt from the log.
  const resumed = fakes([final("Ana is waiting.")]);
  await runStep(step([rec], 2), context({ turnsLeft: 11 }), resumed.deps, signal(), { backoffMs: 1 });
  assert.deepEqual(resumed.prompts[0], prompts[1]);
});

test("an empty or unknown choice of apps is a repair turn that says exactly what to send", async () => {
  const { deps, commits } = fakes([apps(), apps("trello"), apps("jira"), final("Done.")]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 repair failed", "2/1 repair failed", "3/1 apps", "4/1 final → final"]);
  assert.equal(commits[0].rec.observation, '"apps" must be a list of the apps to open, from: jira, slack, notion. Like {"type": "apps", "apps": ["jira"]}.');
  assert.equal(commits[1].rec.observation, '"trello" is not one of your apps here. Choose from: jira, slack, notion.');
});

test("a tool of an app that is not open runs when its arguments are right, and is told how to see them when not", async () => {
  const { deps, commits, toolCalls } = fakes([tool("slack.thread"), tool("slack.thread", { id: "C1:2" }), final("Done.")]);
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(commits), ["1/1 repair failed", "2/1 tool slack.thread ok", "3/1 final → final"]);
  assert.equal(commits[0].rec.observation, `slack.thread needs the argument "id" (string). To see slack.thread's arguments, open Slack with "apps".`);
  assert.deepEqual(toolCalls, ["slack.thread"]);
});

test("a step with nothing open can still answer on its last turn, and opening apps then is not an answer", async () => {
  const answered = fakes([final("Nothing needed.")]);
  await runStep(step(), context({ turnsLeft: 1 }), answered.deps, signal(), { backoffMs: 1 });
  assert.ok(answered.prompts[0][1].content.includes("Your tools come from these apps"));
  assert.equal(answerOf(answered.commits), "Nothing needed.");

  const opened = fakes([apps("jira"), apps("slack")]);
  await runStep(step(), context({ turnsLeft: 2 }), opened.deps, signal(), { backoffMs: 1 });
  assert.deepEqual(lines(opened.commits), ["1/1 apps", "2/1 final → final"]);
  assert.deepEqual(opened.commits[1].yield, { kind: "final", answer: "Ran out of turns before finding anything.", failed: true });
});

test("an observation longer than MAX_OBSERVATION is cut before it is hashed and committed", async () => {
  const { deps, commits } = fakes([tool("notion.pages"), final("Done.")], { results: { "notion.pages": { ok: true, text: "p".repeat(10_000) } } });
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  const { rec } = commits[0];
  assert.equal(rec.observation!.length, MAX_OBSERVATION);
  assert.ok(rec.observation!.endsWith("… [cut]"));
  assert.equal(rec.sha, turnSha(rec.reply, rec.observation));
});

// The same loop runs every shape of task; nothing in it knows what a task is about.
const varied: Array<{ name: string; context?: Partial<AgentContext>; script: string[]; results?: Record<string, { ok: boolean; text: string }>; expect: string[]; tools: string[] }> = [
  { name: "a direct answer with no tools", script: [final("Monday standup is at 9.")], expect: ["1/1 final → final"], tools: [] },
  {
    name: "a four-tool chain",
    script: [tool("jira.my_issues"), tool("slack.messages"), tool("slack.thread", { id: "C1:2" }), tool("notion.pages"), final("Here is the full picture.")],
    expect: ["1/1 tool jira.my_issues ok", "2/1 tool slack.messages ok", "3/1 tool slack.thread ok", "4/1 tool notion.pages ok", "5/1 final → final"],
    tools: ["jira.my_issues", "slack.messages", "slack.thread", "notion.pages"],
  },
  {
    name: "a failing tool followed by a different one",
    script: [tool("notion.pages"), tool("slack.messages"), final("Notion is not connected, but Slack says…")],
    results: { "notion.pages": { ok: false, text: "Notion is not connected." } },
    expect: ["1/1 tool notion.pages failed", "2/1 tool slack.messages ok", "3/1 final → final"],
    tools: ["notion.pages", "slack.messages"],
  },
  { name: "a fan-out", script: [reply({ type: "spawn", tasks: [{ label: "Jira", goal: "List my issues." }, { label: "Slack", goal: "Find mentions." }, { label: "Notion", goal: "Find the sprint page." }] })], expect: ["1/1 spawn → spawn"], tools: [] },
  {
    name: "a proposal",
    script: [tool("slack.thread", { id: "C1:2" }), reply({ type: "propose", tool: "slack.send", args: { id: "C1:2", text: "Merged, thanks!" }, why: "You asked me to answer Ana." })],
    expect: ["1/1 tool slack.thread ok", "2/1 propose slack.send → propose"],
    tools: ["slack.thread"],
  },
  {
    name: "a child step",
    context: { child: true, goal: "List my open Jira issues.", tools: ["jira.my_issues"], turnsLeft: 4 },
    script: [reply({ type: "spawn", tasks: [{ label: "x", goal: "y" }] }), tool("jira.my_issues"), final("Three open issues.")],
    expect: ["1/1 repair failed", "2/1 tool jira.my_issues ok", "3/1 final → final"],
    tools: ["jira.my_issues"],
  },
];

test("the same loop runs differently shaped tasks with no task-specific code", async (t) => {
  for (const run of varied) {
    await t.test(run.name, async () => {
      const { deps, commits, toolCalls } = fakes([...run.script], { results: run.results });
      await runStep(step(), context(run.context), deps, signal(), { backoffMs: 1 });
      assert.deepEqual(lines(commits), run.expect);
      assert.deepEqual(toolCalls, run.tools);
      assert.ok(commits.every((command, index) => command.n === index + 1 && command.rec.sha === turnSha(command.rec.reply, command.rec.observation)));
    });
  }
});

test("the step's tools are asked for once, and a gateway that is down for a moment is waited out", async () => {
  let asks = 0;
  const { deps, commits, prompts } = fakes([tool("jira.my_issues"), final("Done.")], { manifest: async () => (++asks < 3 ? Promise.reject(new Error("The gateway could not answer (HTTP 503).")) : { tools: MANIFEST, about: [] }) });
  await runStep(step(), context(), deps, signal(), { backoffMs: 1 });
  assert.equal(asks, 3);
  assert.equal(prompts.length, 2);
  assert.deepEqual(lines(commits), ["1/1 tool jira.my_issues ok", "2/1 final → final"]);
  assert.deepEqual(commits[1].yield, { kind: "final", answer: "Done." });
});

test("a job whose access to the apps is gone ends with one failed turn, and the model is never asked", async () => {
  const gone = fakes([final("never asked")], { manifest: async () => Promise.reject(new Gone("That capability is unknown or has expired.")) });
  await runStep(step(), context(), gone.deps, signal(), { backoffMs: 1 });
  assert.equal(gone.prompts.length, 0);
  assert.deepEqual(lines(gone.commits), ["1/1 final → final"]);
  assert.equal(gone.commits[0].rec.reply, "", "no reply was made up");
  assert.deepEqual(gone.commits[0].yield, { kind: "final", answer: "This request can no longer use your apps: its access ran out, or the gateway restarted. Ask again.", failed: true });

  // A refusal that waiting cannot fix ends the step the same way, with the gateway's reason.
  let asks = 0;
  const refused = fakes([final("never asked")], { manifest: async () => (asks++, Promise.reject(new Error("The gateway would not list the tools (HTTP 403)."))) });
  await runStep(step(), context(), refused.deps, signal(), { backoffMs: 1 });
  assert.equal(asks, 1);
  assert.deepEqual(refused.commits.map((command) => command.yield), [{ kind: "final", answer: "The tools for your apps could not be listed: The gateway would not list the tools (HTTP 403).", failed: true }]);

  // Gone in the middle of the step, from a tool call: no retries, the same answer.
  let calls = 0;
  const midway = fakes([tool("jira.my_issues"), final("never asked")], { tool: async () => (calls++, Promise.reject(new Gone("That capability is unknown or has expired."))) });
  await runStep(step(), context(), midway.deps, signal(), { backoffMs: 1 });
  assert.equal(calls, 1);
  assert.deepEqual(lines(midway.commits), ["1/1 final → final"]);
  assert.equal(midway.commits[0].yield?.kind === "final" && midway.commits[0].yield.failed, true);
  assert.match(answerOf(midway.commits), /^This request can no longer use your apps/);
});

test("only the answers the loop writes because the step failed are marked failed", async () => {
  const ending = async (script: Script, extra: Partial<AgentContext> = {}, overrides: Partial<LoopDeps> = {}) => {
    const { deps, commits } = fakes(script, overrides);
    await runStep(step(), context(extra), deps, signal(), { backoffMs: 1 });
    const last = commits.at(-1)!.yield;
    return last?.kind === "final" ? [last.answer.split(":")[0], last.failed ?? false] : assert.fail("no final");
  };
  assert.deepEqual(await ending([final("Two issues.")]), ["Two issues.", false]);
  assert.deepEqual(await ending([new Error("Model Armor blocked the prompt.")]), ["Could not get an answer from the model", true]);
  assert.deepEqual(await ending(["nope", "nope", "nope"]), ["I could not work out a valid next step", true]);
  assert.deepEqual(await ending([tool("jira.my_issues")], { turnsLeft: 1 }), ["Ran out of turns before finding anything.", true]);
  // What it found still goes to the person, but it is not an answer.
  assert.deepEqual(await ending([tool("jira.my_issues"), tool("slack.messages")], { turnsLeft: 2 }), ["Ran out of turns. So far", true]);
});

// A real queue, and a way to claim its next step for Q-02 and run it against a scripted model,
// committing each turn to the queue as a board would.
function queueRun(tools = TOOLS) {
  const queue = createQueue();
  let at = 0;
  const apply = (command: Command) => queue.apply({ ...command, at: ++at });
  apply({ type: "noop", term: 1, orchestrator: "Q-01" });
  apply({ type: "agent", requestId: "r-1", owner: "o_owner", cap: "cap-1", prompt: "What is going on?", tools });
  const runClaimed = async (script: Script) => {
    const claimed = apply({ type: "claim", worker: "Q-02" }) as ClaimResult;
    const run = fakes(script);
    run.deps.commit = async (turn) => (run.commits.push(turn), apply({ type: "turn", worker: "Q-02", task: claimed.task!.id, ...turn }) === true);
    await runStep(claimed.task!, claimed.agent!, run.deps, signal(), { backoffMs: 1 });
    return { ...run, agent: claimed.agent! };
  };
  return { queue, runClaimed };
}

test("after a six-way split the continuation is not offered a write it has no step for, and still answers", async () => {
  const { queue, runClaimed } = queueRun();
  await runClaimed([reply({ type: "spawn", tasks: [1, 2, 3, 4, 5, 6].map((n) => ({ label: `Part ${n}`, goal: `Find part ${n}.` })) })]);
  for (let n = 1; n <= 6; n++) await runClaimed([final(`Part ${n} found it.`)]);
  const continuation = await runClaimed([reply({ type: "propose", tool: "slack.send", args: { id: "C1:2", text: "On it" }, why: "You asked." }), final("All six parts answered.")]);

  assert.equal(continuation.agent.stepsLeft, 0);
  assert.ok(!continuation.prompts[0][1].content.includes('"type":"propose"'), "the write is not offered");
  assert.deepEqual(lines(continuation.commits), ["1/1 repair failed", "2/1 final → final"]);
  assert.equal(continuation.commits[0].rec.observation, 'You cannot use "propose" in this step. Use one of: apps, tool, final.');
  const job = queue.state().jobs[0];
  assert.equal(job.agent!.error, undefined);
  assert.equal(job.agent!.result, "All six parts answered.");
});

test("a split the job no longer has the turns for is refused with a repair turn, counted down turn by turn, not by ending the job", async () => {
  const { queue, runClaimed } = queueRun();
  const reads = (n: number) => Array.from({ length: n }, () => tool("jira.my_issues"));
  const split = (labels: string[]) => reply({ type: "spawn", tasks: labels.map((label) => ({ label, goal: `Find ${label}.` })) });
  // 40 turns: the first step splits on its 10th, leaving 30 for two parts and the continuation, 10 each.
  await runClaimed([...reads(9), split(["a", "b"])]);
  for (const part of ["a", "b"]) assert.equal((await runClaimed([...reads(9), final(`Found ${part}.`)])).commits.length, 10);
  // The continuation was claimed with 10 to spare and the steps for three parts. Each turn it takes
  // leaves one fewer: by its 8th, the turns after it cannot give even two parts and itself one each.
  const continuation = await runClaimed([...reads(8), split(["c", "d", "e"]), final("Put together a and b.")]);
  assert.deepEqual([continuation.agent.turnsSpare, continuation.agent.stepsLeft], [10, 4]);
  const offered = continuation.prompts.map((messages) => messages[1].content.match(/^- "spawn":.*at most (\d+)\./m)?.[1] ?? null);
  assert.deepEqual(offered, ["3", "3", "3", "3", "3", "3", "2", null, null, null]);
  assert.deepEqual(lines(continuation.commits).slice(-2), ["9/1 repair failed", "10/1 final → final"]);
  assert.equal(continuation.commits[8].rec.observation, 'You cannot use "spawn" in this step. Use one of: apps, tool, propose, final.');
  assert.equal(queue.state().jobs[0].agent!.result, "Put together a and b.");
});
