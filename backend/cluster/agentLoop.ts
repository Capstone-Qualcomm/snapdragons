import { setTimeout as sleep } from "node:timers/promises";
import { MAX_OBSERVATION, MAX_REPLY } from "./agent.ts";
import type { Action, AgentContext, LoopDeps, ToolSpec, TurnCommand, TurnRec, Yield } from "./agent.ts";
import { buildMessages, cut, openApps, parseAction, turnSha } from "./agentProtocol.ts";
import { TITLES } from "./tools/shared.ts";

// One agent step, turn by turn: ask the model for an action, check it, run it if it is a read,
// and commit the turn before taking the next one. The step ends on the turn that carries its
// yield: an answer, parts for other boards, or a write for the person to approve. Everything
// outside this board goes through deps, so the loop runs the same against fakes in a test.

// What the loop reads of the claimed step. The queue's Task has all of this; naming only these
// fields keeps the loop to what it uses.
export type ClaimedStep = { worker: string | null; turns?: TurnRec[]; runs: unknown[] };
// How long to wait before trying a failed call again, doubling up to 8 times this.
export type LoopOptions = { backoffMs?: number };

// The job's access to the person's apps has ended: its capability expired, or the gateway restarted
// and forgot it. Waiting cannot bring it back, so deps throw this and the step ends the job at once.
export class Gone extends Error {}

type Waits = { signal: AbortSignal; backoffMs: number };
type Step = Waits & { context: AgentContext; deps: LoopDeps; manifest: ToolSpec[] };
// What a turn did: the parts of its record that depend on the reply, and how the step ends if it ends here.
type Outcome = Pick<TurnRec, "kind" | "tool" | "apps" | "ok" | "observation"> & { yield?: Yield };

const REFUSAL = "That tool changes something, so propose it instead.";
const GONE = "This request can no longer use your apps: its access ran out, or the gateway restarted. Ask again.";
// Bad replies in a row before the step gives up and answers with the last reason.
const MAX_REPAIRS = 2;
// Tries after the first, for a model or tool call that fails for a reason that may pass. At the
// default pace the pauses are 0.25, 0.5 and 1 s, then 2 s each: about a minute in all, so a step
// outlasts the gateway restarting (it deploys on every merge) instead of ending the job.
const RETRIES = 32;

// What an apps turn tells the model. The brief it is sent next lists these apps' tools in full.
const opened = (apps: string[]) => `Open now: ${apps.map((app) => TITLES[app] ?? app).join(", ")}. Their tools are listed in full under "## Tools" in the first message.`;

const backoff = (attempt: number, baseMs: number) => Math.min(baseMs * 2 ** attempt, baseMs * 8);
const finish = (answer: string): Outcome => ({ kind: "final", yield: { kind: "final", answer } });
// An answer the loop writes itself because the step could not do its work.
const failed = (answer: string): Outcome => ({ kind: "final", yield: { kind: "final", answer, failed: true } });

// Worth trying again: the network, a timeout, or a server that is busy or down. Anything else, a
// blocked prompt say, would fail the same way the next time.
function transient(cause: unknown): boolean {
  const error = cause as Error;
  return error.name === "TimeoutError" || /fetch failed|timed? ?out|ECONNRESET|ECONNREFUSED|socket|could not reach|HTTP (?:5\d\d|429)/i.test(error.message ?? "");
}

// A manifest, model or tool call, tried again after a pause while it fails for a reason that may
// pass. An abort ends it at once, from the call or from the pause.
async function patiently<T>(call: () => Promise<T>, { signal, backoffMs }: Waits): Promise<{ value: T } | { error: Error }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { value: await call() };
    } catch (cause) {
      signal.throwIfAborted();
      if (attempt === RETRIES || cause instanceof Gone || !transient(cause)) return { error: cause as Error };
      await sleep(backoff(attempt, backoffMs), undefined, { signal });
    }
  }
}

// A turn is sent until the queue answers, through elections and timeouts. Sending the same turn
// again is safe: the queue takes an exact replay as the turn it already has.
async function commit(command: Omit<TurnCommand, "type" | "worker" | "task">, deps: LoopDeps, { signal, backoffMs }: Waits): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await deps.commit(command);
    } catch {
      await sleep(backoff(attempt, backoffMs), undefined, { signal });
    }
  }
}

// A read tool's result for the model. A step never runs a write: the model is told to propose
// it, so the person sees it first.
async function use(action: Extract<Action, { type: "tool" }>, step: Step): Promise<Outcome> {
  if (step.manifest.some((tool) => tool.name === action.tool && tool.write)) return { kind: "tool", tool: action.tool, ok: false, observation: REFUSAL };
  step.signal.throwIfAborted();
  const result = await patiently(() => step.deps.tool(action.tool, action.args, step.signal), step);
  if (!("error" in result)) return { kind: "tool", tool: action.tool, ok: result.value.ok, observation: result.value.text };
  // Only lost access ends the step. A tool that threw for any other reason, or stayed down past the
  // waiting, failed this once: the model sees why and can try another way, and the step's budget
  // bounds how often.
  return result.error instanceof Gone ? failed(GONE) : { kind: "tool", tool: action.tool, ok: false, observation: result.error.message };
}

