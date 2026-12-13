import { setTimeout as sleep } from "node:timers/promises";
import { APP_STATES } from "./agent.ts";
import type { AgentContext, AppState, Listing, LoopDeps, ToolSpec } from "./agent.ts";
import { Gone, runStep } from "./agentLoop.ts";
import { complete } from "./llm.ts";
import type { Message } from "./llm.ts";
import { plural } from "./plan.ts";
import type { Found, Json, SkillContext, StepOutput } from "./plan.ts";
import type { ClaimResult, Task } from "./queue.ts";
import { runSkill } from "./scenarios/index.ts";
import { mergeOrders, rankBatch } from "./rankList.ts";
import type { Row } from "./rankList.ts";
import { ask, query } from "./services.ts";

// What one of a source's items is called in a step's result: "Loaded 12 Slack messages".
export const ITEMS: Record<string, string> = { jira: "Jira ticket", slack: "Slack message", github: "GitHub issue", outlook: "Outlook message", teams: "Teams message" };

// A refresh step loads its source's list through the gateway, as the browser that asked for the
// refresh. Only the count goes in the result, and from there into every board's log; the items don't.
async function fetchOutput(source: string, asker: string | null | undefined): Promise<StepOutput> {
  const item = ITEMS[source] ?? `${source} item`;
  if (!asker) return { summary: "No signed-in browser asked for this refresh, so nothing was loaded", short: "Skipped", data: null };
  try {
    const { items } = await query<{ items: unknown[] }>(`/sources/${encodeURIComponent(source)}?asker=${encodeURIComponent(asker)}`, 60_000);
    return { summary: `Loaded ${plural(items.length, item)}`, short: plural(items.length, item.split(" ").slice(1).join(" ")), data: { source, count: items.length } };
  } catch (cause) {
    return { summary: `${item.split(" ")[0]} not loaded: ${(cause as Error).message}`, short: "Not loaded", data: null };
  }
}

// What a step produced: a refresh step's source list, or a plan step's skill on the scenario's
// demo data or the model. A skill that throws still finishes the step, with the error as its result.
// A refresh's ranking step: this board asks the gateway for its rows (the asker's, by number) and has the
// model rank them, through the gateway's /llm since a board has no key. A batch ranks its range; the merge
// ranks the leaders of every batch and puts the rest after them. Only row numbers go in the result.
// A board taking over a lost step asks again: the rows stay the same, so it is safe to repeat.
// Always through the gateway's /llm, even on a node that has a model of its own, so the gateway counts the
// call against the model slots it shares with the page's ranking and the Assistant.
const rankModel = async (messages: Message[], maxTokens?: number, _onText?: undefined, signal?: AbortSignal): Promise<string> => {
  const { status, body } = await ask<{ text?: string; error?: string }>("POST", "/llm", { messages, maxTokens, purpose: "rank" }, signal, 180_000);
  if (status < 200 || status > 299) throw new Error(body.error ?? `The model call failed (HTTP ${status}).`);
  return body.text ?? "";
};

async function rankOutput(task: Task, signal?: AbortSignal): Promise<StepOutput> {
  if (!task.asker) return { summary: "No signed-in browser asked for this refresh, so nothing was ranked", short: "Skipped", data: null };
  const params = (task.params ?? {}) as { from?: number; to?: number; orders?: string[][] | null; leaders?: string[] };
  const asker = `asker=${encodeURIComponent(task.asker)}`;
  try {
    if (task.rank === "merge") {
      if (!params.orders || !params.leaders) return { summary: "Not ranked: a batch could not be ranked", short: "Not ranked", data: null };
      const { rows } = await query<{ rows: Row[] }>(`/rank/rows?${asker}&ids=${params.leaders.join(",")}`);
      const order = mergeOrders(params.orders, await rankBatch(rows, rankModel, signal));
      return { summary: `Ranked ${plural(order.length, "item")} across ${params.orders.length} batches`, short: "Ranked", data: { order } };
    }
    const from = params.from ?? 0;
    const to = params.to ?? 0;
    if (to <= from) return { summary: "Nothing was loaded, so there was nothing to rank", short: "Nothing", data: { order: [] } };
    const { rows } = await query<{ rows: Row[] }>(`/rank/rows?${asker}&from=${from}&to=${to}`);
    const order = await rankBatch(rows, rankModel, signal);
    return { summary: `Ranked ${plural(order.length, "item")}`, short: "Ranked", data: { order } };
  } catch (cause) {
    return { summary: `Not ranked: ${(cause as Error).message}`, short: "Not ranked", data: null };
  }
}

