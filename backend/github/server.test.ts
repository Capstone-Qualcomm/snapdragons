import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, test } from "node:test";
import { createGitHubServer } from "./server.ts";

// Save connected sessions in a temp folder instead of the repo's .data.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "snapdragons-github-"));

// Send the session cookie back like a browser, so one test is one browser.
let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}

const servers = new Set<Server>();
type ActivityResponse = { events: Array<{ status: number; count: number | null }> };

async function startServer(fetchImpl?: typeof fetch): Promise<string> {
  const server = createGitHubServer({
    port: 0,
    appUrl: "http://localhost:5173/snapdragons",
    clientId: "test-client",
    clientSecret: "test-secret",
    fetch: fetchImpl,
  });
  servers.add(server);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
  servers.clear();
  cookie = "";
});

async function connectGitHub(base: string) {
  const start = await fetch(base + "/auth/github/start", { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return fetch(base + `/auth/github/callback?state=${state}&code=test`, { redirect: "manual" });
}

async function submitComment(base: string, repository = "team/repo", number = 7, body = "Looks good") {
  return fetch(`${base}/api/github/repos/${repository.split("/").map(encodeURIComponent).join("/")}/issues/${number}/comments`, {
    method: "POST",
    headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
}

function githubWithCommentResponse(commentResponse: (input: string | URL | Request, init?: RequestInit) => Response): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    if (url.pathname === "/repos/team/repo/issues/7/comments") return commentResponse(input, init);
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
}

const connectingGitHub: typeof fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
  if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
  throw new Error(`Unexpected GitHub request: ${url}`);
};

test("turns GitHub on when it connects", async () => {
  const base = await startServer(connectingGitHub);
  const callback = await connectGitHub(base);
  assert.equal(callback.headers.get("location"), "http://localhost:5173/snapdragons/today?github=connected");
  const { github } = await (await fetch(base + "/api/github/connection")).json() as { github: { enabled: boolean } };
  assert.equal(github.enabled, true);
});

test("sends a sign-in with an unknown state back as invalid_state", async () => {
  const base = await startServer(connectingGitHub);
  const callback = await fetch(base + "/auth/github/callback?state=unknown&code=test", { redirect: "manual" });
  assert.equal(callback.headers.get("location"), "http://localhost:5173/snapdragons/today?github=invalid_state");
});

test("binds the GitHub backend to IPv4 loopback", async () => {
  await startServer();
  assert.equal(( [...servers][0].address() as AddressInfo).address, "127.0.0.1");
});

test("rejects cross-origin disconnect and enable requests", async () => {
  const base = await startServer();
  for (const path of ["/api/github/connection/disconnect", "/api/github/connection/enabled"]) {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(response.status, 403, `${path} should reject an untrusted Origin`);
  }
});

test("accepts same-origin requests far enough to validate their payload", async () => {
  const base = await startServer();
  const response = await fetch(base + "/api/github/connection/enabled", {
    method: "POST",
    headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
    body: "{invalid",
  });
  assert.equal(response.status, 400);
});

test("answers 400 to a body that is not a JSON object or is too large", async () => {
  const base = await startServer();
  for (const body of ["null", "[]", JSON.stringify({ enabled: false, padding: "x".repeat(2 * 1024 * 1024) })]) {
    const response = await fetch(base + "/api/github/connection/enabled", {
      method: "POST",
      headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
      body,
    });
    assert.equal(response.status, 400, `${body.slice(0, 20)} should be rejected`);
  }
});

test("posts a GitHub issue or pull request comment with the connected user's token", async () => {
  let request: RequestInit | undefined;
  const base = await startServer(githubWithCommentResponse((_input, init) => {
    request = init;
    return Response.json({ id: 42, html_url: "https://github.com/team/repo/issues/7#issuecomment-42" });
  }));
  await connectGitHub(base);

  const response = await submitComment(base);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, url: "https://github.com/team/repo/issues/7#issuecomment-42" });
  assert.equal(request?.method, "POST");
  assert.equal(new Headers(request?.headers).get("Authorization"), "Bearer private-token");
  assert.deepEqual(JSON.parse(String(request?.body)), { body: "Looks good" });
});

