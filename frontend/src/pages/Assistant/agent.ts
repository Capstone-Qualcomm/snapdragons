import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { seconds, sourceOf } from "../Cluster/cluster";
import type { Agent, Job, Task } from "../Cluster/cluster";
import type { SourceName } from "../Today/sources";

// An agent job as its owner reads it from GET /api/assistant/jobs/:id: everything the shared
// cluster state leaves out, which is each step's turns, a part's goal and answer, and the writes
// the job proposed. Shapes from backend/cluster/agent.ts.

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type Turn = {
  n: number;
  // Which claim of the step took this turn: above 1, another board took the step over.
  run: number;
  worker: string;
  // A repair turn is a reply that failed the checks, with the reason as its observation.
  kind: "tool" | "repair" | "final" | "spawn" | "propose";
  tool?: string;
  ok?: boolean;
  reply: string;
  observation?: string;
  ms: number;
};

export type AgentStep = Task & { turns?: Turn[]; goal?: string; answer?: string };

export type Action = {
  id: string;
  gate: string;
  tool: string;
  args: Record<string, Json>;
  why: string;
  // Names the exact arguments shown, so an approval cannot land on a proposal that changed.
  sha: string;
  status: "proposed" | "approved" | "rejected" | "executing" | "done" | "failed" | "uncertain";
  outcome?: string;
  proposedAt: number;
};

export type AgentDetail = { job: Job & { agent: Agent }; steps: AgentStep[]; actions: Action[] };