function yielded(action: Exclude<Action, { type: "tool" | "apps" }>): Outcome {
  switch (action.type) {
    case "final":
      return finish(action.answer);
    case "spawn":
      return { kind: "spawn", yield: { kind: "spawn", children: action.tasks.map(({ label, goal, tools = [] }) => ({ label, goal, tools })) } };
    case "propose":
      return { kind: "propose", tool: action.tool, yield: { kind: "propose", tool: action.tool, args: action.args, why: action.why } };
  }
}

// What the step's tools last found, for an ending the loop writes when the step gives up, so its work
// still reaches the person or the continuation. It is not an answer: those endings are marked failed.
function soFar(turns: TurnRec[]): string | null {
  const found = turns.filter((turn) => turn.kind === "tool" && turn.ok).at(-1)?.observation;
  return found ? `So far: ${cut(found, 500)}` : null;
}

// The step's last turn went by without an answer.
function ranOut(turns: TurnRec[]): Outcome {
  const found = soFar(turns);
  return failed(found ? `Ran out of turns. ${found}` : "Ran out of turns before finding anything.");
}

async function outcomeOf(reply: string, step: Step, turns: TurnRec[], lastTurn: boolean, repairs: number): Promise<Outcome> {
  const { manifest, context } = step;
  const parsed = parseAction(reply, { manifest, child: context.child, toolsAllowed: context.tools, open: openApps(context, turns, manifest), stepsLeft: context.stepsLeft, turnsSpare: context.turnsSpare });
  // The last turn must answer, whatever the reply asked for: the step has no turn left to act on it.
  if (lastTurn && !(parsed.ok && parsed.action.type === "final")) return ranOut(turns);
  if (!parsed.ok) {
    if (repairs < MAX_REPAIRS) return { kind: "repair", ok: false, observation: parsed.error };
    const found = soFar(turns);
    return failed(`I could not work out a valid next step: ${parsed.error}${found ? `\n${found}` : ""}`);
  }
  if (parsed.action.type === "tool") return use(parsed.action, step);
  // Opening apps is a turn like a read: the step goes on, shown the tools it chose.
  if (parsed.action.type === "apps") return { kind: "apps", apps: parsed.action.apps, observation: opened(parsed.action.apps) };
  return yielded(parsed.action);
}

// Runs a claimed agent step from after its last committed turn until it yields, the queue says it
// is no longer this board's, or signal aborts. It never throws for an abort: the board just stops.
export async function runStep(task: ClaimedStep, context: AgentContext, deps: LoopDeps, signal: AbortSignal, { backoffMs = 250 }: LoopOptions = {}): Promise<void> {
  const waits: Waits = { signal, backoffMs };
  const now = deps.now ?? Date.now;
  const run = task.runs.length;
  const turns = [...(task.turns ?? [])];
  // Bad replies in a row count across a takeover too, so a step that keeps failing to reply ends
  // in the same number of turns wherever it runs.
  let repairs = 0;
  for (const turn of turns) repairs = turn.kind === "repair" ? repairs + 1 : 0;

  // Commits the step's next turn. reply is "" when no model was asked.
  const take = (reply: string, outcome: Outcome, startedAt: number) => {
    const observation = outcome.observation === undefined ? undefined : cut(outcome.observation, MAX_OBSERVATION);
    const rec: TurnRec = {
      n: turns.length + 1,
      run,
      // A claimed step always names the board that claimed it.
      worker: task.worker ?? "",
      kind: outcome.kind,
      ...(outcome.tool !== undefined && { tool: outcome.tool }),
      ...(outcome.apps !== undefined && { apps: outcome.apps }),
      ...(outcome.ok !== undefined && { ok: outcome.ok }),
      reply,
      ...(observation !== undefined && { observation }),
      sha: turnSha(reply, observation),
      ms: now() - startedAt,
    };
    turns.push(rec);
    return commit({ run, n: rec.n, rec, ...(outcome.yield && { yield: outcome.yield }) }, deps, waits);
  };

  try {
    // A step that cannot learn its tools cannot do anything, so it ends the job with one turn
    // rather than handing the step back to be claimed and fail again.
    const listedAt = now();
    const listed = await patiently(() => deps.manifest(signal), waits);
    if ("error" in listed) {
      await take("", failed(listed.error instanceof Gone ? GONE : `The tools for your apps could not be listed: ${listed.error.message}`), listedAt);
      return;
    }
    for (let taken = 0; ; taken++) {
      signal.throwIfAborted();
      const startedAt = now();
      const lastTurn = context.turnsLeft - taken <= 1;
      // Each turn taken since the claim is one the job can no longer give a split or a proposal.
      const step: Step = { ...waits, context: { ...context, turnsSpare: context.turnsSpare - taken }, deps, manifest: listed.value.tools };
      const messages = buildMessages(step.context, turns, step.manifest, { lastTurn, about: listed.value.about });
      const asked = await patiently(() => deps.model(messages, signal), step);
      const reply = cut("value" in asked ? asked.value : "", MAX_REPLY);
      const outcome = "error" in asked ? failed(`Could not get an answer from the model: ${asked.error.message}`) : await outcomeOf(asked.value, step, turns, lastTurn, repairs);
      if (!(await take(reply, outcome, startedAt)) || outcome.yield) return;
      repairs = outcome.kind === "repair" ? repairs + 1 : 0;
    }
  } catch (cause) {
    if (signal.aborted) return;
    throw cause;
  }
}