test("rejects GitHub comments when disconnected or when the comment is blank", async () => {
  const base = await startServer(connectingGitHub);
  assert.equal((await submitComment(base)).status, 401);

  await connectGitHub(base);
  const blank = await submitComment(base, "team/repo", 7, "  ");
  assert.equal(blank.status, 400);
  assert.match((await blank.json() as { error: string }).error, /cannot be empty/i);
});

test("does not post a comment while GitHub is turned off", async () => {
  let posted = false;
  const base = await startServer(githubWithCommentResponse(() => {
    posted = true;
    return Response.json({ id: 1 }, { status: 201 });
  }));
  await connectGitHub(base);
  await fetch(base + "/api/github/connection/enabled", {
    method: "POST",
    headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });

  assert.equal((await submitComment(base)).status, 403);
  assert.equal(posted, false);
});

test("explains GitHub comment permission failures", async () => {
  const base = await startServer(githubWithCommentResponse(() => Response.json(
    { message: "Resource not accessible by integration" },
    { status: 403, headers: { "X-Accepted-GitHub-Permissions": "issues=write" } },
  )));
  await connectGitHub(base);

  const response = await submitComment(base);
  assert.equal(response.status, 403);
  const result = await response.json() as { error: string };
  assert.match(result.error, /issues=write/);
  assert.match(result.error, /Resource not accessible by integration/);
});

test("passes on a missing issue as 404 and a GitHub outage as 502", async () => {
  let status = 404;
  const base = await startServer(githubWithCommentResponse(() => Response.json({ message: status === 404 ? "Not Found" : "Server Error" }, { status })));
  await connectGitHub(base);

  const missing = await submitComment(base);
  assert.equal(missing.status, 404);
  assert.match((await missing.json() as { error: string }).error, /found no such repository, issue or pull request.*Not Found/);

  status = 503;
  const outage = await submitComment(base);
  assert.equal(outage.status, 502);
  assert.match((await outage.json() as { error: string }).error, /could not post the comment \(HTTP 503\)/);
});

test("distinguishes a GitHub comment rate limit from permission failures", async () => {
  const base = await startServer(githubWithCommentResponse(() => Response.json(
    { message: "API rate limit exceeded" },
    { status: 403, headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 120) } },
  )));
  await connectGitHub(base);

  const response = await submitComment(base);
  assert.equal(response.status, 403);
  assert.match((await response.json() as { error: string }).error, /rate limit reached/i);
});

test("records a disconnected GitHub fetch as a failed sync", async () => {
  const base = await startServer();
  assert.equal((await fetch(base + "/api/github/issues")).status, 401);
  const activity = await (await fetch(base + "/api/github/activity")).json() as ActivityResponse;
  assert.equal(activity.events[0].status, 401);
  assert.equal(activity.events[0].count, null);
});

