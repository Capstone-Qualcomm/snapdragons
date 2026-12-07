import { call, count, entries, given, linkIn, listed, listIn, moreThan, NARROW, oneLine, paged, part, queryIn, queryWithin, outcome, send, snip, textWithin, when } from "./shared.ts";
import type { Json, Tool } from "./shared.ts";

// GitHub names have no slashes, and a repository cannot be called "." or "..", which a URL would read as a step up.
const OWNER = /^[A-Za-z0-9_-]{1,100}$/;
const REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
// The path of an issue or pull request page, or of any page under it (like a pull request's files).
const ITEM_PATH = /^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d{1,10})(?:\/.*)?$/;

type GitHubItem = { kind: string; repository: string; number: number; title: string; updatedAt: string; url: string };
type Summary = GitHubItem & { state: string; draft: boolean; author: string | null; assignees: string[]; labels: string[]; comments: number };
type Whole = Summary & {
  body: string;
  stateReason: string | null;
  milestone: string | null;
  createdAt: string;
  closedAt: string | null;
  thread: Array<{ author: string | null; createdAt: string; body: string }>;
  pullRequest: {
    merged: boolean;
    mergedAt: string | null;
    base: string;
    head: string;
    requestedReviewers: string[];
    requestedTeams: string[];
    additions: number;
    deletions: number;
    changedFiles: number;
    reviews: Array<{ author: string | null; state: string; body: string; submittedAt: string | null }>;
    files: Array<{ filename: string; status: string; additions: number; deletions: number; previousFilename: string | null }>;
  } | null;
};
type Repository = { fullName: string; private: boolean; archived: boolean; description: string; defaultBranch: string; pushedAt: string | null; url: string };

// Which issue or pull request a tool is given: repository and number, or repository alone as its link.
const itemParams = {
  repository: { type: "string", description: "The repository as owner/name, like acme/api in acme/api#7; or, with no number, the item's github.com link." },
  number: { type: "number", description: "The issue or pull request number, like the 7 in acme/api#7." },
} as const;

// The item's backend path and its name, like acme/api#7, or why the arguments do not name one.
function itemIn(args: Record<string, Json>): { path: string; name: string } | string {
  let owner: string, repo: string, number: unknown;
  // Read as a browser would, so a link like .../issues/7/../../x names the page it really opens.
  const link = linkIn(args.repository, ["github.com"]);
  if (link) {
    const match = link.pathname.match(ITEM_PATH);
    if (!match) return "repository must be owner/name, or a github.com issue or pull request link like https://github.com/acme/api/issues/7.";
    if (args.number !== undefined && args.number !== Number(match[3])) return "number must be left out when repository is a link: the link names the item.";
    [, owner, repo] = match;
    number = Number(match[3]);
  } else {
    if (args.number === undefined) return "Give number with repository as owner/name, or give repository as the item's github.com link.";
    const parts = String(args.repository).split("/");
    if (parts.length !== 2) return "repository must be owner/name, like acme/api.";
    [owner, repo] = parts;
    number = args.number;
  }
  if (!OWNER.test(owner) || !REPO.test(repo)) return "repository must be owner/name, like acme/api.";
  if (!Number.isInteger(number) || (number as number) < 1) return "number must be an issue or pull request number, like 7.";
  return { path: `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`, name: `${owner}/${repo}#${number}` };
}

// The item a tool runs on. A write's check has already refused arguments that name none.
function item(args: Record<string, Json>): { path: string; name: string } {
  const found = itemIn(args);
  if (typeof found === "string") throw new Error(found);
  return found;
}

// Why issue fields are not ones GitHub takes, or null. Labels and assignees given replace the old ones.
function fieldsProblem(args: Record<string, Json>): string | null {
  const { title, labels, assignees } = args;
  if (title !== undefined && (!String(title).trim() || String(title).length > 256)) return "title must be 1 to 256 characters.";
  if (Array.isArray(labels) && (labels.length > 100 || labels.some((label) => String(label).length > 50))) return "labels must be at most 100 names, each at most 50 characters.";
  if (Array.isArray(assignees) && (assignees.length > 10 || assignees.some((login) => !OWNER.test(String(login))))) return "assignees must be at most 10 GitHub logins, like octocat.";
  return textWithin("body", { blank: true })(args);
}

