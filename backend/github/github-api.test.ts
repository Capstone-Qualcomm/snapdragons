import assert from "node:assert/strict";
import { test } from "node:test";
import { createGitHubApi } from "./github-api.ts";

function apiItem(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "Fix the report",
    state: "open",
    updated_at: "2026-10-13T12:00:00Z",
    html_url: "https://github.com/example/repo/issues/12",
    repository: { full_name: "example/repo" },
    ...overrides,
  };
}

test("converts assigned issues and pull requests and filters closed items", async () => {
  const api = createGitHubApi({
    fetchImpl: async () => new Response(JSON.stringify([
      apiItem(),
      apiItem({ number: 13, title: "Review the change", pull_request: { html_url: "https://github.com/example/repo/pull/13" } }),
      apiItem({ number: 14, state: "closed" }),
    ]), { status: 200 }),
  });

  const items = await api.getAssignedOpenIssues("test-token");

  assert.equal(items.length, 2);
  assert.deepEqual(items.map(({ kind, number, url }) => ({ kind, number, url })), [
    { kind: "issue", number: 12, url: "https://github.com/example/repo/issues/12" },
    { kind: "pull_request", number: 13, url: "https://github.com/example/repo/pull/13" },
  ]);
  assert.equal(items[0].id, "github:example/repo#12");
});

test("follows the next Link page and includes its assigned items", async () => {
  const requested: string[] = [];
  const api = createGitHubApi({
    fetchImpl: async (input) => {
      requested.push(String(input));
      if (requested.length === 1) {
        return new Response(JSON.stringify([apiItem()]), {
          status: 200,
          headers: { Link: '<https://api.github.com/issues?page=2>; rel="next", <https://api.github.com/issues?page=2>; rel="last"' },
        });
      }
      return new Response(JSON.stringify([apiItem({ number: 13 })]), { status: 200 });
    },
  });

  const items = await api.getAssignedOpenIssues("test-token");

  assert.equal(requested.length, 2);
  assert.match(requested[0], /filter=assigned/);
  assert.deepEqual(items.map((item) => item.number), [12, 13]);
});

test("reports expired authorization, refusals and failures in GitHub's words", async (context) => {
  for (const [status, body, expected] of [
    [401, {}, /GitHub authorization expired\. Reconnect GitHub\.$/],
    [403, { message: "Resource not accessible by integration" }, /This app is not allowed to load assigned issues there.*GitHub said: Resource not accessible by integration$/],
    [403, { message: "API rate limit exceeded" }, /GitHub rate limit reached/],
    [422, { message: "Validation Failed", errors: [{ message: "The listed users cannot be searched" }] }, /GitHub refused to load assigned issues: Validation Failed: The listed users cannot be searched$/],
    [500, { message: "boom" }, /GitHub could not load assigned issues \(HTTP 500\)/],
  ] as const) {
    await context.test(`HTTP ${status} ${JSON.stringify(body)}`, async () => {
      const api = createGitHubApi({ fetchImpl: async () => Response.json(body, { status }) });
      await assert.rejects(api.getAssignedOpenIssues("test-token"), expected);
    });
  }
});

test("says GitHub could not be reached when the call gets no answer", async () => {
  const api = createGitHubApi({ fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  assert.deepEqual(await api.postComment("test-token", "example/repo", 12, "Hi"), { status: 502, error: "GitHub could not be reached to post the comment. Please try again." });
});

test("refuses a repository that is not owner/name before calling GitHub", async () => {
  const api = createGitHubApi({ fetchImpl: async () => assert.fail("GitHub should not be called") });
  for (const repository of ["example", "example/repo/extra", "example/..", "../repo", "exa mple/repo", "example/re?po"]) {
    await assert.rejects(api.postComment("test-token", repository, 12, "Hi"), /valid GitHub repository/, repository);
  }
  await assert.rejects(api.postComment("test-token", "example/repo", 0, "Hi"), /valid GitHub issue/);
});
