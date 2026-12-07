import { call, entries, listIn, paged, pathId, send, snip, SourceError, textWithin, when } from "./shared.ts";
import type { Json, Tool } from "./shared.ts";

// What a drafted change may be, the same whether the Assistant's prepare route drafted it or the agent
// proposed it: Jira's story point scale.
export const STORY_POINTS = [1, 2, 3, 5, 8, 13, 21];
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{1,19}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;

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

export const JIRA_TOOLS: Tool[] = [
  paged("items", {
    name: "jira.my_issues",
    source: "jira",
    write: false,
    description: "Your open Jira issues (assigned to you, not done), most recently updated first: key, status, type, story points, priority, summary, assignee, reporter, sprint, labels, parent, due date, last update, link and the start of the description. Use a key (like APP-12) with jira.transitions or jira.update_issue. For anything else in Jira, use jira.search.",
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
    params: { key: { type: "string", description: "The issue key, like APP-12, from jira.my_issues." } },
    required: ["key"],
    async run(args, ctx) {
      const key = pathId(args.key, ISSUE_KEY, "key must be a Jira issue key like APP-12.");
      const transitions = listIn<{ id: string; name: string; status: string }>(await call(ctx, "jira", `/api/jira/issues/${key}/transitions`), "transitions", "jira");
      return entries(transitions, (transition) => `transitionId ${transition.id}: "${snip(transition.name, 80)}" moves it to ${snip(transition.status, 80)}`, `status changes for ${args.key}`, args.skip);
    },
  }),
  paged("items", {
    name: "jira.search",
    source: "jira",
    write: false,
    description: [
      "Search Jira with JQL, Jira's query language, for any issues you can see, not only yours. Returns the first 100 matches, each with key, status, type, story points, priority, summary, assignee (with account id), reporter, sprint, labels, parent, due date, last update and link.",
      "Examples: what someone is working on: assignee = \"<accountId>\" AND statusCategory != Done; your own: assignee = currentUser(); a project's open work: project = APP AND statusCategory != Done ORDER BY priority DESC; the current sprint: sprint in openSprints() AND project = APP; by text: text ~ \"login\"; done this week: statusCategory = Done AND resolved >= -7d ORDER BY resolved DESC.",
      "If Jira cannot run the query, its own error is returned: fix the query and search again. It cannot see boards or sprint details beyond sprint names.",
    ].join(" "),
    params: { jql: { type: "string", description: "A JQL query, like project = APP AND statusCategory != Done ORDER BY updated DESC." } },
    required: ["jql"],
    check: (args) => (!String(args.jql).trim() || String(args.jql).length > 5000 ? "jql must be a JQL query of 1 to 5,000 characters." : null),
    async run(args, ctx) {
      const result = await call(ctx, "jira", `/api/jira/search?${new URLSearchParams({ jql: String(args.jql) })}`);
      const issues = listIn<JiraIssue>(result, "issues", "jira");
      const noun = result.more ? "Jira issues (only the first 100 matches: there are more, so narrow the query to see the rest)" : "Jira issues found";
      return entries(issues, issueLine, noun, args.skip);
    },
  }),
  {
    name: "jira.update_issue",
    source: "jira",
    write: true,
    description: "Change a Jira issue: move it with a transitionId from jira.transitions, replace its description, or set its story points (1, 2, 3, 5, 8, 13 or 21). To remove the estimate, send storyPointEstimate as null. Give the key and at least one change.",
    params: {
      key: { type: "string", description: "The issue key, like APP-12, from jira.my_issues." },
      transitionId: { type: "string", description: "A transitionId from jira.transitions for this issue." },
      description: { type: "string", description: "The new description, replacing the old one entirely." },
      storyPointEstimate: { type: "number", description: "Story points, or null to remove the estimate.", enum: STORY_POINTS.map(String), nullable: true },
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
        ...(fields.storyPointEstimate === null ? ["removed the story points"] : fields.storyPointEstimate !== undefined ? [`set story points to ${fields.storyPointEstimate}`] : []),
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
];