// The labels and assignees asked for that GitHub did not set. GitHub drops them without an error
// when the person may not set them (they need push access), or when the label or person is unknown.
function notSet(args: Record<string, Json>, result: Summary): string {
  const missing = (asked: Json | undefined, got: string[]) => (Array.isArray(asked) ? asked.map(String).filter((name) => !got.some((have) => have.toLowerCase() === name.toLowerCase())) : []);
  const labels = missing(args.labels, result.labels);
  const assignees = missing(args.assignees, result.assignees);
  const dropped = [...(labels.length ? [`labels ${labels.join(", ")}`] : []), ...(assignees.length ? [`assignees ${assignees.join(", ")}`] : [])];
  return dropped.length ? `; GitHub did not set ${dropped.join(" or ")}, as you may not be allowed to set them there or they do not exist` : "";
}

const CHANGES = ["state", "title", "body", "labels", "assignees"];

const issueFieldParams = {
  title: { type: "string", description: "The title, up to 256 characters." },
  body: { type: "string", description: "The description, in Markdown." },
  labels: { type: "strings", description: "Label names, like [\"bug\"]. When changing an issue they replace its labels, and [] removes them all." },
  assignees: { type: "strings", description: "GitHub logins, like [\"octocat\"], up to 10. When changing an issue they replace its assignees, and [] removes them all." },
} as const;

const kindOf = (item: { kind: string }) => (item.kind === "pull_request" ? "pull request" : "issue");
const who = (login: string | null) => login ?? "a deleted account";
const people = (logins: string[]) => (logins.length ? logins.join(", ") : "nobody");

// Kind and state, like "pull request, open, draft" or "issue, closed as not_planned".
function status(item: Summary & { stateReason?: string | null }): string {
  const reason = item.state === "closed" && item.stateReason && item.stateReason !== "completed" ? ` as ${item.stateReason}` : "";
  return `${kindOf(item)}, ${item.state}${reason}${item.draft ? ", draft" : ""}`;
}

function searchLine(result: Summary): string {
  const assigned = result.assignees.length ? ` | assigned ${result.assignees.join(", ")}` : "";
  const labels = result.labels.length ? ` | labels ${result.labels.join(", ")}` : "";
  return `${result.repository}#${result.number} [${status(result)}] ${snip(result.title, 200)} | by ${who(result.author)}${assigned}${labels} | ${result.comments} comments | updated ${when(result.updatedAt)} | ${result.url}`;
}

const REVIEW_STATES: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "commented", DISMISSED: "review dismissed", PENDING: "review not yet submitted" };

// One issue or pull request as text: its head, the pull request's branches, reviews and files, then
// the description and the comments.
function wholeText(item: Whole): string {
  const pull = item.pullRequest;
  const dates = [`created ${when(item.createdAt)}`, `updated ${when(item.updatedAt)}`, ...(item.closedAt ? [`closed ${when(item.closedAt)}`] : [])];
  const lines = [
    `${item.repository}#${item.number} [${status(item)}] ${oneLine(item.title)}`,
    item.url,
    `By ${who(item.author)}, ${dates.join(", ")}`,
    `Assigned to ${people(item.assignees)} | labels ${item.labels.length ? item.labels.join(", ") : "none"} | milestone ${item.milestone ?? "none"}`,
  ];
  if (pull) {
    const merged = pull.merged ? `merged ${when(pull.mergedAt)}` : "not merged";
    const reviewers = [...pull.requestedReviewers, ...pull.requestedTeams.map((team) => `team ${team}`)];
    lines.push(
      `Merges ${pull.head} into ${pull.base}; ${merged}. ${count(pull.additions)} lines added and ${count(pull.deletions)} removed in ${count(pull.changedFiles)} files.`,
      `Review requested from ${people(reviewers)}`,
      listed(pull.reviews, (review) => `  ${who(review.author)}, ${review.submittedAt ? when(review.submittedAt) : "not submitted"}: ${REVIEW_STATES[review.state] ?? review.state.toLowerCase()}${review.body.trim() ? `: ${oneLine(review.body)}` : ""}`, "reviews"),
      `${listed(pull.files, (file) => `  ${file.filename} (${file.status}${file.previousFilename ? ` from ${file.previousFilename}` : ""}, +${file.additions} -${file.deletions})`, "changed files")}${pull.changedFiles > pull.files.length ? `\n  …and ${count(pull.changedFiles - pull.files.length)} more files not shown.` : ""}`,
    );
  }
  lines.push("", "Description:", item.body.trim() || "(none)", "");
  const comments = listed(item.thread, (comment) => `${who(comment.author)}, ${when(comment.createdAt)}: ${oneLine(comment.body)}`, "comments");
  lines.push(item.comments > item.thread.length ? `${comments}\n(These are the first ${count(item.thread.length)} of ${count(item.comments)} comments.)` : comments);
  return lines.join("\n");
}

