import type { JiraConnection } from "./jira-auth.ts";
import { apiAnswer, apiPath, mustReconnect } from "../source-server.mts";
import type { ApiRule } from "../source-server.mts";

type JiraApiOptions = {
  jiraConnection: JiraConnection;
  fetchImpl: typeof fetch;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
};

// A request that was not sent to Jira because what was asked is not valid.
export class InputError extends Error {}

// The sign-in could not be refreshed, for a reason other than needing to reconnect, so nothing was
// sent to Jira.
export class SignInError extends Error {}

// Jira's refusal or failure in its own words, with the status the route answers with.
export type Failure = { status: number; error: string };

// What an agent's last-resort read may ask Jira for: Jira's REST API and its agile API, where every GET
// is a read. updateHistory is refused: on an issue it adds the project to the person's recently viewed.
const readable: ApiRule = (path, query) => {
  if (!path.startsWith("/rest/api/3/") && !path.startsWith("/rest/agile/1.0/")) return "Only paths under /rest/api/3/ or /rest/agile/1.0/ can be read.";
  if ([...query.keys()].some((name) => name.toLowerCase() === "updatehistory")) return "updateHistory changes what Jira shows as recently viewed, so it is not used here: leave it out.";
  return null;
};

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]{1,19}-\d{1,9}$/;
// The most text Jira Cloud keeps in a description or a comment.
const TEXT_MAX = 32_767;

// The path of one issue, or of something under it. The key is checked first, so nothing a caller
// passes can point the request at a different path.
function issuePath(issueKey: string, rest = ""): string {
  if (!ISSUE_KEY.test(issueKey)) throw new InputError("Enter a Jira issue key like APP-12.");
  return `/rest/api/3/issue/${encodeURIComponent(issueKey)}${rest}`;
}

// Each field a change may set, as Jira's edit and create calls take it, or an InputError saying
// what a valid value is.
function summaryField(value: unknown): string {
  const summary = typeof value === "string" ? value.trim() : "";
  if (!summary || summary.length > 255) throw new InputError("A summary must be 1 to 255 characters.");
  return summary;
}

function assigneeField(value: unknown): { accountId: string } {
  if (typeof value !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(value)) throw new InputError("An assignee must be a Jira account id.");
  return { accountId: value };
}

function priorityField(value: unknown): { name: string } {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 60) throw new InputError("A priority must be the name of one, like High.");
  return { name };
}

// Jira labels cannot contain spaces. The list replaces the issue's labels.
function labelsField(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100 || !value.every((label) => typeof label === "string" && /^\S{1,255}$/.test(label))) {
    throw new InputError("Labels must be a list of up to 100 words without spaces.");
  }
  return value;
}

function dueDateField(value: unknown): string {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  // A date that does not exist, like 2026-02-30, reads as invalid or as another day.
  if (!date || Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value as string)) throw new InputError("A due date must be a date written YYYY-MM-DD.");
  return value as string;
}

type JiraIssue = { key: string; fields?: Record<string, unknown> };
type JiraSearchResult = { issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean };
type JiraTransition = { id: string; name: string; to?: { name?: string } };
type JiraProject = { id: string; key: string; name: string };
type Person = { accountId: string; displayName: string };
type CustomFieldIds = { sprintId: string | null; storyPointsId: string | null };
export type IssueSummary = {
  key: string;
  summary: string;
  status: string;
  issueType: string;
  updated: string | null;
  created: string | null;
  url: string;
  sprints: string[];
  labels: string[];
  storyPointEstimate: number | null;
  reporter: string;
  assignee: Person | null;
  priority: string | null;
  dueDate: string | null;
  parent: string | null;
};

type LinkedIssue = { key: string; summary: string; status: string };
export type IssueDetail = IssueSummary & {
  description: string;
  comments: Array<{ id: string; author: string; created: string | null; text: string }>;
  commentCount: number;
  links: Array<LinkedIssue & { relation: string }>;
  subtasks: LinkedIssue[];
  attachments: Array<{ filename: string; size: number | null }>;
};

