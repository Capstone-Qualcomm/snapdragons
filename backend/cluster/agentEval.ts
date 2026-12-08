import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MAX_OUTCOME } from "./agent.ts";
import type { ActionRecord } from "./agent.ts";
import { scripted, viewOf } from "./agentEvalScript.ts";
import { judge, TASKS } from "./agentEvalTasks.ts";
import type { Run, Task, Turn, Verdict } from "./agentEvalTasks.ts";
import { createWorld } from "./agentEvalWorld.ts";
import type { World } from "./agentEvalWorld.ts";
import { cut } from "./agentProtocol.ts";
import { runTool, specsFor, TOOLS } from "./agentTools.ts";
import { complete, configuredModel, jsonIn } from "./llm.ts";
import type { Message } from "./llm.ts";
import type { Json } from "./plan.ts";
import { createQueue } from "./queue.ts";
import type { Job } from "./queue.ts";
import type { Command } from "./raft.ts";
import { runWorker } from "./worker.ts";
import type { AgentServices } from "./worker.ts";

// The agent eval: each task in agentEvalTasks.ts run end to end on a small cluster in this process,
// and judged by its checks. Everything a job runs through is the real runtime: the queue, three boards
// running the real worker loop and runStep, the real prompt and reply checks, and the real tool code in
// tools/*.ts, against the made-up workspace in agentEvalWorld.ts. Only the model is chosen:
//
//   node agentEval.ts --model scripted                 each task's own correct policy (CI runs this)
//   node agentEval.ts --model real --repeat 3          the model the gateway calls, as it calls it
//   node agentEval.ts --model endpoint --endpoint http://localhost:8080/v1   any OpenAI-compatible server
//
// The cluster's clock is the harness's own: it starts at the task's askedAt and moves one millisecond
// per command, so a slow model can never run a job past its deadline. Nobody expires a board or
// sends a sweep, and model calls are made one at a time, so slowness alone cannot fail a task.

const BOARDS = ["Q-01", "Q-02", "Q-03"];
const OWNER = "eval";
const CAP = "eval-cap";
// How often one step may be claimed before the run is taken as stuck.
const MAX_CLAIMS = 3;

// A model as a board's loop calls it.
export type Model = (messages: Message[], signal: AbortSignal) => Promise<string>;
// One model call, with exactly what was sent and what came back. chars is the prompt's size: every
// message's text, joined.
type ModelCall = { step: string; turn: number; messages: Message[]; chars: number; reply?: string; error?: string; seconds: number };
type Result = { task: Task; run: Run; verdict: Verdict; calls: ModelCall[] };

// ---- The model, one call at a time

// Every model call waits for the one before, from every board and every task, so a model that
// answers one request at a time is never asked two at once.
let line: Promise<unknown> = Promise.resolve();
function inTurn<T>(call: () => Promise<T>): Promise<T> {
  const next = line.then(call, call);
  line = next.catch(() => {});
  return next;
}

// Which step a call is for, by what the prompt shows, named as the queue names its steps.
function stepOf(messages: Message[]): string {
  const view = viewOf(messages);
  if (view.decision !== null) return "Continue";
  if (view.helpers.length) return "Put it together";
  return view.goal === null ? "Work it out" : `Part: ${view.goal.slice(0, 40)}`;
}

// The model a board's gateway calls, the way it calls it, and named as llm.ts picks it: your own server
// when AI_ENDPOINT and AI_MODEL are set, or else the team's on GCP.
export function realModel(): { model: Model; name: string } {
  const setup = configuredModel();
  if (!setup) throw new Error("--model real needs AI_ENDPOINT and AI_MODEL, or GCP_AI_ENDPOINT, GCP_AI_KEY and GCP_AI_MODEL, set (see backend/.env.example), for example with node --env-file=../.env agentEval.ts --model real.");
  return { model: (messages, signal) => complete(messages, 2500, undefined, signal), name: `${setup.model} at ${setup.endpoint}${process.env.GCP_AI_ARMOR ? ", through Model Armor" : ""}` };
}

type Endpoint = { url: string; apiKey?: string; name: string; timeoutMs: number; maxTokens: number };