async function outputOf(task: Task, context: SkillContext, signal?: AbortSignal): Promise<StepOutput | undefined> {
  if (task.source) return fetchOutput(task.source, task.asker);
  if (task.rank) return rankOutput(task, signal);
  if (!task.skill || !task.scenario) return undefined;
  try {
    return await runSkill(task.scenario, task.skill, task.params, context);
  } catch (cause) {
    return { summary: `Failed: ${(cause as Error).message}`, short: "Failed", data: null };
  }
}

// What an agent step reaches outside the cluster: the model, and the job's tools, which the gateway
// runs as the person who asked. cap is the gateway's handle for the job's tools.
export type AgentServices = {
  model: LoopDeps["model"];
  manifest: (cap: string, signal: AbortSignal) => Promise<Listing>;
  tool: (cap: string, name: string, args: Record<string, Json>, signal: AbortSignal) => Promise<{ ok: boolean; text: string }>;
};

type Answer = { ok?: boolean; text?: string; tools?: ToolSpec[]; about?: unknown; error?: string };

// An app's state as the gateway sent it, or null if it is not one.
function appState(value: unknown): AppState | null {
  const { app, state, as } = (value ?? {}) as Record<string, unknown>;
  if (typeof app !== "string" || !APP_STATES.includes(state as AppState["state"])) return null;
  const names = Array.isArray(as) ? as.filter((name): name is string => typeof name === "string") : [];
  return { app, state: state as AppState["state"], ...(names.length > 0 && { as: names }) };
}

// A gateway answer the step cannot get past: the job's handle is gone (410), which ends the job, or
// the gateway is down, restarting or busy, which throws with its status so the step's loop tries
// again after a pause. null for any other refusal.
function unavailable(status: number, body: Answer): Error | null {
  if (status === 410) return new Gone(body.error ?? "This job's access to the person's apps has ended.");
  if (status >= 500 || status === 429) return new Error(`${body.error ?? "The gateway could not answer"} (HTTP ${status}).`);
  return null;
}

// The tools the gateway runs for this job's handle, and what it knows of the person's apps. A gateway
// from before it said anything of them sends no about, which is no apps.
async function listTools(cap: string, signal: AbortSignal): Promise<Listing> {
  const { status, body } = await ask<Answer>("GET", `/tools?cap=${encodeURIComponent(cap)}`, undefined, signal);
  if (status === 200 && Array.isArray(body.tools)) return { tools: body.tools, about: Array.isArray(body.about) ? body.about.map(appState).filter((app) => app !== null) : [] };
  throw unavailable(status, body) ?? new Error(body.error ?? `The gateway would not list the tools (HTTP ${status}).`);
}

// A read tool, run by the gateway. Any other refusal (a tool this job may not use) goes back to the
// model, which can try another way.
async function useTool(cap: string, name: string, args: Record<string, Json>, signal: AbortSignal): Promise<{ ok: boolean; text: string }> {
  const { status, body } = await ask<Answer>("POST", `/tools/${encodeURIComponent(name)}`, { cap, args }, signal);
  if (status === 200) return { ok: body.ok === true, text: body.text ?? "" };
  const failure = unavailable(status, body);
  if (failure) throw failure;
  return { ok: false, text: body.error ?? `The tool call was refused (HTTP ${status}).` };
}

const SERVICES: AgentServices = {
  // Room for a whole answer, which the prompt asks to keep under about 4,000 characters.
  model: (messages, signal) => complete(messages, 2500, undefined, signal),
  manifest: listTools,
  tool: useTool,
};

// What an agent step's loop works with. Each turn the queue takes moves the step's bar, out of the
// turns the step may take, so the bar shows work done rather than time spent.
function loopDeps(services: AgentServices, call: WorkerOptions["call"], id: string, task: Task, context: AgentContext, report: (progress: number) => void): LoopDeps {
  let taken = task.turns!.length;
  // A step taken over with its budget used up still has its one answering turn to show.
  const budget = Math.max(1, taken + context.turnsLeft);
  report(taken / budget);
  return {
    model: services.model,
    manifest: (signal) => services.manifest(context.cap, signal),
    tool: (name, args, signal) => services.tool(context.cap, name, args, signal),
    commit: async (turn) => {
      const mine = (await call({ type: "turn", worker: id, task: task.id, ...turn })) === true;
      if (mine) report(++taken / budget);
      return mine;
    },
  };
}

type WorkerOptions = {
  id: string;
  // Sends a queue command to the cluster and resolves with the queue's answer.
  // It throws while there is no leader, so the worker waits and asks again.
  call: (command: Record<string, unknown>) => Promise<unknown>;
  workMs?: number;
  pollMs?: number;
  heartbeatMs?: number;
  signal?: AbortSignal;
  // The model and tools for agent steps; a test gives scripted ones.
  services?: AgentServices;
};