test("records a successful GitHub fetch without exposing the token or issue title", async () => {
  const fakeGitHub: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    if (url.pathname === "/issues") return Response.json([{
      number: 7, title: "Private task", state: "open", updated_at: "2026-10-15T12:00:00Z",
      html_url: "https://github.com/team/repo/issues/7", repository: { full_name: "team/repo" },
    }]);
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  const base = await startServer(fakeGitHub);
  await connectGitHub(base);

  assert.equal((await fetch(base + "/api/github/issues")).status, 200);
  const activity = await (await fetch(base + "/api/github/activity")).json() as ActivityResponse;
  assert.equal(activity.events[0].status, 200);
  assert.equal(activity.events[0].count, 1);
  assert.equal(JSON.stringify(activity).includes("private-token"), false);
  assert.equal(JSON.stringify(activity).includes("Private task"), false);

  await fetch(base + "/api/github/connection/enabled", {
    method: "POST",
    headers: { Origin: "http://localhost:5173" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal((await fetch(base + "/api/github/issues")).status, 403);
  const disabled = await (await fetch(base + "/api/github/activity")).json() as ActivityResponse;
  assert.equal(disabled.events[0].status, 403);
  assert.equal(disabled.events[0].count, null);
});

test("records a GitHub upstream failure without exposing the error in activity", async () => {
  const fakeGitHub: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    if (url.pathname === "/issues") return Response.json({ message: "private upstream detail" }, { status: 500 });
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  const base = await startServer(fakeGitHub);
  await connectGitHub(base);

  assert.equal((await fetch(base + "/api/github/issues")).status, 502);
  const activity = await (await fetch(base + "/api/github/activity")).json() as ActivityResponse;
  assert.equal(activity.events[0].status, 502);
  assert.equal(activity.events[0].count, null);
  assert.equal(JSON.stringify(activity).includes("private upstream detail"), false);
});

test("keeps a GitHub connection after the server restarts", async () => {
  const fakeGitHub: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    if (url.pathname === "/issues") return Response.json([]);
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  await connectGitHub(await startServer(fakeGitHub));
  const restarted = await startServer(fakeGitHub);

  const { github } = await (await fetch(restarted + "/api/github/connection")).json() as { github: { user: string | null } };
  assert.equal(github.user, "tester");
  assert.equal((await fetch(restarted + "/api/github/issues")).status, 200);
});

type GitHubCall = { method: string; url: URL; body: unknown };

// A connected GitHub whose other answers come from routes, by "METHOD /path". Every call is kept in calls.
function githubAnswering(routes: Record<string, (call: GitHubCall) => Response>, calls: GitHubCall[] = []): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    const call = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    const route = routes[`${call.method} ${url.pathname}`];
    if (!route) throw new Error(`Unexpected GitHub request: ${call.method} ${url}`);
    calls.push(call);
    return route(call);
  };
}

async function connectedTo(routes: Record<string, (call: GitHubCall) => Response>, calls: GitHubCall[] = []): Promise<string> {
  const base = await startServer(githubAnswering(routes, calls));
  await connectGitHub(base);
  return base;
}

const searchItem = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  title: "Fix the login page",
  state: "open",
  user: { login: "alex" },
  assignees: [{ login: "tester" }],
  labels: [{ name: "bug" }],
  comments: 3,
  updated_at: "2026-12-01T10:00:00Z",
  html_url: "https://github.com/team/repo/issues/7",
  repository_url: "https://api.github.com/repos/team/repo",
  ...overrides,
});

test("searches GitHub with the query as given and maps each result", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({
    "GET /search/issues": () => Response.json({ total_count: 240, incomplete_results: false, items: [
      searchItem(),
      searchItem({ number: 9, state: "closed", draft: false, html_url: "https://github.com/team/repo/pull/9", pull_request: { merged_at: "2026-12-02T09:00:00Z" } }),
      searchItem({ number: 10, state: "closed", html_url: "https://github.com/team/repo/pull/10", pull_request: { merged_at: null } }),
      searchItem({ number: 11, draft: true, assignees: [], labels: [], user: null, html_url: "https://github.com/team/repo/pull/11", pull_request: { merged_at: null } }),
    ] }),
  }, calls);

  const response = await fetch(`${base}/api/github/search?q=${encodeURIComponent("is:pr author:@me repo:team/repo")}`);
  assert.equal(response.status, 200);
  assert.equal(calls[0].url.searchParams.get("q"), "is:pr author:@me repo:team/repo");
  assert.equal(calls[0].url.searchParams.get("per_page"), "100");
  const result = await response.json() as { total: number; results: Array<Record<string, unknown>> };
  assert.equal(result.total, 240);
  assert.deepEqual(result.results[0], {
    repository: "team/repo", number: 7, kind: "issue", title: "Fix the login page", state: "open", draft: false,
    author: "alex", assignees: ["tester"], labels: ["bug"], comments: 3, updatedAt: "2026-12-01T10:00:00Z", url: "https://github.com/team/repo/issues/7",
  });
  assert.deepEqual(result.results.slice(1).map(({ kind, state, draft, author }) => ({ kind, state, draft, author })), [
    { kind: "pull_request", state: "merged", draft: false, author: "alex" },
    { kind: "pull_request", state: "closed", draft: false, author: "alex" },
    { kind: "pull_request", state: "open", draft: true, author: null },
  ]);
});

