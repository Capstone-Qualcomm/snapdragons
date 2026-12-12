import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import { fakeSource, fakeSourceWith, run } from "./testing.ts";

// The common cases (what each tool asks for, what a write sends, refusals, unknown outcomes and
// reading on) are in agentTools.test.ts. These are the GitHub-only ones.

const result = (repository: string, number: number, extra: Record<string, unknown> = {}) => ({
  repository, number, kind: "issue", title: `Issue ${number}`, state: "open", draft: false, author: "dana", assignees: [], labels: [], comments: 0,
  updatedAt: "2026-12-01T10:00:00Z", url: `https://github.com/${repository}/issues/${number}`, ...extra,
});

test("github.search says how many GitHub has beyond the first 100, and when it stopped early", async () => {
  const results = Array.from({ length: 3 }, (_, index) => result("acme/api", index + 1));
  const { text } = await run("github.search", { query: "is:issue repo:acme/api" }, 200, { total: 240, incomplete: true, results });
  assert.deepEqual(text.split("\n").slice(0, 3), ["3 GitHub matches:", "These are only the first 3 of 240: narrow the search to see the others.", "GitHub stopped the search early, so some may be missing."]);
});

test("github.search with no matches says so", async () => {
  assert.equal((await run("github.search", { query: "is:pr author:@me" }, 200, { total: 0, incomplete: false, results: [] })).text, "No GitHub matches.");
});

test("github.search passes on GitHub's words for a query it will not run, and refuses a blank one itself", async () => {
  const refused = await run("github.search", { query: "login" }, 422, { error: "GitHub refused to search issues and pull requests: Validation Failed: Query must include 'is:issue' or 'is:pull-request'" });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "GitHub refused to search issues and pull requests: Validation Failed: Query must include 'is:issue' or 'is:pull-request'" });
  const blank = await run("github.search", { query: "  " }, 200, { results: [] });
  assert.deepEqual([blank.ok, blank.text, blank.seen.length], [false, "query must be a search of 1 to 500 characters.", 0]);
});

const pull = {
  ...result("acme/api", 7, { kind: "pull_request", title: "Retry webhooks", draft: true, assignees: ["sam"], comments: 3, url: "https://github.com/acme/api/pull/7" }),
  body: "Retries failed webhooks.", stateReason: null, milestone: null, createdAt: "2026-11-27T08:00:00Z", closedAt: null,
  thread: [{ author: "sam", createdAt: "2026-11-28T07:00:00Z", body: "Why three?" }, { author: null, createdAt: "2026-11-28T07:30:00Z", body: "Good question" }],
  pullRequest: {
    merged: false, mergedAt: null, base: "main", head: "dana:retry", requestedReviewers: ["sam"], requestedTeams: ["Platform"], additions: 40, deletions: 2, changedFiles: 101,
    reviews: [{ author: "lee", state: "CHANGES_REQUESTED", body: "Add a test", submittedAt: "2026-11-28T07:45:00Z" }, { author: "sam", state: "COMMENTED", body: "", submittedAt: "2026-11-28T07:50:00Z" }],
    files: [{ filename: "src/hooks.ts", status: "modified", additions: 38, deletions: 2, previousFilename: null }, { filename: "src/retry.ts", status: "renamed", additions: 2, deletions: 0, previousFilename: "src/again.ts" }],
  },
};

test("github.item reads a pull request from any link under it, with its branches, reviews, files and what is not shown", async () => {
  const { text, seen } = await run("github.item", { repository: "https://github.com/acme/api/pull/7/files?diff=split" }, 200, pull);
  assert.equal(seen[0].path, "/api/github/repos/acme/api/issues/7");
  assert.equal(text, [
    "acme/api#7 [pull request, open, draft] Retry webhooks",
    "https://github.com/acme/api/pull/7",
    "By dana, created 2026-11-27 08:00 UTC, updated 2026-12-01 10:00 UTC",
    "Assigned to sam | labels none | milestone none",
    "Merges dana:retry into main; not merged. 40 lines added and 2 removed in 101 files.",
    "Review requested from sam, team Platform",
    "2 reviews:",
    "  lee, 2026-11-28 07:45 UTC: requested changes: Add a test",
    "  sam, 2026-11-28 07:50 UTC: commented",
    "2 changed files:",
    "  src/hooks.ts (modified, +38 -2)",
    "  src/retry.ts (renamed from src/again.ts, +2 -0)",
    "  …and 99 more files not shown.",
    "",
    "Description:",
    "Retries failed webhooks.",
    "",
    "2 comments:",
    "sam, 2026-11-28 07:00 UTC: Why three?",
    "a deleted account, 2026-11-28 07:30 UTC: Good question",
    "(These are the first 2 of 3 comments.)",
  ].join("\n"));
});

