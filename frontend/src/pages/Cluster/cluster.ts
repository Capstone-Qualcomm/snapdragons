import { useCallback, useEffect, useRef, useState } from "react";
import { apiPath } from "../../lib/urls";
import { titles } from "../Today/sources";
import type { SourceName } from "../Today/sources";

// The shape of GET /api/cluster/state, from backend/cluster/server.ts.

export type Run = { worker: string; start: number; heardAt: number; end: number | null; from: number; to: number; outcome: "running" | "done" | "lost"; lostAt?: number };
export type Meter = { verb: string; noun: string; total: number };
export type Preview =
  | { kind: "list"; look: string; rows: Array<[string, string]> }
  | { kind: "page"; look: string; pages: Array<{ url: string; lines: string[] }> }
  | { kind: "calendar"; days: string[]; busy: Array<[number, number, number]> };
export type Found = { marks?: Array<[number, string]>; chips?: string[]; pages?: string[][]; slots?: Array<[number, number, number]> };
// quoted is set by the Assistant when short is the start of what an agent step answered.
export type StepOutput = { summary: string; short: string; data: unknown; found?: Found; quoted?: boolean };
export type Task = {
  id: string;
  input: string;
  status: "queued" | "claimed" | "done";
  worker: string | null;
  lostBy: string[];
  job: string | null;
  after: string[];
  progress: number;
  runs: Run[];
  // Assistant plan steps: input is then the board's plain-English instruction.
  skill?: string;
  // The 2–4 words and the icon drawn on its chip.
  label?: string;
  icon?: string;
  // Its real input in small, and what it found, for the board's live preview.
  preview?: Preview;
  found?: Found | null;
  stage?: number;
  meter?: Meter;
  output?: StepOutput | null;
  assignee?: string | null;
  role?: "orchestrator";
  // A refresh step that loaded one source's list ("slack"); its output says what came back.
  source?: string;
  // A step of an agent job, or the gate where one waits for the person's decision. Its turns are
  // only for its owner (GET /api/assistant/jobs/:id); the shared state says how many there are.
  kind?: "agent" | "gate";
  turnCount?: number;
  // One part of a split agent job.
  child?: boolean;
  // The turns the step may take.
  budget?: number;
};
export type Section =
  | { title: string; kind: "table"; columns: string[]; rows: string[][] }
  | { title: string; kind: "list"; items: string[] }
  | { title: string; kind: "text"; body: string }
  | { title: string; kind: "cards"; cards: Array<{ title: string; subtitle: string; lines: string[] }> };
export type Result = { headline: string; stats: Array<{ value: string; label: string }>; sections: Section[] };
export type Plan = { scenario: string; prompt: string; pace: number; stage: number; stages: Array<{ label: string; short: string; icon: string }>; result: Result | null; error?: string };
export type Limits = { turns: number; stepTurns: number; steps: number; fanout: number; deadlineMs: number };
// A request in the person's own words that the boards work through turn by turn, from backend/cluster/agent.ts.
export type Agent = { prompt: string; tools: string[]; limits: Limits; turns: number; steps: number; waitingSince: number | null; result: string | null; error?: string };
// private marks someone else's agent job: the state shows it running, with nothing of what it is about.
export type Job = { id: string; name: string; queuedAt: number; doneAt: number | null; nodes: number | null; plan?: Plan; agent?: Agent; private?: boolean };

// Raft needs a majority of the members up to elect an orchestrator or commit anything.
export const majority = (members: number) => Math.floor(members / 2) + 1;

// Set while too few members are up for any board to win an election, so the
// cluster waits until a board restarts.
export function stalled(cluster: ClusterState) {
  if (cluster.orchestrator) return null;
  const members = cluster.members.length;
  const up = cluster.nodes.filter((node) => node.up && node.member).length;
  const needed = majority(members);
  return members > 0 && up < needed ? { up, members, needed } : null;
}

const ordinals = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh"];

// What a stalled cluster is waiting for, in words: "a third board", or "2 more boards".
export function waitingFor({ up, needed }: { up: number; needed: number }) {
  const missing = needed - up;
  return missing === 1 && ordinals[needed] ? `a ${ordinals[needed]} board` : `${missing} more ${missing === 1 ? "board" : "boards"}`;
}