test("passes GitHub's own words for a query it will not run", async () => {
  const base = await connectedTo({
    "GET /search/issues": () => Response.json({ message: "Validation Failed", errors: [{ message: "Query must include 'is:issue' or 'is:pull-request'" }] }, { status: 422 }),
  });
  const response = await fetch(`${base}/api/github/search?q=login`);
  assert.equal(response.status, 422);
  assert.equal((await response.json() as { error: string }).error, "GitHub refused to search issues and pull requests: Validation Failed: Query must include 'is:issue' or 'is:pull-request'");
});

test("refuses a blank or overlong search query without asking GitHub", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({ "GET /search/issues": () => Response.json({ items: [] }) }, calls);
  for (const query of ["", "q=%20%20", `q=${"a".repeat(1001)}`]) {
    const response = await fetch(`${base}/api/github/search?${query}`);
    assert.equal(response.status, 400, query.slice(0, 10));
  }
  assert.equal(calls.length, 0);
});

const comment = { user: { login: "alex" }, created_at: "2026-12-01T11:00:00Z", body: "Same here", html_url: "https://github.com/team/repo/issues/7#issuecomment-1" };

test("reads an issue whole, with its comments", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({
    "GET /repos/team/repo/issues/7": () => Response.json(searchItem({
      body: "The login page is blank.", state: "closed", state_reason: "completed", milestone: { title: "December" },
      created_at: "2026-11-30T09:00:00Z", closed_at: "2026-12-02T09:00:00Z",
    })),
    "GET /repos/team/repo/issues/7/comments": () => Response.json([comment]),
  }, calls);

  const response = await fetch(`${base}/api/github/repos/team/repo/issues/7`);
  assert.equal(response.status, 200);
  const item = await response.json() as Record<string, unknown>;
  assert.equal(item.state, "closed");
  assert.equal(item.stateReason, "completed");
  assert.equal(item.milestone, "December");
  assert.equal(item.body, "The login page is blank.");
  assert.equal(item.closedAt, "2026-12-02T09:00:00Z");
  assert.deepEqual(item.thread, [{ author: "alex", createdAt: "2026-12-01T11:00:00Z", body: "Same here", url: "https://github.com/team/repo/issues/7#issuecomment-1" }]);
  assert.equal(item.pullRequest, null);
  assert.equal(calls.find((call) => call.url.pathname.endsWith("/comments"))?.url.searchParams.get("per_page"), "100");
});