// The fields of an issue in a list. Sprint and story points are custom fields, added per site.
const LIST_FIELDS = ["summary", "status", "issuetype", "updated", "created", "labels", "reporter", "assignee", "priority", "duedate", "parent"];

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const nameOf = (value: unknown): string | null => text((value as { name?: unknown } | null | undefined)?.name);

function person(value: unknown): Person | null {
  const user = value as { accountId?: unknown; displayName?: unknown } | null | undefined;
  return typeof user?.accountId === "string" ? { accountId: user.accountId, displayName: text(user.displayName) ?? "Unknown" } : null;
}

type AdfNode = { type?: string; text?: string; attrs?: Record<string, unknown>; marks?: Array<{ type?: string; attrs?: { href?: unknown } }>; content?: unknown[] };

// A description or comment, which Jira gives as a document of nodes, as plain text: a line for each
// paragraph, heading, list item and table row, and what is not words written as words. A mention is
// its @name, a link card its address, a linked word is followed by its link, a date is YYYY-MM-DD.
function toPlainText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const node = value as AdfNode;
  const attr = (name: string) => (typeof node.attrs?.[name] === "string" ? node.attrs[name] as string : "");
  const nodes = (node.content ?? []) as AdfNode[];
  const children = nodes.map(toPlainText);
  const inner = children.join("");
  const line = (words: string) => (words ? `${words}\n` : "");
  // Each item of a list on a line of its own after its mark, with its own lists indented under it.
  const items = (mark: (item: AdfNode, index: number) => string) => children.map((item, index) => `${mark(nodes[index], index)}${item.trimEnd().replace(/\n/g, "\n  ")}\n`).join("");
  switch (node.type) {
    case "text": {
      const href = node.marks?.find((mark) => mark.type === "link")?.attrs?.href;
      return typeof href === "string" && href !== node.text ? `${node.text ?? ""} (${href})` : node.text ?? "";
    }
    case "hardBreak": return "\n";
    case "mention": {
      const name = attr("text") || attr("id");
      return name.startsWith("@") ? name : `@${name}`;
    }
    case "emoji": return attr("text") || attr("shortName");
    case "status": return `[${attr("text")}]`;
    case "date": {
      const day = new Date(Number(attr("timestamp")));
      return Number.isNaN(day.getTime()) ? "" : day.toISOString().slice(0, 10);
    }
    case "inlineCard": return attr("url");
    case "blockCard": case "embedCard": return line(attr("url"));
    case "media": case "mediaInline": return attr("alt") ? `[attachment ${attr("alt")}]` : "[attachment]";
    case "bulletList": case "decisionList": return items(() => "- ");
    case "orderedList": {
      const start = typeof node.attrs?.order === "number" ? node.attrs.order : 1;
      return items((_, index) => `${start + index}. `);
    }
    case "taskList": return items((item) => (item.attrs?.state === "DONE" ? "[x] " : "[ ] "));
    case "blockquote": {
      const quoted = inner.trimEnd();
      return quoted ? `${quoted.replace(/^/gm, "> ")}\n` : "";
    }
    case "rule": return "---\n";
    case "tableRow": return line(children.join(" | "));
    case "tableCell": case "tableHeader": return inner.trim().replace(/\s*\n\s*/g, " ");
    case "expand": case "nestedExpand": return `${line(attr("title"))}${inner}`;
    case "mediaGroup": return line(children.join(" "));
    case "paragraph": case "heading": case "codeBlock": case "mediaSingle": return line(inner);
    default: return inner;
  }
}