// With the browser's time zone, so "today" and "this week" in the request mean the person's own.
export const runAgent = (prompt: string) => api<{ job: Job }>("/api/assistant/run", { prompt, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
const getDetail = (id: string) => api<AgentDetail>(`/api/assistant/jobs/${encodeURIComponent(id)}`);
// A yes names the proposal by its sha; a no needs nothing more.
export const decide = (action: Action, approve: boolean) => api<{ action: Action }>(`/api/assistant/actions/${encodeURIComponent(action.id)}/decide`, approve ? { approve, sha: action.sha } : { approve });

// What changes in the cluster state when the job does: a new turn, a step claimed, finished or
// taken over, a wait for the person starting or ending, the job ending.
export function versionOf(job: Job, tasks: Task[]): string {
  return [job.doneAt, job.agent?.waitingSince, job.agent?.turns, ...tasks.map((task) => `${task.id}:${task.status}:${task.worker}:${task.turnCount ?? 0}`)].join("|");
}

// How soon a failed read of a job's detail is tried again.
const RETRY_MS = 2000;

// The owner's detail of one agent job. The page already polls the cluster state, so this asks only
// when that state shows the job changed (version), or when refresh is called after a decision: one
// request at a time, and a change seen meanwhile asks once more when it answers. A failed request
// keeps the last good answer and is tried again every RETRY_MS until one answers, since a job waiting
// at a gate changes nothing in the cluster state, and its approval card would otherwise never come.
// A 404 means there is none to show (someone else's job, or one gone). While the page is hidden the
// retries stop, and the read is made again when it is shown.
export function useAgentDetail(id: string | null, version: string) {
  const [detail, setDetail] = useState<AgentDetail | null>(null);
  const wanted = useRef(id);
  const inFlight = useRef(false);
  const again = useRef(false);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A retry that came due while the page was hidden.
  const missed = useRef(false);

  const stopRetrying = useCallback(() => {
    if (retry.current) clearTimeout(retry.current);
    retry.current = null;
    missed.current = false;
  }, []);

  const load = useCallback(async function load(): Promise<void> {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    stopRetrying();
    const job = wanted.current;
    if (!job) return;
    inFlight.current = true;
    try {
      const next = await getDetail(job);
      if (wanted.current === job) setDetail(next);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        if (wanted.current === job) setDetail(null);
      } else if (wanted.current === job) {
        retry.current = setTimeout(() => {
          retry.current = null;
          if (document.hidden) missed.current = true;
          else void load();
        }, RETRY_MS);
      }
    } finally {
      inFlight.current = false;
      if (again.current) {
        again.current = false;
        void load();
      }
    }
  }, [stopRetrying]);

  useEffect(() => {
    wanted.current = id;
    if (id) void load();
    else stopRetrying();
  }, [id, version, load, stopRetrying]);

  useEffect(() => {
    const shown = () => {
      if (!document.hidden && missed.current) void load();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      document.removeEventListener("visibilitychange", shown);
      // Nothing is read for a page that is gone.
      wanted.current = null;
      stopRetrying();
    };
  }, [load, stopRetrying]);

  return { detail: detail && detail.job.id === id ? detail : null, refresh: load };
}

// The gateway's tools (backend/cluster/tools/<app>.ts), as a person would say what each does.
const TOOL_WORDS: Record<string, string> = {
  "jira.my_issues": "Read your open Jira issues",
  "jira.projects": "List your Jira projects",
  "jira.transitions": "Check how a Jira issue can move",
  "jira.search": "Search Jira",
  "jira.issue": "Read a Jira issue",
  "jira.people": "Look up people in Jira",
  "jira.api": "Read something else in Jira",
  "jira.update_issue": "Change a Jira issue",
  "jira.create_issue": "Create a Jira issue",
  "jira.comment": "Comment on a Jira issue",
  "github.my_issues": "Read your GitHub issues and pull requests",
  "github.search": "Search GitHub issues and pull requests",
  "github.item": "Read a GitHub issue or pull request",
  "github.repos": "List the GitHub repositories the app is on",
  "github.api": "Read something else in GitHub",
  "github.comment": "Comment on a GitHub issue or pull request",
  "github.create_issue": "Create a GitHub issue",
  "github.update_issue": "Change a GitHub issue or pull request",
  "slack.messages": "Read your Slack messages",
  "slack.search": "Search Slack",
  "slack.thread": "Read a Slack thread",
  "slack.history": "Read a Slack conversation",
  "slack.people": "Look up people in Slack",
  "slack.api": "Read something else in Slack",
  "slack.send": "Send a Slack message",
  "outlook.messages": "Read your unread Outlook mail",
  "outlook.search": "Search your Outlook mail",
  "outlook.recent": "Read the newest mail in an Outlook folder",
  "outlook.thread": "Read an email conversation",
  "outlook.api": "Read something else in Outlook",
  "outlook.reply": "Reply to an email",
  "outlook.send": "Send a new email",
  "outlook.forward": "Forward an email",
  "outlook.delete": "Delete an email",
  "outlook.mark": "Mark an email read, unread or flagged",
  "outlook.move": "Move an email",
  "teams.messages": "Read your Teams messages",
  "teams.chats": "List your Teams chats",
  "teams.chat": "Read a Teams chat",
  "teams.search": "Search your Teams chats",
  "teams.api": "Read something else in Teams",
  "teams.send": "Send a Teams message",
  "notion.pages": "List your Notion pages",
  "notion.search": "Find Notion pages by title",
  "notion.page": "Read a Notion page",
  "notion.rows": "Read a Notion database",
  "notion.api": "Read something else in Notion",
  "notion.create_page": "Create a Notion page",
  "notion.append": "Add to the end of a Notion page",
  "notion.comment": "Comment on a Notion page",
};

// A tool the page does not know yet still reads as its own name.
export const toolWords = (tool: string) => TOOL_WORDS[tool] ?? tool;

// What each argument of a write is, as the approval card labels it: what the value is to the person
// approving, not the argument's name. Most items can be named by an id or by their link. A Teams write
// given a message goes to that message's chat. An argument the page does not know shows its own name.
const GITHUB_ITEM = { repository: "Repository, or the issue or pull request's link", number: "Issue or pull request number" };
const NOTION_PAGE = "Notion page (id or link)";
const ARG_WORDS: Record<string, Record<string, string>> = {
  "jira.update_issue": {
    key: "Jira issue",
    transitionId: "Status change (transition id)",
    summary: "New title",
    assignee: "Assign to (Jira account id)",
    priority: "Priority",
    labels: "Labels, replacing the old ones",
    dueDate: "Due date",
    description: "New description, replacing the old one",
    storyPointEstimate: "Story points",
  },
  "jira.create_issue": {
    projectKey: "Jira project",
    summary: "Title",
    description: "Description",
    issueType: "Issue type",
    assignee: "Assign to (Jira account id)",
    labels: "Labels",
    storyPointEstimate: "Story points",
    parentKey: "Under the issue",
  },
  "jira.comment": { key: "Jira issue", body: "Comment" },
  "github.comment": { ...GITHUB_ITEM, body: "Comment" },
  "github.create_issue": { repository: "Repository", title: "Title", body: "Description", labels: "Labels", assignees: "Assign to (GitHub logins)" },
  "github.update_issue": {
    ...GITHUB_ITEM,
    state: "Close or reopen",
    title: "New title",
    body: "New description, replacing the old one",
    labels: "Labels, replacing the old ones",
    assignees: "Assign to (GitHub logins), replacing who is assigned now",
  },
  "slack.send": { id: "Where to post (a Slack conversation or message, by id or link)", text: "Message", thread: "Posted" },
  "outlook.reply": { id: "Email it replies to (id or link)", comment: "Reply", replyAll: "Sent to" },
  "outlook.send": { to: "To", cc: "Copy to", subject: "Subject", body: "Message" },
  "outlook.forward": { id: "Email to forward (id or link)", to: "Forward to", comment: "Note above the forwarded email" },
  "outlook.delete": { id: "Email to move to Deleted Items (id or link)" },
  "outlook.mark": { id: "Email (id or link)", read: "Read or unread", flagged: "Flag" },
  "outlook.move": { id: "Email to move (id or link)", folder: "Move to" },
  "teams.send": { id: "Teams chat (by the id of a message in it)", chat: "Teams chat (id or link)", text: "Message" },
  "notion.create_page": { parent: "Notion page or database it goes in (id or link)", parentKind: "Under a", title: "Title", text: "Text" },
  "notion.append": { id: NOTION_PAGE, text: "Text to add at the end" },
  "notion.comment": { id: NOTION_PAGE, text: "Comment" },
};

export const argWords = (tool: string, arg: string) => ARG_WORDS[tool]?.[arg] ?? arg;

// A null argument takes a value away, so the card says what goes rather than showing "null".
// These are every argument a tool takes null for.
const CLEARED: Record<string, Record<string, string>> = {
  "jira.update_issue": { assignee: "Nobody: it will be unassigned", dueDate: "The due date will be removed", storyPointEstimate: "The estimate will be removed" },
};

// What a value means for an argument where the value alone does not say it: a yes or no, a choice, or
// an empty list. Keyed by the value as text: "true", "closed", "[]".
const ALL_REMOVED = "None: all will be removed";
const MEANS: Record<string, Record<string, Record<string, string>>> = {
  "jira.update_issue": { labels: { "[]": ALL_REMOVED } },
  "github.update_issue": { state: { open: "Reopen it", closed: "Close it" }, labels: { "[]": ALL_REMOVED }, assignees: { "[]": ALL_REMOVED } },
  "slack.send": { thread: { true: "As a reply in the thread", false: "In the conversation, not a thread" } },
  "outlook.reply": { replyAll: { true: "Everyone on the email", false: "The sender only" } },
  "outlook.send": { cc: { "[]": "Nobody" } },
  "outlook.mark": { read: { true: "Mark as read", false: "Mark as unread" }, flagged: { true: "Flag for follow-up", false: "Clear the flag" } },
  "outlook.move": { folder: { archive: "Archive", inbox: "Inbox" } },
  "notion.create_page": { parentKind: { page: "Page", database: "Database, as a new row" } },
};

// An argument as the approval card shows it: text as written, null as what it removes, a value with a
// meaning above as that meaning, a list one item per line, a yes or no in words, anything else as JSON.
export function valueWords(tool: string, arg: string, value: Json): string {
  if (value === null) return CLEARED[tool]?.[arg] ?? "Nothing: it will be cleared";
  const meant = MEANS[tool]?.[arg]?.[typeof value === "string" ? value : JSON.stringify(value)];
  if (meant) return meant;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.length ? value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n") : "None";
  return JSON.stringify(value, null, 2);
}

// The arguments holding what a write says, so a change in the report can show it. A change that only
// moves, marks or sets fields says nothing; its outcome names what changed.
const SAID: Record<string, string[]> = {
  "jira.create_issue": ["summary"],
  "jira.comment": ["body"],
  "github.comment": ["body"],
  "github.create_issue": ["title"],
  "slack.send": ["text"],
  "outlook.reply": ["comment"],
  "outlook.send": ["subject", "body"],
  "outlook.forward": ["comment"],
  "teams.send": ["text"],
  "notion.create_page": ["title"],
  "notion.append": ["text"],
  "notion.comment": ["text"],
};

// A change as the report lists it: what it was, where it stands, and what it said.
export function changeWords(action: Action): string {
  const said = (SAID[action.tool] ?? []).flatMap((arg) => (typeof action.args[arg] === "string" ? [` ${argWords(action.tool, arg)}: “${action.args[arg]}”`] : []));
  return `${toolWords(action.tool)}: ${actionWords(action).text}${said.join("")}`;
}

// The model replies {"thought": "...", "action": {...}}. Its thought is the line a person reads;
// a reply that is not that shape has no thought, and the row falls back to what the turn did.
export function thoughtOf(reply: string): string | null {
  try {
    const parsed: unknown = JSON.parse(reply);
    const thought = (parsed as { thought?: unknown } | null)?.thought;
    return typeof thought === "string" && thought.trim() ? thought.trim() : null;
  } catch {
    return null;
  }
}

// What a turn did, before its thought.
export function turnWords(turn: Turn): string {
  switch (turn.kind) {
    case "tool": return toolWords(turn.tool ?? "a tool");
    case "spawn": return "Split the work into parts";
    case "propose": return `Asked you to approve: ${toolWords(turn.tool ?? "a change")}`;
    // A final that could not do its work says why in the step's answer or the job's error.
    case "final": return "Finished this step";
    case "repair": return "The model's reply could not be used; it tried again";
  }
}

// The apps a job read, in the order it first read each: the source of every tool turn that worked.
export function appsRead(steps: AgentStep[]): SourceName[] {
  const read = steps.flatMap((step) => step.turns ?? []).filter((turn) => turn.kind === "tool" && turn.ok !== false && turn.tool);
  return [...new Set(read.map((turn) => sourceOf(turn.tool!)).filter((name) => name !== null))];
}

export const duration = (ms: number) => (ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : seconds(ms));

// Still waiting on the person: an approved write the gateway has not begun can still be run or turned down.
export const isOpen = (action: Action) => action.status === "proposed" || action.status === "approved";

// Where a proposed write stands, in words, with the tone of its line.
export function actionWords(action: Action): { text: string; tone: string } {
  switch (action.status) {
    case "proposed": return { text: "Waiting for your decision. Nothing has been sent.", tone: "is-warn" };
    case "approved": return { text: "You approved this, but it has not been carried out yet.", tone: "is-warn" };
    case "executing": return { text: "Carrying it out…", tone: "is-busy" };
    case "done": return { text: action.outcome ? `Done: ${action.outcome}` : "Done.", tone: "is-ok" };
    case "failed": return { text: `Failed: ${action.outcome ?? "the app gave no reason."}`, tone: "is-bad" };
    // The gateway's sentence, when it ran the write and no clear answer came back, says which app to check
    // and which part may not have been made; one the gateway never finished has none.
    case "uncertain": return { text: action.outcome || "This may or may not have happened — check the app before asking again.", tone: "is-bad" };
    case "rejected": return { text: action.outcome ? `Not done: ${action.outcome}` : "You rejected this. Nothing was sent.", tone: "" };
  }
}
