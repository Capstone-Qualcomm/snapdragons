import { createHash } from "node:crypto";
import type { Json } from "./plan.ts";
import type { Message } from "./llm.ts";

// What the agent runtime's parts share: what the model may ask for in a turn, what the queue
// keeps of each turn, and the commands that carry them through the log.
//
// An agent job is a person's request in their own words. It runs as steps in the queue. A board
// that claims a step works through it in turns: it asks the model what to do next, does it if it
// is a read, and commits the turn to the log before the next one. A board taking over a lost
// step starts after the last committed turn, so finished turns are never run again.

// One model reply, once it has been checked. A board never writes to someone's apps: it
// proposes the write, and that person approves its exact arguments.
export type Action =
  | { type: "tool"; tool: string; args: Record<string, Json> }
  | { type: "apps"; apps: string[] }
  | { type: "spawn"; tasks: Array<{ label: string; goal: string; tools?: string[] }> }
  | { type: "propose"; tool: string; args: Record<string, Json>; why: string }
  | { type: "final"; answer: string };

// What the log keeps of one turn: the model's reply and what it was shown in return, both cut
// to a size the model would be shown anyway. run is which claim of the step made the turn, so a
// board that lost the step and claimed it again cannot land a turn from its first try.
export type TurnRec = {
  n: number;
  run: number;
  worker: string;
  // A repair turn is a reply that failed the checks, with the reason as its observation.
  kind: "tool" | "apps" | "repair" | "final" | "spawn" | "propose";
  tool?: string;
  // On an apps turn, the apps whose tools the step sees in full from then on.
  apps?: string[];
  ok?: boolean;
  reply: string;
  observation?: string;
  // Of the reply and observation: the same turn sent twice is told from a different one by this.
  sha: string;
  ms: number;
};

export const MAX_REPLY = 2000;
export const MAX_OBSERVATION = 4000;
// A step's final answer can be longer than a turn's reply: it is what the person reads.
export const MAX_ANSWER = 6000;
// What a change's outcome keeps. The gateway cuts it to this with a mark before the queue sees it,
// since the queue cuts what it applies without one, and an old log must replay to what it did.
export const MAX_OUTCOME = 2000;
// The longest a proposal's arguments may be, measured as the queue keeps them (agentQueue's
// argsLength), so the person can read all of what they approve. The board's checks refuse longer
// ones with a reason the model can act on, and the queue ends a job whose board sent one anyway.
export const MAX_ARGS = 8000;

// The most parts a split can give a turn each, from the turns the job could still hand out after
// the splitting turn: the step that carries on after the parts needs a turn too. A proposal is a
// yield with no parts, so it needs this to be at least 0 for its continuation. The queue refuses a
// yield the job cannot pay for, and the prompt offers only what it can, so both read the rule here.
export const partsPayable = (spare: number) => spare - 1;

// How a step ends. It rides on the step's last turn, so the turn and what follows from it
// commit together. A failed final is the loop's own word that the step could not do its work
// (its access ran out, the model could not be reached, or it ran out of turns or of usable replies,
// even with something found so far): the job ends with it as its error, and a part's continuation
// reads it as a part that could not finish.
export type Yield =
  | { kind: "final"; answer: string; failed?: boolean }
  | { kind: "spawn"; children: Array<{ label: string; goal: string; tools: string[] }> }
  | { kind: "propose"; tool: string; args: Record<string, Json>; why: string };

// A job's budget. The queue enforces these from the log alone, so every node agrees on them.
export type Limits = { turns: number; stepTurns: number; steps: number; fanout: number; deadlineMs: number };
export const DEFAULT_LIMITS: Limits = { turns: 40, stepTurns: 12, steps: 8, fanout: 6, deadlineMs: 15 * 60_000 };

// A tool as the model is told about it. The gateway holds what runs it.
// "strings" is a list of up to MAX_LIST non-empty strings; with enum, each item must be one of them.
// nullable: null is also allowed, and means clear the field.
export type Param = { type: "string" | "number" | "boolean" | "strings"; description: string; enum?: string[]; nullable?: boolean };
export const MAX_LIST = 50;
// A parameter's type in words, for messages to the model.
export const typeName = (param: Param) => (param.type === "strings" ? "list of strings" : param.type);
export type ToolSpec = { name: string; source: string; write: boolean; description: string; params: Record<string, Param>; required: string[] };

// One of the person's apps as it was when the job started: on, connected but turned off, not
// connected, or unknown when it did not say in time. as is who they are in it ("login: ana-l"), when
// its status says. It is personal, so it never goes in the log: the gateway keeps it with the job's
// capability and hands it to each board with the tools, so a board taking a step over has it too.
export type AppState = { app: string; state: "on" | "off" | "not connected" | "unknown"; as?: string[] };
export const APP_STATES: Array<AppState["state"]> = ["on", "off", "not connected", "unknown"];
// What a step is given when it starts: the tools, and who the person is in their apps.
export type Listing = { tools: ToolSpec[]; about: AppState[] };

