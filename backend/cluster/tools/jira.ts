import { apiTool, call, count, entries, given, linkIn, listed, listIn, moreThan, NARROW, paged, part, pathId, queryIn, queryWithin, send, snip, SourceError, outcome, textWithin, when, youAre } from "./shared.ts";
import type { Json, Tool } from "./shared.ts";

// What a drafted change may be, the same whether the Assistant's prepare route drafted it or the agent
// proposed it: Jira's story point scale.
export const STORY_POINTS = [1, 2, 3, 5, 8, 13, 21];
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{1,19}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;
// Jira Cloud serves every site under atlassian.net.
const JIRA_HOSTS = [".atlassian.net"];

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

type Person = { accountId: string; displayName: string };
// An issue as the Jira backend lists one; assignee, priority, due date and parent may be absent.
type JiraIssue = {
  key: string; summary: string; status: string; issueType: string; updated: string | null; url: string;
  sprints: string[]; labels: string[]; storyPointEstimate: number | null; reporter: string;
  assignee?: Person | null; priority?: string | null; dueDate?: string | null; parent?: string | null;
};
type LinkedIssue = { key: string; summary: string; status: string };
type JiraIssueDetail = JiraIssue & {
  created: string | null; description: string; commentCount: number;
  comments: Array<{ author: string; created: string | null; text: string }>;
  links: Array<LinkedIssue & { relation: string }>; subtasks: LinkedIssue[]; attachments: Array<{ filename: string; size: number | null }>;
};

const KEY_OR_URL = "An issue key like APP-12, or the issue's link.";
// The most text Jira Cloud keeps in a description or a comment; anything longer it refuses.
const JIRA_TEXT = 32_767;

// The fields jira.update_issue sets in one call, in the order its outcome names them.
const FIELDS = ["summary", "assignee", "priority", "labels", "dueDate", "description", "storyPointEstimate"];

// What setting a field did, for the outcome: "set the priority to High".
function changed(field: string, value: Json): string {
  const list = Array.isArray(value) ? value.join(", ") : "";
  switch (field) {
    case "summary": return `renamed it to "${value}"`;
    case "assignee": return value === null ? "unassigned it" : `assigned it to accountId ${value}`;
    case "priority": return `set the priority to ${value}`;
    case "labels": return list ? `set the labels to ${list}` : "removed all labels";
    case "dueDate": return value === null ? "removed the due date" : `set the due date to ${value}`;
    case "description": return "replaced the description";
    default: return value === null ? "removed the story points" : `set story points to ${value}`;
  }
}