// The work loop each node runs next to its Raft peer. It returns when the queue
// tells it to leave, after a Remove.
export async function runWorker({ id, call, workMs = 1000, pollMs = 500, heartbeatMs = 500, signal, services = SERVICES }: WorkerOptions): Promise<void> {
  while (!signal?.aborted) {
    try {
      const { task, leave, agent } = (await call({ type: "claim", worker: id })) as ClaimResult;
      if (leave) return;
      if (!task) {
        await sleep(pollMs, undefined, { signal });
        continue;
      }
      // A step handed over from a node that died starts from that node's last checkpoint.
      // The checkpoint is read once: on the orchestrator, task is the queue's own copy and each heartbeat moves it.
      const from = task.progress;
      // A plan step says how long it should take, so a person can follow it; give or take 10%.
      // Other steps stand in for real work and take 75% to 125% of workMs, so nodes finish at different times.
      const total = task.durationMs ? task.durationMs * (0.9 + Math.random() / 5) : workMs * (0.75 + Math.random() / 2);
      const startedAt = Date.now();
      const done = () => Math.min(0.99, from + (Date.now() - startedAt) / total);
      // Each heartbeat carries a checkpoint, so the queue knows how far this node got. Beats start
      // before the skill runs, since a model call takes seconds and silence would look like a dead board.
      // A live skill says how far it really is and what it has found and done so far; the next beat
      // carries whatever changed. A demo skill answers at once, and its first beat carries what it found.
      let output: StepOutput | undefined;
      let real: number | null = null;
      let pending: { found?: Found; partial?: Json } = {};
      const report = (progress: number, found?: Found, partial?: Json) => {
        real = Math.max(real ?? 0, Math.min(progress, 0.99));
        pending = { ...pending, ...(found && { found }), ...(partial !== undefined && { partial }) };
      };
      // A beat the queue answers with false means the step was taken back or its plan stopped,
      // so this node drops it and asks for another instead of running it next to its new owner.
      const dropped = new AbortController();
      const stepSignal = signal ? AbortSignal.any([signal, dropped.signal]) : dropped.signal;
      // A beat waits for the one before to land: through a slow relay they would pile up, and an
      // older beat landing after a newer one would move the checkpoint back.
      let beating = false;
      const beat = setInterval(() => {
        if (beating) return;
        beating = true;
        const changes = pending;
        pending = {};
        call({ type: "progress", worker: id, task: task.id, progress: real ?? done(), ...changes })
          .then(
            (mine) => mine === false && dropped.abort(),
            () => (pending = { ...changes, ...pending }),
          )
          .finally(() => (beating = false));
      }, heartbeatMs);
      // A board losing power mid-step stops reporting at once, so its lease runs out and the step moves.
      const silence = () => clearInterval(beat);
      stepSignal.addEventListener("abort", silence, { once: true });
      try {
        // An agent step is real work turn by turn, so it takes as long as it takes. It stops by itself
        // once the step is dropped, and its last turn finishes it in the queue.
        if (agent) {
          await runStep(task, agent, loopDeps(services, call, id, task, agent, report), stepSignal);
          continue;
        }
        // A live skill can take many seconds, so the node stops waiting on it once the step is dropped.
        const stop = new Promise<never>((_, reject) => stepSignal.addEventListener("abort", () => reject(stepSignal.reason), { once: true }));
        output = await Promise.race([outputOf(task, { partial: (task.partial as Json) ?? null, report }, stepSignal), stop]);
        if (output?.found && !real) pending.found = output.found;
        // Demo data answers at once, so the step then takes the rest of its time for a person to watch.
        await sleep(Math.max(0, total * (1 - from) - (Date.now() - startedAt)), undefined, { signal: stepSignal });
      } finally {
        clearInterval(beat);
        stepSignal.removeEventListener("abort", silence);
      }
      // The finished step must not be lost to a leader election, so keep trying until the queue answers.
      while (true) {
        try {
          await call({ type: "complete", worker: id, task: task.id, ...(output && { output }) });
          break;
        } catch {
          await sleep(pollMs, undefined, { signal });
        }
      }
    } catch {
      // No leader to ask, or a step that threw (an agent step only throws on a bug: everything it
      // expects ends in a turn). The step is still held, and the next claim hands it back to the
      // queue, so this pause is what keeps a step that throws every time to one claim per pollMs
      // until its job's deadline ends it.
      if (signal?.aborted) break;
      await sleep(pollMs);
    }
  }
}