test("reads a pull request whole, with its branches, reviewers, reviews and changed files", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({
    "GET /repos/team/repo/issues/9": () => Response.json(searchItem({ number: 9, html_url: "https://github.com/team/repo/pull/9", pull_request: { merged_at: null } })),
    "GET /repos/team/repo/issues/9/comments": () => Response.json([]),
    "GET /repos/team/repo/pulls/9": () => Response.json({
      merged: false, merged_at: null, base: { ref: "main" }, head: { label: "alex:fix-login" },
      requested_reviewers: [{ login: "tester" }], requested_teams: [{ name: "Web" }], additions: 12, deletions: 3, changed_files: 2,
    }),
    "GET /repos/team/repo/pulls/9/reviews": () => Response.json([{ user: { login: "sam" }, state: "CHANGES_REQUESTED", body: "Add a test", submitted_at: "2026-12-02T08:00:00Z" }]),
    "GET /repos/team/repo/pulls/9/files": () => Response.json([
      { filename: "src/login.ts", status: "modified", additions: 10, deletions: 3, patch: "@@ -1 +1 @@" },
      { filename: "src/auth.ts", status: "renamed", additions: 2, deletions: 0, previous_filename: "src/session.ts" },
    ]),
  }, calls);

  const response = await fetch(`${base}/api/github/repos/team/repo/issues/9`);
  assert.equal(response.status, 200);
  const item = await response.json() as { kind: string; pullRequest: Record<string, unknown> };
  assert.equal(item.kind, "pull_request");
  assert.deepEqual(item.pullRequest, {
    merged: false, mergedAt: null, base: "main", head: "alex:fix-login", requestedReviewers: ["tester"], requestedTeams: ["Web"],
    additions: 12, deletions: 3, changedFiles: 2,
    reviews: [{ author: "sam", state: "CHANGES_REQUESTED", body: "Add a test", submittedAt: "2026-12-02T08:00:00Z" }],
    files: [
      { filename: "src/login.ts", status: "modified", additions: 10, deletions: 3, previousFilename: null },
      { filename: "src/auth.ts", status: "renamed", additions: 2, deletions: 0, previousFilename: "src/session.ts" },
    ],
  });
  assert.ok(calls.filter((call) => call.url.pathname.startsWith("/repos/team/repo/pulls/9/")).every((call) => call.url.searchParams.get("per_page") === "100"));
});

test("says plainly when the app may not read a pull request's details", async () => {
  const base = await connectedTo({
    "GET /repos/team/repo/issues/9": () => Response.json(searchItem({ number: 9, pull_request: { merged_at: null } })),
    "GET /repos/team/repo/issues/9/comments": () => Response.json([]),
    "GET /repos/team/repo/pulls/9": () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 }),
    "GET /repos/team/repo/pulls/9/reviews": () => Response.json([]),
    "GET /repos/team/repo/pulls/9/files": () => Response.json([]),
  });
  const response = await fetch(`${base}/api/github/repos/team/repo/issues/9`);
  assert.equal(response.status, 403);
  assert.match((await response.json() as { error: string }).error, /^This app is not allowed to load the pull request there/);
});

test("passes on a missing issue as 404 and refuses a malformed repository", async () => {
  const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });
  const base = await connectedTo({ "GET /repos/team/repo/issues/70": notFound, "GET /repos/team/repo/issues/70/comments": notFound });
  assert.equal((await fetch(`${base}/api/github/repos/team/repo/issues/70`)).status, 404);
  for (const path of ["te%20am/repo", "team/re%2Fpo", "team/re%3Fpo"]) {
    assert.equal((await fetch(`${base}/api/github/repos/${path}/issues/7`)).status, 400, path);
  }
});

const repository = (fullName: string, pushedAt: string) => ({
  full_name: fullName, private: true, archived: false, description: null, default_branch: "main", pushed_at: pushedAt, html_url: `https://github.com/${fullName}`,
});

test("lists the repositories of every installation, most recently pushed first, with the person's login", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({
    "GET /user/installations": () => Response.json({ total_count: 2, installations: [{ id: 11 }, { id: 22 }] }),
    "GET /user/installations/11/repositories": () => Response.json({ total_count: 130, repositories: [repository("team/old", "2026-01-01T00:00:00Z")] }),
    "GET /user/installations/22/repositories": () => Response.json({ total_count: 1, repositories: [repository("tester/notes", "2026-12-01T00:00:00Z")] }),
  }, calls);

  const response = await fetch(`${base}/api/github/repositories`);
  assert.equal(response.status, 200);
  const result = await response.json() as { login: string; total: number; repositories: Array<Record<string, unknown>> };
  assert.equal(result.login, "tester");
  assert.equal(result.total, 131);
  assert.deepEqual(result.repositories.map((repo) => repo.fullName), ["tester/notes", "team/old"]);
  assert.deepEqual(result.repositories[1], {
    fullName: "team/old", private: true, archived: false, description: "", defaultBranch: "main", pushedAt: "2026-01-01T00:00:00Z", url: "https://github.com/team/old",
  });
  assert.equal(calls[0].url.searchParams.get("per_page"), "10");
  assert.equal(calls[1].url.searchParams.get("per_page"), "100");
});