// Why the new fields of an issue are not ones Jira takes, or null. The backend checks them again.
function fieldsProblem(args: Record<string, Json>): string | null {
  const { summary, assignee, priority, labels, dueDate } = args;
  if (summary !== undefined && (!String(summary).trim() || String(summary).length > 255)) return "summary must be 1 to 255 characters.";
  if (typeof assignee === "string" && !/^[A-Za-z0-9:_-]{1,128}$/.test(assignee)) return "assignee must be an accountId from jira.people.";
  if (priority !== undefined && (!String(priority).trim() || String(priority).length > 60)) return "priority must be a priority's name, like High.";
  if (Array.isArray(labels) && !labels.every((label) => /^\S{1,255}$/.test(String(label)))) return "each label must be one word with no spaces, up to 255 characters.";
  if (typeof dueDate === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return "dueDate must be a date written YYYY-MM-DD.";
  return null;
}

// The key in an issue's link (…/browse/APP-12, or a board's …?selectedIssue=APP-12), or the value
// as given; either way checked as a key before it goes into a path. A key has nothing encoding
// changes, so what is returned is also the key to show. site is the query that sends a link's site
// along, so the backend refuses a link to another Jira site instead of using its key on this one.
function issueKey(value: Json): { key: string; site: string } {
  const link = linkIn(value, JIRA_HOSTS);
  const key = link ? link.searchParams.get("selectedIssue") ?? link.pathname.match(/\/browse\/([^/]+)\/?$/)?.[1] ?? "" : value;
  return { key: pathId(key, ISSUE_KEY, "key must be a Jira issue key like APP-12, or an issue's link."), site: link ? `?${new URLSearchParams({ site: link.hostname })}` : "" };
}

// Why value is neither an issue key nor an issue's link, or null, for a write's check.
function keyProblem(value: Json): string | null {
  try {
    issueKey(value);
    return null;
  } catch (cause) {
    return (cause as Error).message;
  }
}

const person = (who: Person) => `${who.displayName} (accountId ${who.accountId})`;

// One issue on one line, starting with its key and ending with its link.
function issueLine(issue: JiraIssue): string {
  const tags = [
    issue.status, issue.issueType,
    ...(issue.storyPointEstimate === null ? [] : [`${issue.storyPointEstimate} points`]),
    ...(issue.priority ? [`${issue.priority} priority`] : []),
  ];
  return [
    `${issue.key} [${tags.join(", ")}] ${snip(issue.summary, 150)}`,
    ...(issue.assignee !== undefined ? [issue.assignee ? `assigned to ${person(issue.assignee)}` : "unassigned"] : []),
    `reported by ${issue.reporter}`,
    ...(issue.sprints.length ? [`sprint ${issue.sprints.join(", ")}`] : []),
    ...(issue.labels.length ? [`labels ${issue.labels.join(", ")}`] : []),
    ...(issue.parent ? [`parent ${issue.parent}`] : []),
    ...(issue.dueDate ? [`due ${issue.dueDate}`] : []),
    `updated ${when(issue.updated)}`,
    issue.url,
  ].join(" | ");
}

const linkedLine = (issue: LinkedIssue) => `${issue.key} [${issue.status}] ${snip(issue.summary, 150)}`;

// One issue whole, as one text: its fields, description, subtasks, links, attachments, then comments.
function issueText(issue: JiraIssueDetail): string {
  const comment = (said: JiraIssueDetail["comments"][number]) => `${said.author}, ${when(said.created)}:\n  ${said.text.replace(/\n/g, "\n  ")}`;
  const comments = issue.commentCount > issue.comments.length
    ? [`The newest ${count(issue.comments.length)} of ${count(issue.commentCount)} comments, oldest first:`, ...issue.comments.map(comment)].join("\n")
    : listed(issue.comments, comment, "comments");
  return [
    issueLine(issue),
    `created ${when(issue.created)}`,
    "",
    "Description:",
    issue.description || "(none)",
    "",
    listed(issue.subtasks, linkedLine, "subtasks"),
    listed(issue.links, (link) => `${link.relation} ${linkedLine(link)}`, "linked issues"),
    listed(issue.attachments, (file) => `${file.filename}${file.size === null ? "" : ` (${count(Math.ceil(file.size / 1024))} KB)`}`, "attachments"),
    "",
    comments,
  ].join("\n");
}

export const JIRA_TOOLS: Tool[] = [
  paged("items", {
    name: "jira.my_issues",
    source: "jira",
    write: false,
    description: "Your open Jira issues (assigned to you, not done), most recently updated first, each with its fields, link and the start of its description. Use a key (like APP-12) with jira.issue, jira.transitions or jira.update_issue. For anything else in Jira, use jira.search.",
    params: {},
    required: [],
    async run(args, ctx) {
      const issues = listIn<JiraIssue & { description: string }>(await call(ctx, "jira", "/api/jira/issues"), "issues", "jira");
      return entries(issues, (issue) => `${issueLine(issue)}${issue.description ? `\n  ${snip(issue.description, 200)}` : ""}`, "open Jira issues", args.skip);
    },
  }),
  paged("items", {
    name: "jira.projects",
    source: "jira",
    write: false,
    description: "The Jira projects you can see: each project's key and name. Use a key with jira.create_issue.",
    params: {},
    required: [],
    async run(args, ctx) {
      const projects = listIn<{ key: string; name: string }>(await call(ctx, "jira", "/api/jira/projects"), "projects", "jira");
      return entries(projects, (project) => `${project.key}: ${snip(project.name, 150)}`, "Jira projects", args.skip);
    },
  }),
  paged("items", {
    name: "jira.transitions",
    source: "jira",
    write: false,
    description: "The status changes one Jira issue can make right now: each transition's id, its name and the status it leads to. Call it before proposing jira.update_issue with a transitionId.",
    params: { key: { type: "string", description: KEY_OR_URL } },
    required: ["key"],
    async run(args, ctx) {
      const { key, site } = issueKey(args.key);
      const transitions = listIn<{ id: string; name: string; status: string }>(await call(ctx, "jira", `/api/jira/issues/${key}/transitions${site}`), "transitions", "jira");
      return entries(transitions, (transition) => `transitionId ${transition.id}: "${snip(transition.name, 80)}" moves it to ${snip(transition.status, 80)}`, `status changes for ${key}`, args.skip);
    },
  }),
  paged("items", {
    name: "jira.search",
    source: "jira",
    write: false,
    description: "Search Jira with JQL for any issues you can see, not only yours: the first 100 matches. Examples: someone's work: assignee = \"<accountId from jira.people>\" AND statusCategory != Done; yours: assignee = currentUser(); a project's open work: project = APP AND statusCategory != Done ORDER BY priority DESC; this sprint: sprint in openSprints() AND project = APP; by text: text ~ \"login\"; done this week: statusCategory = Done AND resolved >= -7d. On a JQL error, fix the query and search again. Read one whole with jira.issue. It cannot see boards.",
    params: { jql: { type: "string", description: "A JQL query, like project = APP AND statusCategory != Done ORDER BY updated DESC." } },
    required: ["jql"],
    check: queryWithin("jql", "search"),
    async run(args, ctx) {
      const result = await call(ctx, "jira", `/api/jira/search?${new URLSearchParams({ jql: queryIn(args, "jql", "search") })}`);
      const issues = listIn<JiraIssue>(result, "issues", "jira");
      return entries(issues, issueLine, "Jira issues found", args.skip, result.more ? [moreThan(issues.length, null, NARROW)] : []);
    },
  }),
  paged("characters", {
    name: "jira.issue",
    source: "jira",
    write: false,
    description: "One Jira issue whole, any you can see: its fields and link, the full description, subtasks, linked issues, attachment names (not their contents) and the newest 100 comments with who wrote them and when.",
    params: { key: { type: "string", description: KEY_OR_URL } },
    required: ["key"],
    async run(args, ctx) {
      const { key, site } = issueKey(args.key);
      const { issue } = await call(ctx, "jira", `/api/jira/issues/${key}${site}`) as { issue?: JiraIssueDetail };
      if (!issue) throw new SourceError("Jira answered without the issue.", 502);
      return part(issueText(issue), args.skip);
    },
  }),
  {
    name: "jira.people",
    source: "jira",
    write: false,
    description: "Who you are in Jira, and the people whose name or email starts with name, up to 20: each with their email when Jira shows it, and the account id that jira.search (assignee = \"<accountId>\") and jira.update_issue or jira.create_issue (assignee) take. Leave name out to learn only who you are. It finds no one if your Jira account may not browse users.",
    params: { name: { type: "string", description: "The start of a person's name or email, like Sanyam." } },
    required: [],
    check: queryWithin("name", "name", false),
    async run(args, ctx) {
      const name = queryIn(args, "name", "name");
      const result = await call(ctx, "jira", `/api/jira/people${name ? `?${new URLSearchParams({ query: name })}` : ""}`) as { you?: Person; people?: Array<Person & { email?: string; active: boolean }> };
      if (!result.you || !Array.isArray(result.people)) throw new SourceError("Jira answered without the people.", 502);
      const you = youAre(result.you.displayName, "accountId", result.you.accountId);
      if (!name) return you;
      return `${you}\n${listed(result.people, (found) => `${found.accountId} | ${found.displayName}${found.email ? ` | ${found.email}` : ""}${found.active ? "" : " (inactive)"}`, `Jira people matching "${name}"`)}`;
    },
  },
  apiTool({
    source: "jira",
    api: "REST API",
    small: "fields=, maxResults=",
    examples: ["/rest/api/3/issue/APP-12/changelog?maxResults=50", "/rest/api/3/project/APP/versions"],
    // A page of a list says where the next one is as a full address on the site's API.
    base: /^https:\/\/api\.atlassian\.com\/ex\/jira\/[^/?#]+(?=\/)/,
  }),
  {
    name: "jira.update_issue",
    source: "jira",
    write: true,
    description: "Change a Jira issue: move it with a transitionId from jira.transitions, rename it, assign or unassign it, set its priority, labels, due date or story points, or replace its description. Give the key and at least one change.",
    params: {
      key: { type: "string", description: KEY_OR_URL },
      transitionId: { type: "string", description: "A transitionId from jira.transitions for this issue." },
      summary: { type: "string", description: "A new one-line title, up to 255 characters." },
      assignee: { type: "string", description: "An accountId from jira.people, or null to unassign.", nullable: true },
      priority: { type: "string", description: "A priority by name, as the site names them, like High or Low." },
      labels: { type: "strings", description: "The labels, each one word with no spaces. They replace all the issue's labels; an empty list removes them all." },
      dueDate: { type: "string", description: "The due date as YYYY-MM-DD, or null to remove it.", nullable: true },
      description: { type: "string", description: "The new description as plain text, a paragraph per line, up to 32,767 characters. It replaces the whole old one, whose mentions and formatting are lost; links stay only as URLs written out." },
      storyPointEstimate: { type: "number", description: "Story points, or null to remove the estimate.", enum: STORY_POINTS.map(String), nullable: true },
    },
    required: ["key"],
    check: (args) => {
      const key = keyProblem(args.key);
      if (key) return key;
      if (args.transitionId !== undefined && !/^\d{1,10}$/.test(String(args.transitionId))) return "transitionId must be a transition id from jira.transitions.";
      if (!Object.keys(given(args, FIELDS)).length && args.transitionId === undefined) return `Give at least one change: transitionId, ${FIELDS.join(", ")}.`;
      return textWithin("description", { max: JIRA_TEXT, blank: true })(args) ?? fieldsProblem(args);
    },
    async run(args, ctx) {
      const { key, site } = issueKey(args.key);
      // Only the changes given, as the issue editor sends them: an absent field is left as it is.
      const fields = given(args, FIELDS);
      const done = FIELDS.filter((field) => fields[field] !== undefined).map((field) => changed(field, fields[field]));
      // Jira changes the fields and then the status in two calls, and the status can fail after the fields
      // changed. Sent one at a time, in that order, so the outcome can say which part was made. A call
      // that may have been made stops there: the status is not sent after fields that may not have changed.
      const update = async (body: Record<string, Json>, before: string, unsure: string) => {
        try {
          await send(ctx, "jira", `/api/jira/issues/${key}${site}`, body, unsure);
        } catch (cause) {
          if (cause instanceof SourceError && cause.unknown) throw cause;
          throw new Error(`${before}: ${(cause as Error).message}`);
        }
      };
      if (done.length) await update(fields, `Nothing changed on ${key}`, `Whether ${key} was changed is unknown`);
      if (args.transitionId !== undefined) {
        const made = done.length ? outcome(`Updated ${key} (${done.join(", ")})`) : null;
        await update({ transitionId: args.transitionId }, made ? `${made} But transition ${args.transitionId} was not made` : `Nothing changed on ${key}`, made ? `${made} Whether transition ${args.transitionId} was made is unknown` : `Whether transition ${args.transitionId} was made on ${key} is unknown`);
        done.push(`made transition ${args.transitionId}`);
      }
      return outcome(`Updated ${key} (${done.join(", ")})`);
    },
  },
  {
    name: "jira.create_issue",
    source: "jira",
    write: true,
    description: "Create a Jira issue in a project. projectKey comes from jira.projects; issueType is Task unless you say otherwise. It can also be assigned, given a priority and due date, labelled, estimated and put under a parent issue (an epic, or a story for a subtask).",
    params: {
      projectKey: { type: "string", description: "A project key from jira.projects, like APP." },
      summary: { type: "string", description: "A one-line title, up to 255 characters." },
      description: { type: "string", description: "The description as plain text, a paragraph per line, without formatting; write links out as URLs." },
      issueType: { type: "string", description: "The issue type, like Task, Bug or Story. Task if left out." },
      assignee: { type: "string", description: "An accountId from jira.people. Unassigned if left out." },
      priority: { type: "string", description: "A priority by name, as the site names them, like High or Low." },
      dueDate: { type: "string", description: "The due date as YYYY-MM-DD." },
      labels: { type: "strings", description: "Labels, each one word with no spaces." },
      storyPointEstimate: { type: "number", description: "Story points.", enum: STORY_POINTS.map(String) },
      parentKey: { type: "string", description: "The parent issue's key, like APP-3." },
    },
    required: ["projectKey", "summary", "description"],
    check: (args) => {
      if (args.parentKey !== undefined && !ISSUE_KEY.test(String(args.parentKey))) return "parentKey must be an issue key like APP-3.";
      return ticketProblem({ ...args, issueType: args.issueType ?? "Task" }) ?? fieldsProblem(args);
    },
    async run(args, ctx) {
      // The same ticket the Assistant's Notion-to-Jira action sends, with the optional fields only when given.
      const optional = given(args, ["assignee", "priority", "dueDate", "labels", "storyPointEstimate", "parentKey"]);
      const created = await send(ctx, "jira", "/api/jira/issues/create", { projectKey: args.projectKey, summary: args.summary, description: args.description, issueType: args.issueType ?? "Task", ...optional }, `Whether the issue was created in ${args.projectKey} is unknown`);
      return outcome(`Created ${created.key}`, created.url);
    },
  },
  {
    name: "jira.comment",
    source: "jira",
    write: true,
    description: "Comment on a Jira issue, as plain text; each line becomes a paragraph.",
    params: {
      key: { type: "string", description: KEY_OR_URL },
      body: { type: "string", description: "The comment, as plain text, up to 32,767 characters." },
    },
    required: ["key", "body"],
    check: (args) => keyProblem(args.key) ?? textWithin("body", { max: JIRA_TEXT })(args),
    async run(args, ctx) {
      const { key, site } = issueKey(args.key);
      const posted = await send(ctx, "jira", `/api/jira/issues/${key}/comments${site}`, { body: args.body }, `Whether the comment was posted on ${key} is unknown`);
      return outcome(`Commented on ${key}`, posted.url);
    },
  },
];
