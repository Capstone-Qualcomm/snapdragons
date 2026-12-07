import { call, entries, listIn, paged, send, snip, textWithin, when } from "./shared.ts";
import type { Tool } from "./shared.ts";

// GitHub names have no slashes, and a repository cannot be called "." or "..", which a URL would read as a step up.
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

type GitHubItem = { kind: string; repository: string; number: number; title: string; updatedAt: string; url: string };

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
