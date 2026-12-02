import { MAX_OBSERVATION } from "./agent.ts";
import type { ToolSpec } from "./agent.ts";
import type { Json } from "./plan.ts";

// The tools an agent job can use. Each is a route a source backend already serves the app's own
// pages, called as the person who asked, so a tool can do nothing that person's page could not.
// The gateway runs them: boards see only their specs and the text they return.
//
// Reads run when a board asks. Writes are declared here so the model can propose one, but only
// the gateway's executor runs a write, with the arguments the person approved.

// How a tool reaches a source: a GET, or with a body a POST of it as JSON.
export type ToolContext = { fetchSource: (source: string, path: string, body?: Record<string, Json>) => Promise<Response> };
// check says why arguments of the right types are still not ones the source should be sent, or null.
export type Tool = ToolSpec & { run: (args: Record<string, Json>, ctx: ToolContext) => Promise<string>; check?: (args: Record<string, Json>) => string | null };

// Each source by name, as the person sees it.
export const TITLES: Record<string, string> = { jira: "Jira", github: "GitHub", slack: "Slack", outlook: "Outlook", teams: "Teams", notion: "Notion" };

// What a drafted change may be, the same whether the Assistant's prepare route drafted it or the agent
// proposed it: Jira's story point scale, and the sizes the sources take.
export const STORY_POINTS = [1, 2, 3, 5, 8, 13, 21];
export const MAX_TEXT = 65_536;
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{1,19}$/;

// Why a ticket is not one Jira will create, or null.
export function ticketProblem(ticket: unknown): string | null {
  if (!ticket || typeof ticket !== "object") return "A ticket must be an object.";
  const { projectKey, summary, description, issueType } = ticket as Record<string, unknown>;
  if (typeof projectKey !== "string" || !PROJECT_KEY.test(projectKey)) return "projectKey must be a Jira project key like APP, from jira.projects.";
  if (typeof summary !== "string" || !summary.trim() || summary.length > 255) return "summary must be 1 to 255 characters.";
  if (typeof description !== "string" || description.length > 20_000) return "description must be at most 20,000 characters.";
  if (typeof issueType !== "string" || issueType.length > 50) return "issueType must be at most 50 characters.";
  return null;
}

// Text a write sends, no longer than the Assistant's prepare route lets a draft be.
const textWithin = (name: string) => (args: Record<string, Json>) => (String(args[name] ?? "").length > MAX_TEXT ? `${name} must be at most ${MAX_TEXT.toLocaleString("en-US")} characters.` : null);

// A source's refusal or failure, in its own words where it gave some, with the status to pass on.
// unknown is set when the request may have reached the source and no clear answer came back (no
// answer, a timeout, a 5xx, a body that could not be read): a write sent then may or may not have been
// made. A 4xx is the source refusing, so nothing was done.
export class SourceError extends Error {
  status: number;
  unknown: boolean;
  constructor(message: string, status: number, unknown = false) {
    super(message);
    this.status = status;
    this.unknown = unknown;
  }
}

// Errors fetch gives when the connection was never made, so nothing was sent.
const NOT_SENT = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"];