test("answers an empty list when the app is installed nowhere, and passes on a failure", async () => {
  const empty = await connectedTo({ "GET /user/installations": () => Response.json({ total_count: 0, installations: [] }) });
  assert.deepEqual(await (await fetch(`${empty}/api/github/repositories`)).json(), { login: "tester", total: 0, repositories: [] });

  const failing = await connectedTo({
    "GET /user/installations": () => Response.json({ installations: [{ id: 11 }] }),
    "GET /user/installations/11/repositories": () => Response.json({ message: "Server Error" }, { status: 500 }),
  });
  const response = await fetch(`${failing}/api/github/repositories`);
  assert.equal(response.status, 502);
  assert.match((await response.json() as { error: string }).error, /could not list the repositories \(HTTP 500\)/);
});

function postJson(path: string, body: unknown) {
  return fetch(path, { method: "POST", headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("creates an issue and answers with it as GitHub made it", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({
    // GitHub dropped the assignee, as it does for someone without push access.
    "POST /repos/team/repo/issues": () => Response.json(searchItem({ number: 12, title: "Broken link", labels: [{ name: "docs" }], assignees: [], html_url: "https://github.com/team/repo/issues/12" }), { status: 201 }),
  }, calls);

  const response = await postJson(`${base}/api/github/repos/team/repo/issues`, { title: "Broken link", body: "The help link 404s.", labels: ["docs"], assignees: ["alex"] });
  assert.equal(response.status, 201);
  assert.deepEqual(calls[0].body, { title: "Broken link", body: "The help link 404s.", labels: ["docs"], assignees: ["alex"] });
  const issue = await response.json() as { number: number; url: string; labels: string[]; assignees: string[] };
  assert.deepEqual([issue.number, issue.url, issue.labels, issue.assignees], [12, "https://github.com/team/repo/issues/12", ["docs"], []]);
});

test("refuses an issue GitHub would not take without asking GitHub", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({ "POST /repos/team/repo/issues": () => Response.json(searchItem(), { status: 201 }) }, calls);
  for (const body of [
    { body: "no title" },
    { title: "  " },
    { title: "x".repeat(257) },
    { title: "Ok", labels: "bug" },
    { title: "Ok", labels: [""] },
    { title: "Ok", assignees: ["a/b"] },
    { title: "Ok", assignees: Array.from({ length: 11 }, (_, i) => `user${i}`) },
    { title: "Ok", state: "closed" },
  ]) {
    const response = await postJson(`${base}/api/github/repos/team/repo/issues`, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
});

test("says plainly when the app may not create issues there", async () => {
  const base = await connectedTo({
    "POST /repos/team/repo/issues": () => Response.json({ message: "Resource not accessible by integration" }, { status: 403, headers: { "X-Accepted-GitHub-Permissions": "issues=write" } }),
  });
  const response = await postJson(`${base}/api/github/repos/team/repo/issues`, { title: "Broken link" });
  assert.equal(response.status, 403);
  assert.match((await response.json() as { error: string }).error, /^This app is not allowed to create the issue there.*issues=write/);
});

test("changes only the issue fields given, and answers with the issue as it is now", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({
    "PATCH /repos/team/repo/issues/7": () => Response.json(searchItem({ state: "closed", labels: [], assignees: [{ login: "sam" }] })),
  }, calls);

  const response = await postJson(`${base}/api/github/repos/team/repo/issues/7`, { state: "closed", labels: [], assignees: ["sam"] });
  assert.equal(response.status, 200);
  assert.equal(calls[0].method, "PATCH");
  assert.deepEqual(calls[0].body, { state: "closed", labels: [], assignees: ["sam"] });
  const issue = await response.json() as { state: string; labels: string[]; assignees: string[] };
  assert.deepEqual([issue.state, issue.labels, issue.assignees], ["closed", [], ["sam"]]);
});

test("refuses an issue change that is empty or not one GitHub takes", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({ "PATCH /repos/team/repo/issues/7": () => Response.json(searchItem()) }, calls);
  for (const body of [{}, { state: "merged" }, { milestone: 2 }, { title: "" }, { body: 5 }]) {
    const response = await postJson(`${base}/api/github/repos/team/repo/issues/7`, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
});

test("reports a lost issue change as a GitHub failure, not a refusal", async () => {
  const base = await startServer(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    if (init?.method === "PATCH") throw new TypeError("fetch failed");
    throw new Error(`Unexpected GitHub request: ${url}`);
  });
  await connectGitHub(base);
  const response = await postJson(`${base}/api/github/repos/team/repo/issues/7`, { state: "closed" });
  assert.equal(response.status, 502);
  assert.match((await response.json() as { error: string }).error, /could not be reached to change the issue/);
});

const apiRead = (path: string) => `/api/github/api?${new URLSearchParams({ path })}`;

test("reads a path in GitHub's API as the person, with a GET, and passes GitHub's JSON back", async () => {
  const calls: GitHubCall[] = [];
  const commits = [{ sha: "6dcb09b", commit: { message: "Fix all the bugs" }, html_url: "https://github.com/team/repo/commit/6dcb09b" }];
  const base = await startServer(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: "private-token", expires_in: 3600 });
    if (url.pathname === "/user") return Response.json({ id: 1, login: "tester" });
    calls.push({ method: init?.method ?? "GET", url, body: init?.body });
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer private-token");
    return Response.json(commits);
  });
  await connectGitHub(base);
  const response = await fetch(`${base}${apiRead("/repos/team/repo/pulls/42/commits?per_page=20")}`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: commits });
  assert.deepEqual(calls.map(({ method, url, body }) => [method, url.href, body]), [["GET", "https://api.github.com/repos/team/repo/pulls/42/commits?per_page=20", undefined]]);
});

