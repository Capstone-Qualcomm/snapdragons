import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./testing.ts";

// The common cases (what each tool asks for, what a write sends, refusals, unknown outcomes and
// reading on) are in agentTools.test.ts. These are the GitHub-only ones.

const result = (repository: string, number: number, extra: Record<string, unknown> = {}) => ({
  repository, number, kind: "issue", title: `Issue ${number}`, state: "open", draft: false, author: "dana", assignees: [], labels: [], comments: 0,
  updatedAt: "2026-12-01T10:00:00Z", url: `https://github.com/${repository}/issues/${number}`, ...extra,
});

test("github.search says how many GitHub has beyond the first 100, and when it stopped early", async () => {
  const results = Array.from({ length: 3 }, (_, index) => result("acme/api", index + 1));
  const { text } = await run("github.search", { query: "is:issue repo:acme/api" }, 200, { total: 240, incomplete: true, results });
  assert.equal(text.split("\n")[0], "3 GitHub matches, the first 3 of 240 GitHub has (GitHub stopped the search early, so some may be missing):");
});

test("github.search with no matches says so", async () => {
  assert.equal((await run("github.search", { query: "is:pr author:@me" }, 200, { total: 0, incomplete: false, results: [] })).text, "No GitHub matches.");
});

test("github.search passes on GitHub's words for a query it will not run, and refuses a blank one itself", async () => {
  const refused = await run("github.search", { query: "login" }, 422, { error: "GitHub refused to search issues and pull requests: Validation Failed: Query must include 'is:issue' or 'is:pull-request'" });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "GitHub refused to search issues and pull requests: Validation Failed: Query must include 'is:issue' or 'is:pull-request'" });
  const blank = await run("github.search", { query: "  " }, 200, { results: [] });
  assert.deepEqual([blank.ok, blank.text, blank.seen.length], [false, "query must be 1 to 1,000 characters.", 0]);
});