// Today's refreshes, without the Assistant's plans and agent jobs.
export const refreshes = (jobs: Job[]) => jobs.filter((job) => !job.plan && !job.agent);
// The newest refresh that finished, for the Last refresh stat.
export const lastRefresh = (cluster: ClusterState | null) => (cluster ? refreshes(cluster.jobs).filter((job) => job.doneAt !== null).at(-1) : undefined);
export type QueueWorker = { id: string; alive: boolean; leaving: boolean; done: number; current: string | null };
export type Term = { term: number; orchestrator: string; at: number };
export type RaftNode = {
  id: string;
  up: boolean;
  member: boolean;
  role?: "worker" | "candidate" | "orchestrator";
  term?: number;
  votes?: string[];
  members?: string[];
  commitIndex?: number;
  lastIndex?: number;
  // Milliseconds until this node would ask for votes, and since it last heard from an orchestrator.
  electionIn?: number;
  quietFor?: number | null;
  // How a real board reaches the gateway: through the relay on orsat, how long a round trip
  // takes, and since when it has been connected (or not). Absent for nodes on one machine.
  link?: { via: string; connected: boolean; since: number | null; rttMs: number | null };
};
export type ClusterEvent = { at: number; text: string };
export type ClusterState = {
  tasks: Task[];
  // Newest first.
  events: ClusterEvent[];
  jobs: Job[];
  workers: QueueWorker[];
  terms: Term[];
  now: number;
  auto: boolean;
  maxNodes: number;
  orchestrator: string | null;
  term: number | null;
  members: string[];
  nodes: RaftNode[];
  // Set when the cluster is the real Uno Q boards: join is the command a new board runs.
  boards?: boolean;
  join?: string;
};

const POLL_MS = 500;

function isClusterState(value: unknown): value is ClusterState {
  const state = value as ClusterState | null;
  return (
    Array.isArray(state?.tasks) &&
    Array.isArray(state?.jobs) &&
    Array.isArray(state?.workers) &&
    Array.isArray(state?.nodes) &&
    typeof state?.now === "number" &&
    state.tasks.every((task) => task && ["queued", "claimed", "done"].includes(task.status) && Array.isArray(task.runs)) &&
    state.nodes.every((node) => node && typeof node.id === "string" && typeof node.up === "boolean")
  );
}

// Polls the gateway, and keeps the gap between its clock and this browser's so
// the timeline can move smoothly between polls.
export function useCluster() {
  const [cluster, setCluster] = useState<ClusterState | null>(null);
  const [failed, setFailed] = useState(false);
  const offset = useRef(0);
  // Only the newest request's answer is kept, so a slow poll cannot undo a reload.
  const latest = useRef(0);
  // When this page last saw each node answer the gateway, in the gateway's clock.
  const [lastSeen, setLastSeen] = useState<Record<string, number>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    const id = ++latest.current;
    try {
      const response = await fetch(apiPath("/api/cluster/state"), { cache: "no-store", signal });
      const state: unknown = await response.json();
      if (id !== latest.current) return;
      if (!response.ok || !isClusterState(state)) throw new Error("Cluster unavailable");
      offset.current = state.now - Date.now();
      setCluster({ ...state, events: Array.isArray(state.events) ? state.events : [] });
      setLastSeen((seen) => ({ ...seen, ...Object.fromEntries(state.nodes.filter((node) => node.up).map((node) => [node.id, state.now])) }));
      setFailed(false);
    } catch {
      if (id === latest.current && !signal?.aborted) setFailed(true);
    }
  }, []);

  // The next poll waits for the last one to answer, and none go out while the tab is hidden.
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (document.visibilityState !== "hidden") await load(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(poll, POLL_MS);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load]);

  // Stable, so the clocks that read it are not restarted after every poll.
  const serverNow = useCallback(() => Date.now() + offset.current, []);
  return { cluster, failed, reload: load, serverNow, lastSeen };
}

// The cluster's time, re-read a few times a second so the timeline's blocks and
// the Assistant's chips move between polls.
export function useClock(serverNow: () => number) {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const timer = setInterval(() => setNow(serverNow()), 200);
    return () => clearInterval(timer);
  }, [serverNow]);
  return now;
}