// A source's routes as the browser behind sid, the way the app's own page calls them: with its sid
// cookie, and on a POST the app's origin, since the source backends take POSTs from the app only.
// A tool gets as long as the app's own page waits; a quick question can be given less.
export function fetchAs(sid: string, sourceUrl: (source: string) => string, appOrigin: string, timeoutMs = 55_000): ToolContext["fetchSource"] {
  return (source, path, body) => fetch(sourceUrl(source) + path, {
    method: body ? "POST" : "GET",
    headers: body ? { cookie: `sid=${sid}`, origin: appOrigin, "content-type": "application/json" } : { cookie: `sid=${sid}` },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// The source's answer, or its own words for why not: "Slack is not connected. Connect Slack."
async function call(ctx: ToolContext, source: string, path: string, body?: Record<string, Json>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await ctx.fetchSource(source, path, body);
  } catch (cause) {
    const code = ((cause as Error).cause as { code?: unknown } | undefined)?.code;
    throw new SourceError(`The ${TITLES[source]} backend could not be reached.`, 502, !NOT_SENT.includes(code as string));
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const refused = response.status >= 400 && response.status < 500;
  if (!response.ok) throw new SourceError(typeof data?.error === "string" ? data.error : `${TITLES[source]} answered with HTTP ${response.status}.`, response.status, !refused);
  if (!data) throw new SourceError(`${TITLES[source]} answered with something other than JSON.`, 502, true);
  return data;
}

// A write's call. When it may have been made, the error says so in the tool's own words (unsure), so
// the person checks the app instead of asking again and having it made twice.
async function send(ctx: ToolContext, source: string, path: string, body: Record<string, Json>, unsure: string): Promise<Record<string, unknown>> {
  try {
    return await call(ctx, source, path, body);
  } catch (cause) {
    if (cause instanceof SourceError && cause.unknown) throw new SourceError(`${unsure}: check ${TITLES[source]}. ${cause.message}`, cause.status, true);
    throw cause;
  }
}

function listIn<T>(data: Record<string, unknown>, key: string, source: string): T[] {
  if (!Array.isArray(data[key])) throw new SourceError(`${TITLES[source]} answered without its ${key}.`, 502);
  return data[key] as T[];
}

// An id that goes into a source's path, checked against the shape that source gives its ids, so
// nothing the model read can point the call at another route. Encoded, since it goes in a path.
function pathId(value: Json, shape: RegExp, what: string): string {
  if (typeof value !== "string" || !shape.test(value)) throw new Error(what);
  return encodeURIComponent(value);
}

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;
const SLACK_ID = /^[A-Z0-9]{2,20}:\d{1,12}\.\d{1,8}$/;
const OUTLOOK_ID = /^[A-Za-z0-9+/=_-]{1,400}$/;
const TEAMS_ID = /^19:[\w.@-]{1,200}:\d{1,20}$/;
const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;
// GitHub names have no slashes, and a repository cannot be called "." or "..", which a URL would read as a step up.
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

// Whitespace folded, for text shown on one line.
const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

// Folded and cut to n characters, for a snippet.
function snip(value: unknown, n: number): string {
  const text = oneLine(value);
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

function when(value: unknown): string {
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? "unknown time" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const count = (n: number) => n.toLocaleString("en-US");

// Every entry under its count, as one text: a conversation is read as a whole, a part at a time.
const listed = <T>(items: T[], entry: (item: T) => string, noun: string) => (items.length ? [`${count(items.length)} ${noun}:`, ...items.map(entry)] : [`No ${noun}.`]).join("\n");

type JiraIssue = { key: string; summary: string; status: string; issueType: string; updated: string | null; description: string; sprints: string[]; labels: string[]; storyPointEstimate: number | null; reporter: string };
type GitHubItem = { kind: string; repository: string; number: number; title: string; updatedAt: string; url: string };
type ChatMessage = { id: string; kind?: string; from: string; where?: string; text: string; sentAt: string };
type OutlookMessage = { id: string; from: string; subject: string; receivedAt: string; content?: string };
type NotionPage = { id: string; title: string; updatedAt: string; content?: string };

const chatLine = (message: ChatMessage) => `${message.id} | ${message.kind === "dm" ? "direct message" : "mention"} from ${message.from} in ${message.where} | ${when(message.sentAt)} | ${snip(message.text, 300)}`;

export const TOOLS: Tool[] = [
  {
    name: "jira.my_issues",
    source: "jira",
    write: false,
    description: "Your open Jira issues (assigned to you, not done), most recently updated first: key, status, type, story points, summary, sprint, labels, last update, reporter and the start of the description. Use a key (like APP-12) with jira.transitions or jira.update_issue.",
    params: {},
    required: [],
    async run(args, ctx) {
      const issues = listIn<JiraIssue>(await call(ctx, "jira", "/api/jira/issues"), "issues", "jira");
      return listed(issues, (issue) => {
        const points = issue.storyPointEstimate === null ? "" : `, ${issue.storyPointEstimate} points`;
        const sprint = issue.sprints.length ? ` | sprint ${issue.sprints.join(", ")}` : "";
        const labels = issue.labels.length ? ` | labels ${issue.labels.join(", ")}` : "";
        const description = issue.description ? `\n  ${snip(issue.description, 200)}` : "";
        return `${issue.key} [${issue.status}, ${issue.issueType}${points}] ${snip(issue.summary, 150)}${sprint}${labels} | updated ${when(issue.updated)}, reported by ${issue.reporter}${description}`;
      }, "open Jira issues");
    },
  },
  {
    name: "jira.projects",
    source: "jira",
    write: false,
    description: "The Jira projects you can see: each project's key and name. Use a key with jira.create_issue.",
    params: {},
    required: [],
    async run(args, ctx) {
      const projects = listIn<{ key: string; name: string }>(await call(ctx, "jira", "/api/jira/projects"), "projects", "jira");
      return listed(projects, (project) => `${project.key}: ${snip(project.name, 150)}`, "Jira projects");
    },
  },
  {
    name: "jira.transitions",
    source: "jira",
    write: false,
    description: "The status changes one Jira issue can make right now: each transition's id, its name and the status it leads to. Call it before proposing jira.update_issue with a transitionId.",
    params: { key: { type: "string", description: "The issue key, like APP-12, from jira.my_issues." } },
    required: ["key"],
    async run(args, ctx) {
      const key = pathId(args.key, ISSUE_KEY, "key must be a Jira issue key like APP-12.");
      const transitions = listIn<{ id: string; name: string; status: string }>(await call(ctx, "jira", `/api/jira/issues/${key}/transitions`), "transitions", "jira");
      return listed(transitions, (transition) => `transitionId ${transition.id}: "${snip(transition.name, 80)}" moves it to ${snip(transition.status, 80)}`, `status changes for ${args.key}`);
    },
  },
  {
    name: "github.my_issues",
    source: "github",
    write: false,
    description: "Open GitHub issues and pull requests assigned to you: repository, number, kind, title, last update and link. Use the repository (owner/name) and number with github.comment.",
    params: {},
    required: [],
    async run(args, ctx) {
      const items = listIn<GitHubItem>(await call(ctx, "github", "/api/github/issues"), "issues", "github");
      return listed(items, (item) => `${item.repository}#${item.number} [${item.kind === "pull_request" ? "pull request" : "issue"}] ${snip(item.title, 200)} | updated ${when(item.updatedAt)} | ${item.url}`, "open GitHub issues and pull requests");
    },
  },
  {
    name: "slack.messages",
    source: "slack",
    write: false,
    description: "Slack messages from the last three days that may need you: mentions of you and direct messages you have not answered, newest first. Each starts with its id (like C0123ABC:1712345678.000100), for slack.thread or slack.send.",
    params: {},
    required: [],
    async run(args, ctx) {
      return listed(listIn<ChatMessage>(await call(ctx, "slack", "/api/slack/messages"), "messages", "slack"), chatLine, "Slack messages");
    },
  },
  {
    name: "slack.thread",
    source: "slack",
    write: false,
    description: "The unread messages in the Slack conversation a message is in, oldest first, with who wrote each. id is a message id from slack.messages.",
    params: { id: { type: "string", description: "A message id from slack.messages, like C0123ABC:1712345678.000100." } },
    required: ["id"],
    async run(args, ctx) {
      const id = pathId(args.id, SLACK_ID, "id must be a Slack message id from slack.messages, like C0123ABC:1712345678.000100.");
      const messages = listIn<ChatMessage>(await call(ctx, "slack", `/api/slack/messages/${id}/context`), "messages", "slack");
      return listed(messages, (message) => `${message.from}, ${when(message.sentAt)}: ${oneLine(message.text)}`, "unread messages in that conversation");
    },
  },
  {
    name: "outlook.messages",
    source: "outlook",
    write: false,
    description: "Your unread Outlook emails from the last three days, newest first: id, sender, subject and when. Use an id with outlook.thread to read it or outlook.reply to answer it.",
    params: {},
    required: [],
    async run(args, ctx) {
      const messages = listIn<OutlookMessage>(await call(ctx, "outlook", "/api/outlook/messages"), "messages", "outlook");
      return listed(messages, (message) => `${message.id} | from ${message.from} | ${when(message.receivedAt)} | ${snip(message.subject, 200)}`, "unread emails");
    },
  },
  {
    name: "outlook.thread",
    source: "outlook",
    write: false,
    description: "The email conversation a message belongs to, oldest first, with each email's id, sender, time, subject and text. id is an email id from outlook.messages. Use an email's id from here with outlook.reply to answer that one.",
    params: { id: { type: "string", description: "An email id from outlook.messages." } },
    required: ["id"],
    async run(args, ctx) {
      const id = pathId(args.id, OUTLOOK_ID, "id must be an email id from outlook.messages.");
      const messages = listIn<OutlookMessage>(await call(ctx, "outlook", `/api/outlook/messages/${id}/thread`), "messages", "outlook");
      return listed(messages, (message) => `${message.id} | from ${message.from}, ${when(message.receivedAt)}, "${snip(message.subject, 200)}":\n  ${oneLine(message.content)}`, "emails in that conversation");
    },
  },
  {
    name: "teams.messages",
    source: "teams",
    write: false,
    description: "Teams chat messages from the last seven days that may need you: direct messages and mentions of you, newest first. Each starts with its id (like 19:abc@thread.v2:1712345678901), for teams.send.",
    params: {},
    required: [],
    async run(args, ctx) {
      return listed(listIn<ChatMessage>(await call(ctx, "teams", "/api/teams/messages"), "messages", "teams"), chatLine, "Teams messages");
    },
  },
  {
    name: "notion.pages",
    source: "notion",
    write: false,
    description: "The Notion pages shared with this app: id, title and last edit. Use an id with notion.page to read one.",
    params: {},
    required: [],
    async run(args, ctx) {
      const pages = listIn<NotionPage>(await call(ctx, "notion", "/api/notion/pages"), "pages", "notion");
      return listed(pages, (page) => `${page.id} | ${snip(page.title, 200)} | edited ${when(page.updatedAt)}`, "Notion pages");
    },
  },
  {
    name: "notion.page",
    source: "notion",
    write: false,
    description: "The text of one Notion page. id is a page id from notion.pages.",
    params: { id: { type: "string", description: "A page id from notion.pages." } },
    required: ["id"],
    async run(args, ctx) {
      const id = pathId(args.id, NOTION_ID, "id must be a Notion page id from notion.pages.");
      const page = (await call(ctx, "notion", `/api/notion/pages/${id}/content`)) as NotionPage;
      return `${snip(page.title, 200)} (edited ${when(page.updatedAt)})\n${page.content || "The page is empty."}`;
    },
  },
  {
    name: "jira.update_issue",
    source: "jira",
    write: true,
    description: "Change a Jira issue: move it with a transitionId from jira.transitions, replace its description, or set its story points (1, 2, 3, 5, 8, 13 or 21). Give the key and at least one change.",
    params: {
      key: { type: "string", description: "The issue key, like APP-12, from jira.my_issues." },
      transitionId: { type: "string", description: "A transitionId from jira.transitions for this issue." },
      description: { type: "string", description: "The new description, replacing the old one entirely." },
      storyPointEstimate: { type: "number", description: "Story points.", enum: STORY_POINTS.map(String) },
    },
    required: ["key"],
    check: textWithin("description"),
    async run(args, ctx) {
      const key = pathId(args.key, ISSUE_KEY, "key must be a Jira issue key like APP-12.");
      if (args.transitionId !== undefined && !/^\d{1,10}$/.test(String(args.transitionId))) throw new Error("transitionId must be a transition id from jira.transitions.");
      // Only the changes given, as the issue editor sends them: an absent field is left as it is.
      const fields: Record<string, Json> = {};
      for (const field of ["description", "storyPointEstimate"]) if (args[field] !== undefined) fields[field] = args[field];
      if (!Object.keys(fields).length && args.transitionId === undefined) throw new Error("Give at least one change: transitionId, description or storyPointEstimate.");
      const done = [
        ...(fields.description !== undefined ? ["replaced the description"] : []),
        ...(fields.storyPointEstimate !== undefined ? [`set story points to ${fields.storyPointEstimate}`] : []),
      ];
      // Jira changes the fields and then the status in two calls, and the status can fail after the fields
      // changed. Sent one at a time, in that order, so the outcome can say which part was made. A call
      // that may have been made stops there: the status is not sent after fields that may not have changed.
      const update = async (body: Record<string, Json>, before: string, unsure: string) => {
        try {
          await send(ctx, "jira", `/api/jira/issues/${key}`, body, unsure);
        } catch (cause) {
          if (cause instanceof SourceError && cause.unknown) throw cause;
          throw new Error(`${before}: ${(cause as Error).message}`);
        }
      };
      if (done.length) await update(fields, `Nothing changed on ${args.key}`, `Whether ${args.key} was changed is unknown`);
      if (args.transitionId !== undefined) {
        const made = done.length ? `Updated ${args.key}: ${done.join(", ")}.` : null;
        await update({ transitionId: args.transitionId }, made ? `${made} But transition ${args.transitionId} was not made` : `Nothing changed on ${args.key}`, made ? `${made} Whether transition ${args.transitionId} was made is unknown` : `Whether transition ${args.transitionId} was made on ${args.key} is unknown`);
        done.push(`made transition ${args.transitionId}`);
      }
      return `Updated ${args.key}: ${done.join(", ")}.`;
    },
  },
  {
    name: "jira.create_issue",
    source: "jira",
    write: true,
    description: "Create a Jira issue in a project. projectKey comes from jira.projects; issueType is Task unless you say otherwise.",
    params: {
      projectKey: { type: "string", description: "A project key from jira.projects, like APP." },
      summary: { type: "string", description: "A one-line title, up to 255 characters." },
      description: { type: "string", description: "The issue's description." },
      issueType: { type: "string", description: "The issue type, like Task, Bug or Story. Task if left out." },
    },
    required: ["projectKey", "summary", "description"],
    check: (args) => ticketProblem({ ...args, issueType: args.issueType ?? "Task" }),
    async run(args, ctx) {
      // The same ticket the Assistant's Notion-to-Jira action sends.
      const created = await send(ctx, "jira", "/api/jira/issues/create", { projectKey: args.projectKey, summary: args.summary, description: args.description, issueType: args.issueType ?? "Task" }, `Whether the issue was created in ${args.projectKey} is unknown`);
      return `Created ${created.key}: ${created.url}`;
    },
  },
  {
    name: "github.comment",
    source: "github",
    write: true,
    description: "Comment on a GitHub issue or pull request. repository and number come from github.my_issues.",
    params: {
      repository: { type: "string", description: "The repository as owner/name, from github.my_issues." },
      number: { type: "number", description: "The issue or pull request number, from github.my_issues." },
      body: { type: "string", description: "The comment, in Markdown." },
    },
    required: ["repository", "number", "body"],
    check: textWithin("body"),
    async run(args, ctx) {
      const [owner, repo, ...rest] = String(args.repository).split("/");
      if (rest.length || !OWNER.test(owner) || !REPO.test(repo ?? "")) throw new Error("repository must be owner/name, from github.my_issues.");
      if (!Number.isInteger(args.number) || (args.number as number) < 1) throw new Error("number must be an issue or pull request number from github.my_issues.");
      await send(ctx, "github", `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${args.number}/comments`, { body: args.body }, `Whether the comment was posted on ${args.repository}#${args.number} is unknown`);
      return `Commented on ${args.repository}#${args.number}.`;
    },
  },
  {
    name: "slack.send",
    source: "slack",
    write: true,
    description: "Post a message in the Slack conversation a message is in (in the channel or direct message, not as a thread reply). id is a message id from slack.messages.",
    params: {
      id: { type: "string", description: "A message id from slack.messages; the message goes to its conversation." },
      text: { type: "string", description: "The message to post." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = pathId(args.id, SLACK_ID, "id must be a Slack message id from slack.messages, like C0123ABC:1712345678.000100.");
      await send(ctx, "slack", `/api/slack/messages/${id}/message`, { text: args.text }, "Whether the Slack message was sent is unknown");
      return "Sent the Slack message.";
    },
  },
  {
    name: "outlook.reply",
    source: "outlook",
    write: true,
    description: "Reply to the sender of an email, and mark it read. id is an email id from outlook.messages or outlook.thread.",
    params: {
      id: { type: "string", description: "An email id from outlook.messages or outlook.thread." },
      comment: { type: "string", description: "The reply's text." },
    },
    required: ["id", "comment"],
    check: textWithin("comment"),
    async run(args, ctx) {
      const id = pathId(args.id, OUTLOOK_ID, "id must be an email id from outlook.messages or outlook.thread.");
      const result = await send(ctx, "outlook", `/api/outlook/messages/${id}/reply`, { comment: args.comment }, "Whether the reply was sent is unknown");
      return result.markedRead === false ? "Sent the reply, but the email could not be marked read." : "Sent the reply.";
    },
  },
  {
    name: "teams.send",
    source: "teams",
    write: true,
    description: "Post a message in the Teams chat a message is in. id is a message id from teams.messages.",
    params: {
      id: { type: "string", description: "A message id from teams.messages; the message goes to its chat." },
      text: { type: "string", description: "The message to post." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = pathId(args.id, TEAMS_ID, "id must be a Teams message id from teams.messages, like 19:abc@thread.v2:1712345678901.");
      await send(ctx, "teams", `/api/teams/messages/${id}/message`, { text: args.text }, "Whether the Teams message was sent is unknown");
      return "Sent the Teams message.";
    },
  },
];

// What a step is told about the tools it may use, without what runs or checks them.
export function specsFor(names: string[]): ToolSpec[] {
  return TOOLS.filter((tool) => names.includes(tool.name)).map(({ run: _run, check: _check, ...spec }) => spec);
}

// The arguments as declared: no others, the required ones there, each of its type. Checked here as
// well as by the board's parser, since what reaches a source must not depend on a board being right.
function argsError(tool: Tool, args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "args must be an object.";
  for (const [name, value] of Object.entries(args)) {
    const param = Object.hasOwn(tool.params, name) ? tool.params[name] : undefined;
    if (!param) return `${tool.name} takes no argument ${name}.`;
    if (typeof value !== param.type || (param.type === "number" && !Number.isFinite(value))) return `${name} must be a ${param.type}.`;
    if (param.enum && !param.enum.includes(String(value))) return `${name} must be one of: ${param.enum.join(", ")}.`;
  }
  const missing = tool.required.find((name) => !Object.hasOwn(args, name));
  return missing ? `${tool.name} needs ${missing}.` : null;
}

// What the model is shown, cut to the size it would be cut to anyway, saying so.
function fit(text: string): string {
  if (text.length <= MAX_OBSERVATION) return text;
  const note = `\n…cut here: the rest of ${text.length} characters is not shown.`;
  return text.slice(0, MAX_OBSERVATION - note.length) + note;
}

// Runs a tool as the browser behind ctx. A failure is an answer too, in the source's own words, so
// the model can see why and try something else. It never throws. ok is null only for a write that was
// sent without a clear answer back, so may or may not have been made; for a read that is just a failure.
export async function runTool(name: string, args: Record<string, Json>, ctx: ToolContext): Promise<{ ok: boolean | null; text: string }> {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return { ok: false, text: `There is no tool called ${name}.` };
  const invalid = argsError(tool, args) ?? tool.check?.(args) ?? null;
  if (invalid) return { ok: false, text: invalid };
  try {
    return { ok: true, text: fit(await tool.run(args, ctx)) };
  } catch (cause) {
    return { ok: tool.write && cause instanceof SourceError && cause.unknown ? null : false, text: fit(cause instanceof Error ? cause.message : String(cause)) };
  }
}