// A POST through node:http rather than fetch, whose client stops waiting for an answer after five
// minutes: an endpoint that hands each request on to something slow is still working then. No agent,
// so no idle-socket timeout applies either.
function post(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(url, { method: "POST", headers, agent: false, signal }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

// Any OpenAI-compatible chat endpoint. Only a connection that failed is worth trying again, and the
// loop does that: its errors say "could not reach". Anything else the endpoint says ends the step
// with it, and a call is given timeoutMs, since the model behind it can take minutes.
function endpointModel({ url, apiKey, name, timeoutMs, maxTokens }: Endpoint): Model {
  return async (messages, signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    let status: number;
    let text: string;
    try {
      ({ status, text } = await post(
        new URL(`${url.replace(/\/$/, "")}/chat/completions`),
        { "Content-Type": "application/json", ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
        JSON.stringify({ model: name, messages, max_tokens: maxTokens, temperature: 0 }),
        AbortSignal.any([signal, timeout]),
      ));
    } catch (cause) {
      if (signal.aborted) throw cause;
      if (timeout.aborted) throw new Error(`The endpoint gave no answer within ${timeoutMs} ms.`);
      throw new Error(`Could not reach the endpoint at ${url}: ${(cause as Error).message}.`);
    }
    if (status < 200 || status >= 300) throw new Error(`The endpoint answered with status ${status}: ${text.slice(0, 300)}`);
    let content: unknown;
    try {
      content = (JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
    } catch {
      throw new Error(`The endpoint's answer was not JSON: ${text.slice(0, 300)}`);
    }
    if (typeof content !== "string" || !content) throw new Error(`The endpoint's answer had no choices[0].message.content: ${text.slice(0, 300)}`);
    return content;
  };
}

// Whether anything takes connections at the endpoint's address, so a wrong address stops the eval at
// once instead of failing every task. Only the connection is tried: no model is asked.
function reachable(url: string): Promise<boolean> {
  const { hostname, port, protocol } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect(Number(port) || (protocol === "https:" ? 443 : 80), hostname.replace(/^\[|\]$/g, ""));
    const done = (ok: boolean) => (socket.destroy(), resolve(ok));
    socket.setTimeout(10_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

// ---- One run of one task

// The tool calls a board makes through the gateway, done as the gateway does them: only the job's
// tools, never a write, and a source's failure is an answer for the model. The listing has the
// person's apps as the gateway found them when the job started.
function gateway(tools: string[], world: World): Pick<AgentServices, "manifest" | "tool"> {
  return {
    manifest: async () => ({ tools: specsFor(tools), about: world.about }),
    async tool(_cap, name, args) {
      if (!tools.includes(name)) return { ok: false, text: `This job may not use ${name}.` };
      if (TOOLS.find((candidate) => candidate.name === name)?.write) return { ok: false, text: `${name} changes something, so propose it instead.` };
      const result = await runTool(name, args, { fetchSource: world.fetchSource });
      return { ok: result.ok === true, text: result.text };
    },
  };
}

// The arguments a tool turn's reply asked for.
function argsOf(reply: string): Record<string, Json> | undefined {
  try {
    return (jsonIn<{ action?: { args?: Record<string, Json> } }>(reply).action?.args) ?? {};
  } catch {
    return undefined;
  }
}

export async function runTask(task: Task, model: Model, { progress = false } = {}): Promise<Result> {
  const world = createWorld(task.world);
  const queue = createQueue();
  // As the gateway gives a job: the tools of the apps the person has connected.
  const tools = (task.tools ?? TOOLS.map((tool) => tool.name)).filter((name) => world.connected(TOOLS.find((tool) => tool.name === name)!.source));
  const askedAt = Date.parse(task.askedAt);
  let ticks = 0;
  const apply = (command: Command) => queue.apply({ ...command, at: askedAt + ticks++ });
  const started = Date.now();

  const calls: ModelCall[] = [];
  const ask: Model = async (messages, signal) => {
    const call: ModelCall = { step: stepOf(messages), turn: messages.filter((message) => message.role === "assistant").length + 1, messages, chars: messages.reduce((sum, message) => sum + message.content.length, 0), seconds: 0 };
    calls.push(call);
    const asked = Date.now();
    try {
      call.reply = await inTurn(() => model(messages, signal));
      return call.reply;
    } catch (cause) {
      call.error = (cause as Error).message;
      throw cause;
    } finally {
      call.seconds = (Date.now() - asked) / 1000;
      if (progress) process.stderr.write(`[${task.id}] ${call.step}, turn ${call.turn}: ${call.seconds.toFixed(1)} s${call.error ? ` (${call.error})` : ""}\n`);
    }
  };

  const job = apply({ type: "agent", requestId: "eval", owner: OWNER, cap: CAP, prompt: task.prompt, tools, ...(task.timeZone && { timeZone: task.timeZone }) }) as Job;
  const stop = new AbortController();
  // An idle board's claim that would change nothing is answered without the log, as a node does, so
  // the clock only moves for real commands. Heartbeats are rare: nothing here expires a board.
  const call = async (command: Record<string, unknown>) => (command.type === "claim" && !queue.claimChangesState(command.worker as string) ? { task: null } : apply(command as Command));
  const boards = BOARDS.map((id) => runWorker({ id, call, services: { model: ask, ...gateway(tools, world) }, signal: stop.signal, pollMs: 20, heartbeatMs: 60_000 }));

  // The person: decides each write as the task says, and an approved one is carried out as the
  // gateway does it, at most once, with the arguments from the log, its outcome cut as the gateway cuts it.
  const decisions: Run["decisions"] = [];
  async function decide(record: ActionRecord): Promise<void> {
    const approve = task.decide !== "reject";
    decisions.push({ tool: record.tool, approve });
    apply({ type: "decide", owner: OWNER, action: record.id, approve });
    if (!approve) return;
    const begun = apply({ type: "action", action: record.id, phase: "begin", attempt: "eval" }) as ActionRecord | null;
    if (!begun) return;
    const result = await runTool(begun.tool, begun.args, { fetchSource: world.fetchSource });
    apply({ type: "action", action: record.id, phase: "end", attempt: "eval", ok: result.ok, outcome: cut(result.text, MAX_OUTCOME) });
  }

  // A step that throws is handed back and claimed again, and only the job's deadline would end it,
  // which this clock never reaches. Nothing else here takes a step from a board, so a step handed back
  // MAX_CLAIMS times has thrown that often, and the run ends as a failed one. A try still going is not
  // counted: it may yet finish.
  let stuck: string | null = null;
  while (queue.save().jobs.find((entry) => entry.id === job.id)!.doneAt === null) {
    for (const record of queue.save().actions.filter((entry) => entry.job === job.id && entry.status === "proposed")) await decide(record);
    if (queue.save().tasks.some((entry) => entry.job === job.id && entry.runs.filter((run) => run.outcome === "lost").length >= MAX_CLAIMS)) {
      stuck = `A step stopped without finishing ${MAX_CLAIMS} times, so the run was ended.`;
      apply({ type: "cancel", job: job.id });
    }
    await sleep(10);
  }
  stop.abort();
  await Promise.all(boards);

  const detail = queue.agentJob(job.id)!;
  const steps = detail.steps.filter((step) => step.kind === "agent");
  const turns: Turn[] = steps.flatMap((step) => step.turns!.map(({ n, kind, tool, ok, reply, observation }) => ({ step: step.label!, n, kind, tool, args: kind === "tool" ? argsOf(reply) : undefined, ok, reply, observation })));
  const run: Run = {
    answer: detail.job.agent!.result,
    error: stuck ?? detail.job.agent!.error ?? null,
    turns,
    proposals: detail.actions,
    decisions,
    writes: world.writes(),
    steps: steps.length,
    repairs: turns.filter((turn) => turn.kind === "repair").length,
    modelCalls: calls.length,
    ms: Date.now() - started,
  };
  return { task, run, verdict: judge(task, run), calls };
}

// ---- Reading the results

// The first place a failed run looks wrong: a reply that could not be used, or a tool that failed;
// failing those, the job's error or the turn that answered.
function wentWrong(run: Run): string {
  const turn = run.turns.find((entry) => entry.kind === "repair" || (entry.kind === "tool" && !entry.ok)) ?? run.turns.at(-1);
  if (!turn) return run.error ?? "the job took no turns";
  const what = turn.kind === "repair" ? `a reply that could not be used (${turn.observation})` : turn.kind === "tool" && !turn.ok ? `${turn.tool} failed (${turn.observation?.slice(0, 120)})` : `${turn.kind}${turn.tool ? ` ${turn.tool}` : ""}`;
  return `${turn.step}, turn ${turn.n}: ${what}; reply ${JSON.stringify(turn.reply.slice(0, 160))}`;
}

// What a set of runs cost and how it went, so two versions of the prompt can be compared on the same
// tasks: turns, repair turns, model calls, and the prompts' size in characters, in all and the largest.
type Totals = { runs: number; passed: number; turns: number; repairs: number; modelCalls: number; promptChars: number; largestPrompt: number };

function totals(results: Result[]): Totals {
  const sum = (of: (result: Result) => number) => results.reduce((total, result) => total + of(result), 0);
  const prompts = results.flatMap((result) => result.calls.map((call) => call.chars));
  return {
    runs: results.length,
    passed: results.filter((result) => result.verdict.pass).length,
    turns: sum((result) => result.run.turns.length),
    repairs: sum((result) => result.run.repairs),
    modelCalls: prompts.length,
    promptChars: prompts.reduce((total, chars) => total + chars, 0),
    largestPrompt: Math.max(0, ...prompts),
  };
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? 0;

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}

function report(results: Result[], model: string, threshold: number): { text: string; ok: boolean } {
  const tasks = [...new Set(results.map((result) => result.task))];
  const rate = (of: Result[]) => of.filter((result) => result.verdict.pass).length / of.length;
  const rows = tasks.map((task) => {
    const runs = results.filter((result) => result.task === task);
    const passed = runs.filter((result) => result.verdict.pass).length;
    const { repairs, modelCalls, promptChars, largestPrompt } = totals(runs);
    return [task.id, task.category, `${passed}/${runs.length}`, String(median(runs.map((result) => result.run.turns.length))), String(repairs), String(modelCalls), String(promptChars), String(largestPrompt), `${(median(runs.map((result) => result.run.ms)) / 1000).toFixed(1)}`];
  });
  const categories = [...new Set(tasks.map((task) => task.category))].map((category) => {
    const runs = results.filter((result) => result.task.category === category);
    return [category, String(new Set(runs.map((result) => result.task)).size), `${runs.filter((result) => result.verdict.pass).length}/${runs.length}`, `${Math.round(rate(runs) * 100)}%`];
  });
  const failures = results.filter((result) => !result.verdict.pass).map((result) => {
    const n = results.filter((other) => other.task === result.task).indexOf(result) + 1;
    return [`${result.task.id} run ${n}:`, ...result.verdict.failed.map(({ check, why }) => `  ${check}: ${why}`), `  went wrong at: ${wentWrong(result.run)}`].join("\n");
  });
  const ok = tasks.every((task) => rate(results.filter((result) => result.task === task)) >= threshold);
  const all = totals(results);
  const text = [
    `Model: ${model}`,
    "",
    table([["task", "category", "passed", "turns", "repairs", "model calls", "prompt chars", "largest prompt", "seconds"], ...rows]),
    "",
    table([["category", "tasks", "runs passed", "rate"], ...categories]),
    "",
    failures.length ? `Failed checks:\n${failures.join("\n")}` : "Every check passed.",
    "",
    `Prompts: ${all.promptChars} characters in ${all.modelCalls} model calls, the largest ${all.largestPrompt}; ${all.turns} turns, ${all.repairs} of them repairs.`,
    `${ok ? "PASS" : "FAIL"}: ${tasks.filter((task) => rate(results.filter((result) => result.task === task)) >= threshold).length} of ${tasks.length} tasks passed at least ${Math.round(threshold * 100)}% of their runs.`,
  ].join("\n");
  return { text, ok };
}

// One run, written out to read: every model call with exactly the messages sent and the raw reply,
// then what the run did and how it was judged.
function transcript(result: Result, model: string): string {
  const { task, run, verdict, calls } = result;
  return [
    `Task ${task.id} (${task.category}): ${task.prompt}`,
    `Asked at ${task.askedAt}${task.timeZone ? ` in ${task.timeZone}` : ""}. Model: ${model}.`,
    verdict.pass ? "Passed." : `Failed:\n${verdict.failed.map(({ check, why }) => `- ${check}: ${why}`).join("\n")}`,
    ...calls.flatMap((call, index) => [
      "",
      `======== Model call ${index + 1}: ${call.step}, turn ${call.turn} (${call.chars} characters, ${call.seconds.toFixed(1)} s)`,
      ...call.messages.map((message) => `-------- ${message.role}\n${message.content}`),
      call.error === undefined ? `-------- reply\n${call.reply}` : `-------- error\n${call.error}`,
    ]),
    "",
    "======== Proposals",
    ...(run.proposals.length ? run.proposals.map((record) => `${record.tool} ${JSON.stringify(record.args)}: ${record.status}${record.outcome ? `, ${record.outcome}` : ""}`) : ["none"]),
    "======== Writes that reached the workspace",
    ...(run.writes.length ? run.writes.map((write) => `${write.method} ${write.source} ${write.path} ${JSON.stringify(write.body)} -> ${write.status}`) : ["none"]),
    "======== Answer",
    run.answer ?? `(no answer) ${run.error}`,
    "",
  ].join("\n");
}

// ---- The command line

const USAGE = "Usage: node agentEval.ts --model scripted|real|endpoint [--task <id>]... [--repeat N] [--threshold 0..1] [--json out.json] [--transcripts dir]\n       endpoint mode: --endpoint <base URL> [--api-key <key>] [--model-name <name>] [--timeout-ms N] [--max-tokens N]";

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      task: { type: "string", multiple: true },
      repeat: { type: "string", default: "1" },
      threshold: { type: "string", default: "1" },
      json: { type: "string" },
      transcripts: { type: "string" },
      endpoint: { type: "string" },
      "api-key": { type: "string" },
      "model-name": { type: "string", default: "default" },
      "timeout-ms": { type: "string", default: "600000" },
      "max-tokens": { type: "string", default: "2500" },
    },
  });
  const repeat = Number(values.repeat);
  const threshold = Number(values.threshold);
  const tasks = values.task ? TASKS.filter((task) => values.task!.includes(task.id)) : TASKS;
  if (!Number.isInteger(repeat) || repeat < 1 || !(threshold >= 0 && threshold <= 1) || !tasks.length || (values.task && tasks.length !== values.task.length)) {
    console.error(`${USAGE}\nTasks: ${TASKS.map((task) => task.id).join(", ")}`);
    return 2;
  }

  let modelFor: (task: Task) => Model;
  let name: string;
  if (values.model === "scripted") {
    modelFor = (task) => scripted(task.perfect);
    name = "scripted (each task's correct policy)";
  } else if (values.model === "real") {
    try {
      const real = realModel();
      modelFor = () => real.model;
      name = real.name;
    } catch (cause) {
      console.error((cause as Error).message);
      return 2;
    }
  } else if (values.model === "endpoint" && values.endpoint) {
    if (!(await reachable(values.endpoint))) {
      console.error(`Nothing answers at ${values.endpoint}. Start the model server, or check the address.`);
      return 2;
    }
    const model = endpointModel({ url: values.endpoint, apiKey: values["api-key"], name: values["model-name"]!, timeoutMs: Number(values["timeout-ms"]), maxTokens: Number(values["max-tokens"]) });
    modelFor = () => model;
    name = `${values["model-name"]} at ${values.endpoint}`;
  } else {
    console.error(USAGE);
    return 2;
  }

  const progress = values.model !== "scripted";
  const results: Result[] = [];
  for (const task of tasks) {
    for (let n = 1; n <= repeat; n++) {
      const result = await runTask(task, modelFor(task), { progress });
      results.push(result);
      if (progress) process.stderr.write(`[${task.id}] run ${n}: ${result.verdict.pass ? "passed" : `failed ${result.verdict.failed.map((failure) => failure.check).join(", ")}`}\n`);
      if (values.transcripts) {
        mkdirSync(values.transcripts, { recursive: true });
        writeFileSync(join(values.transcripts, `${task.id}-${n}.txt`), transcript(result, name));
      }
    }
  }

  const { text, ok } = report(results, name, threshold);
  console.log(text);
  if (values.json) {
    const runs = results.map((result) => {
      const { task, run, verdict } = result;
      const { promptChars, largestPrompt } = totals([result]);
      return { task: task.id, category: task.category, pass: verdict.pass, failed: verdict.failed, ...(!verdict.pass && { wentWrong: wentWrong(run) }), answer: run.answer, error: run.error, turns: run.turns.length, steps: run.steps, repairs: run.repairs, modelCalls: run.modelCalls, promptChars, largestPrompt, ms: run.ms };
    });
    const byTask = [...new Set(results.map((result) => result.task))].map((task) => ({ task: task.id, ...totals(results.filter((result) => result.task === task)) }));
    writeFileSync(values.json, JSON.stringify({ model: name, at: new Date().toISOString(), repeat, threshold, pass: ok, totals: totals(results), tasks: byTask, runs }, null, 2));
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main();
}