// Sends a Cluster view action to the gateway. Resolves with the error message, or null.
export async function send(path: string, body: unknown = {}): Promise<string | null> {
  try {
    const response = await fetch(apiPath(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (response.ok) return null;
    const data = await response.json().catch(() => null);
    return data?.error ?? `The cluster answered ${response.status}.`;
  } catch {
    return "The cluster is not reachable.";
  }
}

// "Fetch Slack messages" comes from Slack, and so does the agent's tool "slack.send"; the ranking step has no source.
export function sourceOf(step: string): SourceName | null {
  const match = step.match(/\b(Jira|Slack|GitHub|Outlook|Teams|Notion)\b/i);
  return match ? (match[1].toLowerCase() as SourceName) : null;
}

// The short name drawn on a timeline block: "Slack", or "Rank".
export function shortName(step: string): string {
  const source = step.match(/\b(Jira|Slack|GitHub|Outlook|Teams)\b/i);
  return source ? titles[source[1].toLowerCase() as SourceName] : step.startsWith("Rank") ? "Rank" : step;
}

// A step in words while it runs: "Fetching Slack", "Ranking the list".
export function stepLabel(step: string): string {
  const name = shortName(step);
  if (name === "Rank") return "Ranking the list";
  return name === step ? step : `Fetching ${name}`;
}

// "Q-02" is a simulated board's id on the network; people see "Board 2".
// A real board is named for its owner: "q-sanyam" is "Sanyam".
export function boardName(id: string): string {
  const number = id.match(/^Q-0*(\d+)$/)?.[1];
  if (number) return `Board ${number}`;
  const owner = id.match(/^q-([a-z0-9-]+)$/)?.[1];
  return owner ? owner.charAt(0).toUpperCase() + owner.slice(1) : id;
}

// The same, for every board id inside a sentence from the cluster's log.
export function withBoardNames(text: string): string {
  return text.replace(/\b(Q-\d+|q-[a-z0-9-]+)\b/g, boardName);
}

// One line of the cluster's log as a plain sentence, with task and job ids
// turned into what they are: "Board 1 took over Fetch Slack messages from
// Board 3 at 40%".
export function describeEvent(text: string, tasks: Task[]): string {
  const step = (id: string) => tasks.find((task) => task.id === id)?.input ?? "a step";
  const rules: Array<[RegExp, (...parts: string[]) => string]> = [
    [/^(\S+) resumed (T-\d+) \((.+)\) at (\d+%), lost by (\S+)$/, (who, _id, input, at, from) => `Orchestrator gave ${from}'s “${input}” to ${who} at ${at}`],
    [/^(\S+) claimed T-\d+ \((.+)\)$/, (who, input) => `${who} started “${input}”`],
    [/^(\S+) completed (T-\d+)$/, (who, id) => {
      // A finished fetch says what the board loaded: "Board 2 finished “Fetch Slack messages”: Loaded 12 Slack messages".
      const task = tasks.find((candidate) => candidate.id === id);
      return task?.source && task.output ? `${who} finished “${task.input}”: ${task.output.summary}` : `${who} finished “${step(id)}”`;
    }],
    [/^(T-\d+) back in the queue at (\d+%), from (\S+)$/, (id, at, from) => `Orchestrator took “${step(id)}” back from ${from} at ${at}`],
    [/^(T-\d+) back in the queue at (\d+%)$/, (id, at) => `“${step(id)}” went back in the queue at ${at}`],
    [/^Plan J-\d+ done in (\S+ s) on (\d+) nodes?$/, (time, count) => `Job finished in ${time} on ${count} ${count === "1" ? "board" : "boards"}`],
    [/^J-\d+ .+ queued as (\d+) steps$/, (count) => `Refresh queued as ${count} steps`],
    [/^J-\d+ done in (\S+ s) on (\d+) nodes?$/, (time, count) => `Refresh finished in ${time} on ${count} ${count === "1" ? "board" : "boards"}`],
    [/^(\S+) stopped responding$/, (who) => `${who} stopped responding`],
    [/^(\S+) elected orchestrator for term (\d+)$/, (who) => `${who} was elected orchestrator`],
    [/^Members are now (.*)$/, (list) => `Boards in the cluster: ${list}`],
  ];
  for (const [pattern, say] of rules) {
    const match = text.match(pattern);
    if (match) return withBoardNames(say(...match.slice(1)));
  }
  return withBoardNames(text);
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}