export const GITHUB_TOOLS: Tool[] = [
  paged("items", {
    name: "github.my_issues",
    source: "github",
    write: false,
    description: "Open GitHub issues and pull requests assigned to you: repository, number, kind, title, last update and link. Use the repository (owner/name) and number with github.item to read one whole, or github.comment.",
    params: {},
    required: [],
    async run(args, ctx) {
      const items = listIn<GitHubItem>(await call(ctx, "github", "/api/github/issues"), "issues", "github");
      return entries(items, (item) => `${item.repository}#${item.number} [${kindOf(item)}] ${snip(item.title, 200)} | updated ${when(item.updatedAt)} | ${item.url}`, "open GitHub issues and pull requests", args.skip);
    },
  }),
  paged("items", {
    name: "github.search",
    source: "github",
    write: false,
    description: "Search GitHub issues or pull requests in the repositories this app can see, with GitHub's own search syntax. A query must include is:issue or is:pr: GitHub does not mix the two for this app, so search twice for both. Examples: \"is:pr is:open review-requested:@me\", \"is:pr author:@me\", \"is:issue is:open assignee:octocat repo:acme/api\", \"is:pr is:merged merged:>=2026-12-01 repo:acme/api\", \"is:issue login crash in:title\". @me is you; add sort:updated-desc for the latest first, otherwise best match comes first. Gives the first 100 matches, each as owner/name#number with its kind and state (open, closed or merged), title, author, assignees, labels, comment count, last update and link. Use repository and number with github.item to read one whole, or github.comment. It cannot search code, commits or files.",
    params: { query: { type: "string", description: "A GitHub issue or pull request search, like is:pr is:open author:@me repo:acme/api." } },
    required: ["query"],
    check: queryWithin("query", "search"),
    async run(args, ctx) {
      const query = queryIn(args, "query", "search");
      const found = await call(ctx, "github", `/api/github/search?q=${encodeURIComponent(query)}`);
      const results = listIn<Summary>(found, "results", "github");
      const total = Number(found.total) || results.length;
      const notes = [
        ...(total > results.length ? [moreThan(results.length, total, NARROW)] : []),
        ...(found.incomplete === true ? ["GitHub stopped the search early, so some may be missing."] : []),
      ];
      return entries(results, searchLine, "GitHub matches", args.skip, notes);
    },
  }),
  paged("characters", {
    name: "github.item",
    source: "github",
    write: false,
    description: "Read one GitHub issue or pull request whole: title, state, author, dates, assignees, labels, milestone, description and comments. For a pull request also its branches, whether and when it was merged, draft, requested reviewers, reviews and changed files (names and line counts, not the changes). Comments, reviews and files are each the first 100. Give repository and number (from github.search or github.my_issues), or just repository as the item's github.com link.",
    params: itemParams,
    required: ["repository"],
    async run(args, ctx) {
      const { path } = item(args);
      return part(wholeText((await call(ctx, "github", path)) as unknown as Whole), args.skip);
    },
  }),
  paged("items", {
    name: "github.repos",
    source: "github",
    write: false,
    description: "The GitHub repositories this app can reach, most recently pushed first: each as owner/name with whether it is private or archived, its default branch, last push, link and description. Use owner/name with github.search (repo:owner/name), github.item or github.comment. Repositories the app is not installed on are not listed: public ones can still be read by name, but nothing can be changed there.",
    params: {},
    required: [],
    async run(args, ctx) {
      const found = await call(ctx, "github", "/api/github/repositories");
      const repositories = listIn<Repository>(found, "repositories", "github");
      const total = Number(found.total) || repositories.length;
      if (!repositories.length) {
        const login = typeof found.login === "string" ? ` You are ${found.login} on GitHub.` : "";
        return `The GitHub app is not installed on any repository you can use. It can still read public repositories by name (github.search with repo:owner/name, github.item), but it cannot change anything: creating or commenting on an issue needs the app installed on that repository.${login}`;
      }
      return entries(repositories, (repository) => {
        const flags = [repository.private ? "private" : "public", ...(repository.archived ? ["archived"] : [])].join(", ");
        const description = repository.description ? `\n  ${snip(repository.description, 200)}` : "";
        return `${repository.fullName} [${flags}] default branch ${repository.defaultBranch} | ${repository.pushedAt ? `pushed ${when(repository.pushedAt)}` : "never pushed"} | ${repository.url}${description}`;
      }, "GitHub repositories this app can reach", args.skip, total > repositories.length ? [moreThan(repositories.length, total, "name another with repo:owner/name in github.search", "most recently pushed")] : []);
    },
  }),
  {
    name: "github.comment",
    source: "github",
    write: true,
    description: "Comment on a GitHub issue or pull request. Give repository and number (from github.search, github.item or github.my_issues), or just repository as the item's github.com link.",
    params: { ...itemParams, body: { type: "string", description: "The comment, in Markdown." } },
    required: ["repository", "body"],
    check: (args) => {
      const found = itemIn(args);
      return typeof found === "string" ? found : textWithin("body")(args);
    },
    async run(args, ctx) {
      const { path, name } = item(args);
      const posted = await send(ctx, "github", `${path}/comments`, { body: args.body }, `Whether the comment was posted on ${name} is unknown`);
      return outcome(`Commented on ${name}`, posted.url);
    },
  },
  {
    name: "github.create_issue",
    source: "github",
    write: true,
    description: "Create an issue in a GitHub repository, from github.repos. GitHub sets labels and assignees only for someone allowed to (push access); the outcome says if any were not set.",
    params: { repository: { type: "string", description: "The repository as owner/name, from github.repos." }, ...issueFieldParams },
    required: ["repository", "title"],
    check: (args) => {
      const [owner, repo, ...rest] = String(args.repository).split("/");
      return rest.length || !OWNER.test(owner) || !REPO.test(repo ?? "") ? "repository must be owner/name, like acme/api." : fieldsProblem(args);
    },
    async run(args, ctx) {
      const [owner, repo] = String(args.repository).split("/");
      const fields = given(args, ["title", "body", "labels", "assignees"]);
      const created = (await send(ctx, "github", `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, fields, `Whether the issue was created in ${args.repository} is unknown`)) as unknown as Summary;
      return outcome(`Created ${args.repository}#${created.number}${notSet(args, created)}`, created.url);
    },
  },
  {
    name: "github.update_issue",
    source: "github",
    write: true,
    description: "Change a GitHub issue: close or reopen it, or replace its title, description, labels or assignees. Only what you give changes. Give repository and number (from github.search, github.item or github.my_issues), or just repository as the issue's github.com link; and at least one change. GitHub says whether this app may change a pull request this way; it cannot merge one.",
    params: { ...itemParams, state: { type: "string", description: "open or closed.", enum: ["open", "closed"] }, ...issueFieldParams },
    required: ["repository"],
    check: (args) => {
      const found = itemIn(args);
      if (typeof found === "string") return found;
      if (!Object.keys(given(args, CHANGES)).length) return "Give at least one change: state, title, body, labels or assignees.";
      return fieldsProblem(args);
    },
    async run(args, ctx) {
      const { path, name } = item(args);
      const changes = given(args, CHANGES);
      const updated = (await send(ctx, "github", path, changes, `Whether ${name} was changed is unknown`)) as unknown as Summary;
      const done = [
        ...(changes.state ? [changes.state === "closed" ? "closed it" : "reopened it"] : []),
        ...(changes.title !== undefined ? ["replaced the title"] : []),
        ...(changes.body !== undefined ? ["replaced the description"] : []),
        ...(changes.labels !== undefined ? [`labels now ${updated.labels.length ? updated.labels.join(", ") : "none"}`] : []),
        ...(changes.assignees !== undefined ? [`assigned to ${people(updated.assignees)}`] : []),
      ];
      return outcome(`Updated ${name} (${done.join(", ")})${notSet(args, updated)}`, updated.url);
    },
  },
];