// What the job itself carries in the queue. owner is the gateway's tag for the browser that
// asked; only the gateway can tell whose it is.
export type AgentJob = {
  owner: string;
  prompt: string;
  tools: string[];
  limits: Limits;
  // Turns and steps used so far, across every step of the job.
  turns: number;
  steps: number;
  // Time spent waiting for a person's decision does not count against the deadline.
  waitedMs: number;
  waitingSince: number | null;
  result: string | null;
  error?: string;
  // The IANA name of the asker's time zone, as their browser gave it, so "today" in the request
  // means their today. Only the name is kept: each board formats the time with it.
  timeZone?: string;
  // Which capability the job's steps carry, as capRefOf gives it, so a gateway that never heard back from
  // the start can still tell which job its capability is for. The capability cannot be had from it.
  capRef: string;
};

// A public stand-in for a capability: its hash, which tells nobody the capability itself.
export const capRefOf = (cap: string) => createHash("sha256").update(cap).digest("hex");

// The longest time zone name a job keeps. Real IANA names are far shorter.
export const MAX_TIME_ZONE = 64;

// A write the agent proposed, from proposal to outcome. It is executed at most once: the
// gateway commits "executing" before it calls the app, and one left there is marked
// uncertain for a person to check rather than tried again.
export type ActionRecord = {
  id: string;
  job: string;
  // The step that waits on it.
  gate: string;
  tool: string;
  args: Record<string, Json>;
  why: string;
  // Of the tool and arguments, so what is executed is what was approved.
  sha: string;
  status: "proposed" | "approved" | "rejected" | "executing" | "done" | "failed" | "uncertain";
  attempt?: string;
  outcome?: string;
  proposedAt: number;
  startedAt?: number;
};

// What a step waited on before it ran: its parts' answers, or the person's decision on a write and
// what came of it. unknown is set when the write may or may not have been made, failed when the app
// or the gateway's checks turned it down.
export type PartAnswer = { label: string; goal: string; answer: string };
export type Decision = { tool: string; args: Record<string, Json>; approved: boolean; outcome: string; unknown?: true; failed?: true };

// What a board is given with an agent step it claims: everything it needs to write the prompt.
export type AgentContext = {
  job: string;
  prompt: string;
  // When the person asked, by the orchestrator's clock, and in which time zone, so every board that
  // writes the prompt, now or after a takeover, tells the model the same date.
  askedAt: number;
  timeZone?: string;
  // A child step's own part of the job; null on the main line.
  goal: string | null;
  tools: string[];
  cap: string;
  // A child step reads and answers: it cannot spawn or propose.
  child: boolean;
  // Turns this step may still take: what is left of the budget it was given when it was made.
  turnsLeft: number;
  // Steps the job may still add, so the model is only offered a split or a proposal it can afford.
  stepsLeft: number;
  // Turns the job could still hand out if this step ended now, its unused budget given back: what a
  // split or a proposal is paid from. The board counts it down by each turn it takes.
  turnsSpare: number;
  // The main line's earlier steps, oldest first, so a later step knows what was already done: each
  // one's turns, and what it waited on, since the answer is often made from parts found steps ago.
  history: Array<{ task: string; turns: TurnRec[]; children?: PartAnswer[]; decision?: Decision }>;
  // What this step was waiting on: its children's answers, or a person's decision.
  children?: PartAnswer[];
  decision?: Decision;
};

// The commands. Each also carries `at`, the orchestrator's clock, like every other command.
export type AgentCommand = { type: "agent"; requestId: string; owner: string; cap: string; prompt: string; tools: string[]; limits?: Partial<Limits>; timeZone?: string };
export type TurnCommand = { type: "turn"; worker: string; task: string; run: number; n: number; rec: TurnRec; yield?: Yield };
export type DecideCommand = { type: "decide"; owner: string; action: string; approve: boolean };
// On end, ok is null when the request went out and no clear answer came back: the write may or may
// not have been made. Null rather than left out, since JSON drops an undefined field.
export type ActionCommand = { type: "action"; action: string; phase: "begin" | "end"; attempt: string; ok?: boolean | null; outcome?: string };
// Ends jobs past their deadline and marks writes left executing as uncertain. The orchestrator
// sends it from a timer, since applying a command never reads a clock.
export type SweepCommand = { type: "sweep" };

// What a step's loop is given to do its work with, so the loop itself has no network in it.
export type LoopDeps = {
  model: (messages: Message[], signal: AbortSignal) => Promise<string>;
  // A tool's result as text for the model. ok is false when the tool itself failed (not found,
  // not connected): the model sees why and can try something else.
  tool: (name: string, args: Record<string, Json>, signal: AbortSignal) => Promise<{ ok: boolean; text: string }>;
  // The tools the gateway knows and what it knows of the person, asked for once when the step starts.
  // Both this and tool throw agentLoop's Gone when the job's access to the person's apps has ended.
  manifest: (signal: AbortSignal) => Promise<Listing>;
  // Commits one turn. False means the step is no longer this board's, and the loop stops.
  commit: (turn: Omit<TurnCommand, "type" | "worker" | "task">) => Promise<boolean>;
  now?: () => number;
};