export function createJiraApi({ jiraConnection, fetchImpl, getAccessToken }: JiraApiOptions) {
  let customFieldCache: { expiresAt: number; sprintId: string | null; storyPointsId: string | null } = {
    expiresAt: 0,
    sprintId: null,
    storyPointsId: null,
  };

  async function jiraRequest(path: string, options: RequestInit = {}): Promise<Response> {
    const makeRequest = async (forceRefresh = false) => {
      const accessToken = await getAccessToken(forceRefresh).catch((error: unknown) => {
        throw error instanceof Error && mustReconnect(error.message, "Jira") ? error : new SignInError("Jira could not refresh the sign-in. Try again.");
      });
      return fetchImpl(`https://api.atlassian.com/ex/jira/${encodeURIComponent(jiraConnection.cloudId ?? "")}${path}`, {
        ...options,
        headers: {
          Accept: "application/json",
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...options.headers,
          Authorization: `Bearer ${accessToken}`,
        },
      });
    };
    const response = await makeRequest();
    return response.status === 401 ? makeRequest(true) : response;
  }

  function issueUrl(key: string): string {
    const site = jiraConnection.sites.find(({ id }) => id === jiraConnection.cloudId);
    return `${(site?.url ?? "https://jira.atlassian.com").replace(/\/$/, "")}/browse/${encodeURIComponent(key)}`;
  }

  async function errorMessage(response: Response): Promise<string> {
    try {
      const result = await response.json();
      return result.errorMessages?.join(" ") || Object.values(result.errors ?? {}).join(" ") || `Jira request failed (${response.status}).`;
    } catch {
      return `Jira request failed (${response.status}).`;
    }
  }

  // 401 means the person must reconnect (the token was already refreshed once). Any other 4xx is Jira
  // refusing, so nothing was done, and is passed on as it is. Anything else is Jira failing: 502.
  async function failure(response: Response): Promise<Failure> {
    if (response.status === 401) return { status: 401, error: "Jira authorization expired. Reconnect Jira." };
    return { status: response.status >= 400 && response.status < 500 ? response.status : 502, error: await errorMessage(response) };
  }

  async function getCustomFieldIds() {
    if (customFieldCache.expiresAt > Date.now()) return customFieldCache;
    const response = await jiraRequest("/rest/api/3/field");
    if (!response.ok) return { sprintId: null, storyPointsId: null };
    const fields = await response.json() as Array<{ id: string; name: string }>;
    const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
    const sprint = fields.find(({ name }) => normalize(name) === "sprint");
    const storyPoints = fields.find(({ name }) => ["storypoints", "storypoint", "storypointestimate"].includes(normalize(name)));
    customFieldCache = {
      expiresAt: Date.now() + 5 * 60 * 1000,
      sprintId: sprint?.id ?? null,
      storyPointsId: storyPoints?.id ?? null,
    };
    return customFieldCache;
  }

  function sprintNames(value: unknown): string[] {
    const values = Array.isArray(value) ? value : value ? [value] : [];
    return values.map((sprint) => {
      if (sprint && typeof sprint === "object") return (sprint as { name?: string }).name ?? "";
      const match = String(sprint).match(/(?:^|[,\s])name=([^,\]]+)/);
      return match?.[1]?.trim() ?? String(sprint);
    }).filter(Boolean);
  }

  // The fields to ask Jira for to list issues, with this site's sprint and story point fields.
  async function listFields(): Promise<{ fields: string[]; customFields: CustomFieldIds }> {
    const customFields = await getCustomFieldIds();
    const custom = [customFields.sprintId, customFields.storyPointsId].filter((id): id is string => Boolean(id));
    return { fields: [...LIST_FIELDS, ...custom], customFields };
  }

  function toSummary({ key, fields = {} }: JiraIssue, customFields: CustomFieldIds): IssueSummary {
    const parent = fields.parent as { key?: unknown } | undefined;
    const points = customFields.storyPointsId ? fields[customFields.storyPointsId] : null;
    return {
      key,
      summary: text(fields.summary) ?? "Untitled issue",
      status: nameOf(fields.status) ?? "Unknown",
      issueType: nameOf(fields.issuetype) ?? "Issue",
      updated: text(fields.updated),
      created: text(fields.created),
      url: issueUrl(key),
      sprints: sprintNames(customFields.sprintId ? fields[customFields.sprintId] : null),
      labels: Array.isArray(fields.labels) ? fields.labels.filter((label): label is string => typeof label === "string") : [],
      storyPointEstimate: typeof points === "number" ? points : null,
      reporter: text((fields.reporter as { displayName?: unknown } | undefined)?.displayName) ?? "Unknown",
      assignee: person(fields.assignee),
      priority: nameOf(fields.priority),
      dueDate: text(fields.duedate),
      parent: text(parent?.key),
    };
  }

  // Up to limit issues matching jql, a page of at most 100 at a time, and whether Jira has more.
  async function searchIssues(jql: string, fields: string[], limit: number): Promise<Failure | { issues: JiraIssue[]; more: boolean }> {
    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    for (let page = 0; page < 10 && issues.length < limit; page += 1) {
      const response = await jiraRequest("/rest/api/3/search/jql", {
        method: "POST",
        body: JSON.stringify({ jql, fields, maxResults: Math.min(100, limit - issues.length), ...(nextPageToken ? { nextPageToken } : {}) }),
      });
      if (!response.ok) return failure(response);
      const result = await response.json() as JiraSearchResult;
      issues.push(...(result.issues ?? []));
      nextPageToken = result.isLast ? undefined : result.nextPageToken;
      if (!nextPageToken) break;
    }
    return { issues: issues.slice(0, limit), more: Boolean(nextPageToken) };
  }

  // The first 100 issues a JQL query finds, and whether there are more. Jira's own error for a
  // query it cannot run comes back word for word, so the query can be fixed.
  async function search(jql: string): Promise<Failure | { issues: IssueSummary[]; more: boolean }> {
    if (!jql.trim() || jql.length > 5000) throw new InputError("Give a JQL query of up to 5,000 characters.");
    const { fields, customFields } = await listFields();
    const result = await searchIssues(jql, fields, 100);
    return "error" in result ? result : { issues: result.issues.map((issue) => toSummary(issue, customFields)), more: result.more };
  }

  // One issue whole: its list fields, the description as text, the newest 100 comments (oldest
  // first) with how many there are, linked issues, subtasks and attachment names.
  async function getIssue(issueKey: string): Promise<Failure | { issue: IssueDetail }> {
    const path = issuePath(issueKey);
    const { fields, customFields } = await listFields();
    const issueFields = [...fields, "description", "issuelinks", "subtasks", "attachment"].join(",");
    const [issueResponse, commentResponse] = await Promise.all([
      jiraRequest(`${path}?${new URLSearchParams({ fields: issueFields })}`),
      jiraRequest(`${path}/comment?${new URLSearchParams({ maxResults: "100", orderBy: "-created" })}`),
    ]);
    if (!issueResponse.ok) return failure(issueResponse);
    if (!commentResponse.ok) return failure(commentResponse);
    const issue = await issueResponse.json() as JiraIssue;
    const page = await commentResponse.json() as { comments?: Array<{ id?: unknown; author?: unknown; created?: unknown; body?: unknown }>; total?: number };
    const comments = (page.comments ?? []).map((comment) => ({
      id: String(comment.id ?? ""),
      author: text((comment.author as { displayName?: unknown } | undefined)?.displayName) ?? "Unknown",
      created: text(comment.created),
      text: toPlainText(comment.body).trim(),
    })).reverse();
    const linked = (value: unknown) => {
      const other = value as { key?: unknown; fields?: { summary?: unknown; status?: unknown } } | undefined;
      return { key: text(other?.key) ?? "", summary: text(other?.fields?.summary) ?? "", status: nameOf(other?.fields?.status) ?? "Unknown" };
    };
    const issueLinks = Array.isArray(issue.fields?.issuelinks) ? issue.fields.issuelinks as Array<{ type?: { inward?: unknown; outward?: unknown }; inwardIssue?: unknown; outwardIssue?: unknown }> : [];
    const subtasks = Array.isArray(issue.fields?.subtasks) ? issue.fields.subtasks : [];
    const attachments = Array.isArray(issue.fields?.attachment) ? issue.fields.attachment as Array<{ filename?: unknown; size?: unknown }> : [];
    return { issue: {
      ...toSummary(issue, customFields),
      description: toPlainText(issue.fields?.description).trim(),
      comments,
      commentCount: typeof page.total === "number" ? page.total : comments.length,
      links: issueLinks.map((link) => link.outwardIssue
        ? { relation: text(link.type?.outward) ?? "relates to", ...linked(link.outwardIssue) }
        : { relation: text(link.type?.inward) ?? "relates to", ...linked(link.inwardIssue) }),
      subtasks: subtasks.map(linked),
      attachments: attachments.map((attachment) => ({ filename: text(attachment.filename) ?? "unnamed", size: typeof attachment.size === "number" ? attachment.size : null })),
    } };
  }

  // Who the connected person is in Jira and, given a name, up to 20 people whose name or email
  // starts with it, with their email when Jira shows it, so two people of one name can be told apart.
  // App accounts are left out: they are not people to assign work to.
  async function findPeople(query: string): Promise<Failure | { you: Person; people: Array<Person & { email?: string; active: boolean }> }> {
    if (query.length > 100) throw new InputError("A name to look up must be at most 100 characters.");
    const name = query.trim();
    const [myselfResponse, searchResponse] = await Promise.all([
      jiraRequest("/rest/api/3/myself"),
      name ? jiraRequest(`/rest/api/3/user/search?${new URLSearchParams({ query: name, maxResults: "20" })}`) : null,
    ]);
    if (!myselfResponse.ok) return failure(myselfResponse);
    if (searchResponse && !searchResponse.ok) return failure(searchResponse);
    const you = person(await myselfResponse.json());
    if (!you) return { status: 502, error: "Jira did not say who you are." };
    const users = searchResponse ? await searchResponse.json() as Array<{ accountId?: unknown; displayName?: unknown; emailAddress?: unknown; active?: unknown; accountType?: unknown }> : [];
    const people = users.filter((user) => user.accountType !== "app").flatMap((user) => {
      const found = person(user);
      const email = text(user.emailAddress);
      return found ? [{ ...found, ...(email ? { email } : {}), active: user.active !== false }] : [];
    });
    return { you, people };
  }

  async function getAssignedIssues(): Promise<Array<IssueSummary & { description: string }>> {
    if (!jiraConnection.connected || !jiraConnection.cloudId) {
      throw new Error("Jira is not connected. Connect Jira.");
    }
    const { fields, customFields } = await listFields();
    const result = await searchIssues("assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC", [...fields, "description"], 1000);
    if ("error" in result) {
      if (result.status === 401) throw new Error(result.error);
      if (result.status === 403) throw new Error("Jira denied access to assigned issues. Check the app's Jira scopes and your Jira permissions.");
      if (result.status === 429) throw new Error("Jira is busy. Wait a moment and refresh the report.");
      throw new Error("Jira could not load assigned issues. Please try again.");
    }
    return result.issues.map((issue) => ({ ...toSummary(issue, customFields), description: toPlainText(issue.fields?.description).trim() }));
  }

  async function getProjects(): Promise<JiraProject[]> {
    if (!jiraConnection.connected || !jiraConnection.cloudId) throw new Error("Jira is not connected. Connect Jira.");
    const projects: JiraProject[] = [];
    let startAt = 0;
    for (let page = 0; page < 10; page += 1) {
      const response = await jiraRequest(`/rest/api/3/project/search?startAt=${startAt}&maxResults=100`);
      if (!response.ok) {
        if (response.status === 401) throw new Error("Jira authorization expired. Reconnect Jira.");
        if (response.status === 403) throw new Error("Jira denied access to projects. Check the app's Jira scopes and your permissions.");
        throw new Error(`Jira could not load projects (${response.status}).`);
      }
      const result = await response.json() as { values?: Array<{ id?: string; key?: string; name?: string }>; startAt?: number; maxResults?: number; total?: number; isLast?: boolean };
      projects.push(...(result.values ?? []).filter((project): project is { id: string; key: string; name: string } => Boolean(project.id && project.key && project.name)));
      const pageSize = result.maxResults ?? 0;
      if (result.isLast || result.total !== undefined && projects.length >= result.total || pageSize === 0) break;
      startAt = (result.startAt ?? startAt) + pageSize;
    }
    return projects;
  }

  async function getTransitions(issueKey: string): Promise<Failure | { transitions: Array<{ id: string; name: string; status: string }> }> {
    const response = await jiraRequest(issuePath(issueKey, "/transitions"));
    if (!response.ok) return failure(response);
    const result = await response.json() as { transitions?: JiraTransition[] };
    return { transitions: (result.transitions ?? []).map(({ id, name, to }) => ({ id, name, status: to?.name ?? name })) };
  }

  function descriptionDocument(text: string) {
    const paragraphs = String(text).split(/\r?\n/).map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    }));
    return { type: "doc", version: 1, content: paragraphs.length ? paragraphs : [{ type: "paragraph", content: [] }] };
  }

  // The site's story point field set to value: one of the Fibonacci estimates, or null to remove it.
  async function storyPointsField(value: unknown): Promise<Record<string, number | null>> {
    const customFields = await getCustomFieldIds();
    if (!customFields.storyPointsId) throw new InputError("A story point estimate field is not configured in this Jira site.");
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
      throw new InputError("Story point estimate must be a non-negative number or blank.");
    }
    if (value !== null && ![1, 2, 3, 5, 8, 13, 21].includes(value)) {
      throw new InputError("Story point estimate must use a Fibonacci value: 1, 2, 3, 5, 8, 13, or 21.");
    }
    return { [customFields.storyPointsId]: value };
  }

  async function updateIssue(issueKey: string, changes: Record<string, unknown>): Promise<Failure | { ok: true }> {
    const path = issuePath(issueKey);
    const fields: Record<string, unknown> = {};
    if (Object.hasOwn(changes, "summary")) fields.summary = summaryField(changes.summary);
    // null clears the assignee and the due date, as Jira shows an unassigned issue and no due date.
    if (Object.hasOwn(changes, "assignee")) fields.assignee = changes.assignee === null ? null : assigneeField(changes.assignee);
    if (Object.hasOwn(changes, "priority")) fields.priority = priorityField(changes.priority);
    if (Object.hasOwn(changes, "labels")) fields.labels = labelsField(changes.labels);
    if (Object.hasOwn(changes, "dueDate")) fields.duedate = changes.dueDate === null ? null : dueDateField(changes.dueDate);
    if (Object.hasOwn(changes, "description")) {
      if (typeof changes.description !== "string" || changes.description.length > TEXT_MAX) throw new InputError("Description must be text of 32,767 characters or fewer.");
      fields.description = descriptionDocument(changes.description);
    }
    if (Object.hasOwn(changes, "storyPointEstimate")) Object.assign(fields, await storyPointsField(changes.storyPointEstimate));

    if (Object.keys(fields).length) {
      const response = await jiraRequest(path, {
        method: "PUT",
        body: JSON.stringify({ fields }),
      });
      if (!response.ok) return failure(response);
    }

    if (changes.transitionId !== undefined && changes.transitionId !== "") {
      if (typeof changes.transitionId !== "string") throw new InputError("Choose a valid status transition.");
      const response = await jiraRequest(`${path}/transitions`, {
        method: "POST",
        body: JSON.stringify({ transition: { id: changes.transitionId } }),
      });
      if (!response.ok) return failure(response);
    }

    if (!Object.keys(fields).length && !changes.transitionId) return { status: 400, error: "No changes were provided." };
    return { ok: true };
  }

  // Plain text as the comment, a paragraph per line, the way descriptions are sent.
  async function addComment(issueKey: string, body: unknown): Promise<Failure | { id: string; url: string }> {
    const path = issuePath(issueKey, "/comment");
    if (typeof body !== "string" || !body.trim()) throw new InputError("A comment needs some text.");
    if (body.length > TEXT_MAX) throw new InputError("A comment must be 32,767 characters or fewer.");
    const response = await jiraRequest(path, { method: "POST", body: JSON.stringify({ body: descriptionDocument(body) }) });
    if (!response.ok) return failure(response);
    const result = await response.json() as { id?: unknown };
    const id = text(result.id) ?? "";
    return { id, url: id ? `${issueUrl(issueKey)}?${new URLSearchParams({ focusedCommentId: id })}` : issueUrl(issueKey) };
  }

  // The optional fields are left out of Jira's call when not given, so a ticket with only the four
  // first fields is created exactly as before.
  async function createIssue(input: {
    projectKey: string; summary: string; description: string; issueType?: string;
    assignee?: unknown; priority?: unknown; dueDate?: unknown; labels?: unknown; storyPointEstimate?: unknown; parentKey?: unknown;
  }): Promise<Failure | { key: string; url: string }> {
    if (!jiraConnection.connected || !jiraConnection.cloudId) throw new InputError("Jira is not connected. Connect Jira.");
    const projectKey = input.projectKey.trim().toUpperCase();
    const summary = input.summary.trim();
    const issueType = (input.issueType || "Task").trim();
    if (!/^[A-Z][A-Z0-9_]{1,19}$/.test(projectKey)) throw new InputError("Enter a valid Jira project key, such as APP.");
    if (!summary || summary.length > 255) throw new InputError("A Jira ticket summary is required (up to 255 characters).");
    if (typeof input.description !== "string" || input.description.length > 20_000) throw new InputError("Ticket description must be text up to 20,000 characters.");
    if (input.parentKey !== undefined && !(typeof input.parentKey === "string" && ISSUE_KEY.test(input.parentKey))) throw new InputError("A parent must be an issue key like APP-12.");
    const response = await jiraRequest("/rest/api/3/issue", {
      method: "POST",
      body: JSON.stringify({ fields: {
        project: { key: projectKey },
        summary,
        description: descriptionDocument(input.description),
        issuetype: { name: issueType },
        ...(input.assignee !== undefined ? { assignee: assigneeField(input.assignee) } : {}),
        ...(input.priority !== undefined ? { priority: priorityField(input.priority) } : {}),
        ...(input.dueDate !== undefined ? { duedate: dueDateField(input.dueDate) } : {}),
        ...(input.labels !== undefined ? { labels: labelsField(input.labels) } : {}),
        ...(input.parentKey !== undefined ? { parent: { key: input.parentKey } } : {}),
        ...(input.storyPointEstimate !== undefined ? await storyPointsField(input.storyPointEstimate) : {}),
      } }),
    });
    if (!response.ok) return failure(response);
    const result = await response.json() as { key?: string };
    if (!result.key) return { status: 502, error: "Jira created the ticket but did not return its key." };
    return { key: result.key, url: issueUrl(result.key) };
  }

  // Anything else in Jira the person can read: a GET of one path in Jira's API, checked first, and
  // Jira's JSON answer as it is, or its refusal in its own words.
  async function read(path: unknown): Promise<Failure | { answer: unknown }> {
    if (!jiraConnection.connected || !jiraConnection.cloudId) throw new Error("Jira is not connected. Connect Jira.");
    const checked = apiPath(path, `https://api.atlassian.com/ex/jira/${encodeURIComponent(jiraConnection.cloudId)}`, readable);
    if ("error" in checked) throw new InputError(checked.error);
    const response = await jiraRequest(checked.path);
    if (!response.ok) return failure(response);
    const answer = await apiAnswer(response, "Jira");
    return "error" in answer ? answer : { answer: answer.data };
  }

  return { read, getAssignedIssues, search, getIssue, findPeople, getProjects, getTransitions, updateIssue, addComment, createIssue };
}