test("refuses a path that could leave GitHub's API, or carries a token, without asking GitHub", async () => {
  const calls: GitHubCall[] = [];
  const base = await connectedTo({}, calls);
  const refused: Array<[string, RegExp]> = [
    ["https://evil.example/repos", /not a full address/],
    ["//evil.example/repos", /not a full address/],
    ["/repos/team/repo/../../../user", /must not contain \.\./],
    ["/repos/team/repo/%2e%2e/x", /must not contain \.\./],
    ["/repos\\team", /backslash/],
    ["/user?access_token=abc", /leave access_token out/],
    ["repos/team/repo", /start with a single \//],
  ];
  for (const [path, error] of refused) {
    const response = await fetch(`${base}${apiRead(path)}`);
    assert.equal(response.status, 400, path);
    assert.match((await response.json() as { error: string }).error, error, path);
  }
  assert.equal(calls.length, 0);
});

test("a read GitHub refuses comes back in its words; an outage is 502; a non-JSON or huge answer is not passed on", async () => {
  let answer = () => Response.json({ message: "Not Found" }, { status: 404 });
  const base = await connectedTo({ "GET /repos/team/repo/readme": () => answer() });
  const read = async () => {
    const response = await fetch(`${base}${apiRead("/repos/team/repo/readme")}`);
    return [response.status, (await response.json() as { error: string }).error];
  };

  assert.deepEqual(await read(), [404, "GitHub could not read that: it found no such repository, issue or pull request, or this app cannot see it. GitHub said: Not Found"]);
  answer = () => Response.json({ message: "Server Error" }, { status: 500 });
  assert.equal((await read())[0], 502);
  answer = () => new Response("raw text", { headers: { "content-type": "application/vnd.github.raw" } });
  assert.deepEqual(await read(), [502, "GitHub answered with something other than JSON (application/vnd.github.raw), which cannot be passed on: ask for a JSON resource."]);
  answer = () => Response.json({ content: "x".repeat(1024 * 1024) });
  assert.deepEqual(await read(), [502, "GitHub's answer is over 1 MB, too large to pass on: ask for fewer fields or a smaller page."]);
});