test("github.item says when the app may not read a pull request's details", async () => {
  const error = "This app is not allowed to load the pull request there: the GitHub app is not installed on that repository, or its permissions there do not allow it.";
  assert.deepEqual((await run("github.item", { repository: "acme/api", number: 7 }, 403, { error })).text, error);
});

test("an issue's repository and number, or its link, never point a GitHub tool anywhere else", async () => {
  const source = await fakeSource(200, pull);
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["github.item", {}, /github.item needs repository/],
    ["github.item", { repository: "acme/api" }, /Give number with repository as owner\/name, or give repository as the item's github\.com link/],
    ["github.item", { repository: "https://github.com/acme/api/issues/7", number: 8 }, /number must be left out/],
    ["github.item", { repository: "https://evil.example/acme/api/issues/7" }, /Give number/],
    ["github.item", { repository: "https://github.com/acme/api/commit/7" }, /github\.com issue or pull request link/],
    ["github.item", { repository: "https://github.com/acme/../issues/7" }, /owner\/name/],
    ["github.item", { repository: "http://github.com/acme/api/issues/7" }, /Give number/],
    ["github.item", { repository: "acme/api?x=1", number: 7 }, /owner\/name/],
    ["github.item", { repository: "acme/api", number: 0 }, /number must be/],
    ["github.comment", { repository: "https://github.com/acme/api/issues/7/../../../../connection/disconnect", body: "x" }, /owner\/name|link/],
    ["github.update_issue", { repository: "acme/api", number: 7 }, /at least one change/],
    ["github.update_issue", { repository: "https://github.com/acme/api/issues/7", title: " " }, /title must be 1 to 256 characters/],
    ["github.create_issue", { repository: "acme", title: "x" }, /owner\/name/],
    ["github.create_issue", { repository: "acme/api", title: "x".repeat(257) }, /title must be 1 to 256/],
    ["github.create_issue", { repository: "acme/api", title: "x", assignees: ["sam", "a b"] }, /GitHub logins/],
    ["github.create_issue", { repository: "acme/api", title: "x", labels: ["x".repeat(51)] }, /labels must be/],
    ["github.create_issue", { repository: "acme/api", title: "x", labels: "bug" }, /labels must be a list of strings/],
  ];
  for (const [name, args, error] of cases) {
    const outcome = await runTool(name, args as never, source.ctx);
    assert.equal(outcome.ok, false, `${name} ${JSON.stringify(args)}`);
    assert.match(outcome.text, error, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(source.seen, []);
});

test("github.repos says when a repository was never pushed, and when the list is cut", async () => {
  const repository = { fullName: "dana/notes", private: false, archived: true, description: "", defaultBranch: "trunk", pushedAt: null, url: "https://github.com/dana/notes" };
  const { text } = await run("github.repos", {}, 200, { login: null, total: 3, repositories: [repository] });
  assert.equal(text, "1 GitHub repositories this app can reach:\nThese are only the most recently pushed 1 of 3: name another with repo:owner/name in github.search.\ndana/notes [public, archived] default branch trunk | never pushed | https://github.com/dana/notes");
});

test("github.repos installed nowhere says public repositories can still be read, but nothing changed", async () => {
  assert.equal((await run("github.repos", {}, 200, { login: "dana", total: 0, repositories: [] })).text, "The GitHub app is not installed on any repository you can use. It can still read public repositories by name (github.search with repo:owner/name, github.item), but it cannot change anything: creating or commenting on an issue needs the app installed on that repository. You are dana on GitHub.");
});

test("github.comment takes an item's link, and gives back the new comment's link", async () => {
  const outcome = await run("github.comment", { repository: "https://github.com/acme/api/pull/7", body: "Looks good." }, 200, { ok: true, url: "https://github.com/acme/api/pull/7#issuecomment-9" });
  assert.equal(outcome.seen[0].path, "/api/github/repos/acme/api/issues/7/comments");
  assert.equal(outcome.text, "Commented on acme/api#7: https://github.com/acme/api/pull/7#issuecomment-9");
});

test("github.create_issue says which labels and assignees GitHub did not set", async () => {
  const created = result("acme/api", 12, { labels: ["Bug"], assignees: [] });
  const { text } = await run("github.create_issue", { repository: "acme/api", title: "Webhooks drop", labels: ["bug", "docs"], assignees: ["sam"] }, 200, created);
  assert.equal(text, "Created acme/api#12; GitHub did not set labels docs or assignees sam, as you may not be allowed to set them there or they do not exist: https://github.com/acme/api/issues/12");
});

test("github.update_issue sends only the changes given, and says what the issue now is", async () => {
  const source = await fakeSourceWith(() => ({ status: 200, body: result("acme/api", 7, { labels: ["bug"], assignees: ["sam"] }) }));
  const outcome = await runTool("github.update_issue", { repository: "https://github.com/acme/api/issues/7", number: 7, state: "open", title: "Webhooks drop", body: "", labels: ["bug", "infra"], assignees: ["sam"] }, source.ctx);
  assert.deepEqual(JSON.parse(source.seen[0].body), { state: "open", title: "Webhooks drop", body: "", labels: ["bug", "infra"], assignees: ["sam"] });
  assert.equal(outcome.text, "Updated acme/api#7 (reopened it, replaced the title, replaced the description, labels now bug, assigned to sam); GitHub did not set labels infra, as you may not be allowed to set them there or they do not exist: https://github.com/acme/api/issues/7");
});

test("github.update_issue passes on GitHub refusing to change a pull request, as nothing done", async () => {
  const error = "This app is not allowed to change the issue there: the GitHub app is not installed on that repository, or its permissions there do not allow it. GitHub said: Resource not accessible by integration";
  const outcome = await run("github.update_issue", { repository: "acme/api", number: 7, state: "closed" }, 403, { error });
  assert.deepEqual({ ok: outcome.ok, text: outcome.text }, { ok: false, text: error });
});

test("github.api reads a path in GitHub's API and shows the commits, not the API's own links", async () => {
  const commits = [{ sha: "6dcb09b", node_id: "MDY6", commit: { author: { name: "Dana", date: "2026-11-28T16:00:49Z" }, message: "Fix the redirect", url: "https://api.github.com/x" }, url: "https://api.github.com/y", comments_url: "https://api.github.com/z", html_url: "https://github.com/acme/api/commit/6dcb09b", author: { login: "dana", avatar_url: "https://a/1" } }];
  const result = await run("github.api", { path: "/repos/acme/api/pulls/42/commits?per_page=30" }, 200, { answer: commits });
  assert.deepEqual(result.seen.map(({ method, path }) => [method, path]), [["GET", "/api/github/api?path=%2Frepos%2Facme%2Fapi%2Fpulls%2F42%2Fcommits%3Fper_page%3D30"]]);
  assert.equal(result.text, "- sha: 6dcb09b\n  commit:\n    author:\n      name: Dana\n      date: 2026-11-28T16:00:49Z\n    message: Fix the redirect\n  html_url: https://github.com/acme/api/commit/6dcb09b\n  author:\n    login: dana");
  assert.equal((await run("github.api", { path: "/repos/acme/api/pulls/42/commits" }, 200, { answer: [] })).text, "The answer is empty.");
  const refused = await run("github.api", { path: "/repos/acme/secret/pulls/1/commits" }, 404, { error: "GitHub could not read that: it found no such repository, issue or pull request, or this app cannot see it." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "GitHub could not read that: it found no such repository, issue or pull request, or this app cannot see it." });
  const bad = await run("github.api", { path: "https://api.github.com/user" }, 200, { answer: {} });
  assert.deepEqual({ ok: bad.ok, text: bad.text, seen: bad.seen.length }, { ok: false, text: "path must start with / and be at most 2,000 characters.", seen: 0 });
});
