import { call, count, entries, listIn, paged, send, snip, textWithin, when } from "./shared.ts";
import type { Tool } from "./shared.ts";

// GitHub names have no slashes, and a repository cannot be called "." or "..", which a URL would read as a step up.
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

type GitHubItem = { kind: string; repository: string; number: number; title: string; updatedAt: string; url: string };
type Summary = GitHubItem & { state: string; draft: boolean; author: string | null; assignees: string[]; labels: string[]; comments: number };

const kindOf = (item: { kind: string }) => (item.kind === "pull_request" ? "pull request" : "issue");
const who = (login: string | null) => login ?? "a deleted account";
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

export const GITHUB_TOOLS: Tool[] = [
  paged("items", {
    name: "github.my_issues",
    source: "github",
    write: false,
    description: "Open GitHub issues and pull requests assigned to you: repository, number, kind, title, last update and link. Use the repository (owner/name) and number with github.comment.",
    params: {},
    required: [],
    async run(args, ctx) {
      const items = listIn<GitHubItem>(await call(ctx, "github", "/api/github/issues"), "issues", "github");
      return entries(items, (item) => `${item.repository}#${item.number} [${item.kind === "pull_request" ? "pull request" : "issue"}] ${snip(item.title, 200)} | updated ${when(item.updatedAt)} | ${item.url}`, "open GitHub issues and pull requests", args.skip);
    },
  }),
  paged("items", {
    name: "github.search",
    source: "github",
    write: false,
    description: "Search GitHub issues or pull requests in the repositories this app can see, with GitHub's own search syntax. A query must include is:issue or is:pr: GitHub does not mix the two for this app, so search twice for both. Examples: \"is:pr is:open review-requested:@me\", \"is:pr author:@me\", \"is:issue is:open assignee:octocat repo:acme/api\", \"is:pr is:merged merged:>=2026-12-01 repo:acme/api\", \"is:issue login crash in:title\". @me is you; add sort:updated-desc for the latest first, otherwise best match comes first. Gives the first 100 matches, each as owner/name#number with its kind and state (open, closed or merged), title, author, assignees, labels, comment count, last update and link. Use repository and number with github.item to read one whole, or github.comment. It cannot search code, commits or files.",
    params: { query: { type: "string", description: "A GitHub issue or pull request search, like is:pr is:open author:@me repo:acme/api." } },
    required: ["query"],
    async run(args, ctx) {
      const query = String(args.query);
      if (!query.trim() || query.length > 1000) throw new Error("query must be 1 to 1,000 characters.");
      const found = await call(ctx, "github", `/api/github/search?q=${encodeURIComponent(query)}`);
      const results = listIn<Summary>(found, "results", "github");
      const total = Number(found.total) || results.length;
      const of = total > results.length ? `, the first ${count(results.length)} of ${count(total)} GitHub has` : "";
      const partial = found.incomplete === true ? " (GitHub stopped the search early, so some may be missing)" : "";
      return entries(results, searchLine, `GitHub matches${of}${partial}`, args.skip);
    },
  }),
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
];
