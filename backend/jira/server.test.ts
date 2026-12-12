import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createJiraServer } from "./server.ts";

// Save connected sessions in a temp folder instead of the repo's .data.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "snapdragons-jira-"));

// Send the session cookie and the app's Origin like a browser, so one test is one browser.
let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { Origin: "http://frontend.test", ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}

type JiraFetchOptions = {
  onRequest?: (request: { url: URL; init: RequestInit }) => void;
  // Jira's answer to a request, in place of the usual one; undefined keeps the usual one.
  answer?: (request: { url: URL; init: RequestInit }) => Response | undefined;
  fields?: Array<{ id: string; name: string }>;
  issues?: Array<{ key: string; fields: Record<string, unknown> }>;
  transitions?: Array<{ id: string; name: string; to?: { name?: string } }>;
};

type StartServerOptions = { fetch?: typeof fetch; configured?: boolean };

const servers = new Set<Server>();

function createJiraFetch({ onRequest, answer, fields, issues, transitions }: JiraFetchOptions = {}): typeof fetch {
  return async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    onRequest?.({ url, init });
    const answered = answer?.({ url, init });
    if (answered) return answered;

    if (url.hostname === "auth.atlassian.com") {
      return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 });
    }
    if (url.pathname === "/oauth/token/accessible-resources") {
      return Response.json([{ id: "cloud-1", name: "Example", url: "https://example.atlassian.net" }]);
    }
    if (url.pathname.endsWith("/rest/api/3/field")) {
      return Response.json(fields ?? [
        { id: "customfield_10016", name: "Story Points" },
        { id: "customfield_10020", name: "Sprint" },
      ]);
    }
    if (url.pathname.endsWith("/rest/api/3/search/jql")) {
      return Response.json({ issues: issues ?? [exampleIssue()], isLast: true });
    }
    if (url.pathname.endsWith("/transitions")) {
      return Response.json({ transitions: transitions ?? [{ id: "31", name: "Start", to: { name: "In Progress" } }] });
    }
    if (url.pathname.includes("/rest/api/3/issue/")) return new Response(null, { status: 204 });

    throw new Error(`Unexpected Jira request: ${url}`);
  };
}

function exampleIssue() {
  return {
    key: "SD-7",
    fields: {
      summary: "Test issue",
      status: { name: "To Do" },
      issuetype: { name: "Task" },
      description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Details" }] }] },
      labels: ["backend"],
      reporter: { accountId: "acc-riley", displayName: "Riley" },
      assignee: { accountId: "acc-sam", displayName: "Sam" },
      priority: { name: "High" },
      duedate: "2026-12-20",
      parent: { key: "SD-1", fields: { summary: "Epic" } },
      customfield_10016: 3,
      customfield_10020: [{ name: "Sprint 4" }],
    },
  };
}

async function startServer(options: StartServerOptions = {}): Promise<string> {
  const fetchImpl = options.fetch ?? createJiraFetch();
  const configured = options.configured ?? true;
  const server = createJiraServer({
    port: 0,
    clientId: configured ? "test-client" : undefined,
    clientSecret: configured ? "test-secret" : undefined,
    appUrl: "http://frontend.test",
    fetch: fetchImpl,
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
  servers.clear();
  cookie = "";
});

async function request(baseUrl: string, path: string, options?: RequestInit) {
  const response = await fetch(`${baseUrl}${path}`, options);
  return { response, body: await response.json() };
}

async function connectJira(baseUrl: string): Promise<Response> {
  const startResponse = await fetch(`${baseUrl}/auth/jira/start`, { redirect: "manual" });
  const authorizeLocation = startResponse.headers.get("location");
  assert.ok(authorizeLocation);
  const authorizeUrl = new URL(authorizeLocation);
  const state = authorizeUrl.searchParams.get("state");
  assert.ok(state);
  const callbackUrl = new URL("/auth/jira/callback", baseUrl);
  callbackUrl.searchParams.set("state", state);
  callbackUrl.searchParams.set("code", "test-code");
  return fetch(callbackUrl, { redirect: "manual" });
}

test("reports Jira as configured before connecting", async () => {
  const baseUrl = await startServer();
  const { body } = await request(baseUrl, "/api/jira/connection");

  assert.equal(body.jira.configured, true);
  assert.equal(body.jira.connected, false);
});

test("reports Jira as unconfigured when OAuth credentials are missing", async () => {
  const baseUrl = await startServer({ configured: false });
  const { body } = await request(baseUrl, "/api/jira/connection");

  assert.equal(body.jira.configured, false);
});

test("redirects to Today when OAuth is not configured", async () => {
  const baseUrl = await startServer({ configured: false });
  const response = await fetch(`${baseUrl}/auth/jira/start`, { redirect: "manual" });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "http://frontend.test/today?jira=unconfigured");
});

test("rejects issue requests before Jira is connected", async () => {
  const baseUrl = await startServer();
  const { response, body } = await request(baseUrl, "/api/jira/issues");

  assert.equal(response.status, 401);
  assert.match(body.error, /not connected/i);
  const activity = await request(baseUrl, "/api/jira/activity");
  assert.equal(activity.body.events[0].status, 401);
  assert.equal(activity.body.events[0].count, null);
});

test("records a real Jira fetch without exposing issue contents in activity", async () => {
  const baseUrl = await startServer();
  await connectJira(baseUrl);
  const issues = await request(baseUrl, "/api/jira/issues");
  const activity = await request(baseUrl, "/api/jira/activity");

  assert.equal(issues.response.status, 200);
  assert.equal(activity.body.events[0].status, 200);
  assert.equal(activity.body.events[0].count, 1);
  assert.equal(JSON.stringify(activity.body).includes("Test issue"), false);
  assert.equal(JSON.stringify(activity.body).includes("test-access"), false);
});

test("records a disabled Jira fetch", async () => {
  const baseUrl = await startServer();
  await connectJira(baseUrl);
  await request(baseUrl, "/api/jira/connection/enabled", {
    method: "POST", body: JSON.stringify({ enabled: false }),
  });

  assert.equal((await request(baseUrl, "/api/jira/issues")).response.status, 403);
  const activity = await request(baseUrl, "/api/jira/activity");
  assert.deepEqual(
    { status: activity.body.events[0].status, count: activity.body.events[0].count },
    { status: 403, count: null },
  );
});

test("records a Jira upstream failure without exposing the error in activity", async () => {
  const normalFetch = createJiraFetch();
  const failingFetch: typeof fetch = (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/rest/api/3/field")) throw new Error("private upstream detail");
    return normalFetch(input, init);
  };
  const baseUrl = await startServer({ fetch: failingFetch });
  await connectJira(baseUrl);

  assert.equal((await request(baseUrl, "/api/jira/issues")).response.status, 502);
  const activity = await request(baseUrl, "/api/jira/activity");
  assert.equal(activity.body.events[0].status, 502);
  assert.equal(activity.body.events[0].count, null);
  assert.equal(JSON.stringify(activity.body).includes("private upstream detail"), false);
});

test("redirects OAuth start to Atlassian with a state value", async () => {
  const baseUrl = await startServer();
  const response = await fetch(`${baseUrl}/auth/jira/start`, { redirect: "manual" });
  const authorizeLocation = response.headers.get("location");
  assert.ok(authorizeLocation);
  const authorizeUrl = new URL(authorizeLocation);

  assert.equal(response.status, 302);
  assert.equal(authorizeUrl.hostname, "auth.atlassian.com");
  assert.equal(authorizeUrl.searchParams.get("client_id"), "test-client");
  assert.ok(authorizeUrl.searchParams.get("state"));
});

test("rejects an OAuth callback with an unknown state", async () => {
  const baseUrl = await startServer();
  const response = await fetch(`${baseUrl}/auth/jira/callback?state=unknown&code=test-code`, { redirect: "manual" });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "http://frontend.test/today?jira=invalid_state");
});

test("connects the first accessible Jira site after OAuth", async () => {
  const baseUrl = await startServer();
  const callback = await connectJira(baseUrl);
  const { body } = await request(baseUrl, "/api/jira/connection");

  assert.equal(callback.headers.get("location"), "http://frontend.test/today?jira=connected");
  assert.equal(body.jira.connected, true);
  assert.equal(body.jira.cloudId, "cloud-1");
  assert.equal(body.jira.sites[0].url, "https://example.atlassian.net");
});

test("maps Jira issue fields into the report response", async () => {
  let searchBody: { fields: string[] } | undefined;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.endsWith("/search/jql")) searchBody = JSON.parse(String(init.body));
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues");

  assert.equal(response.status, 200);
  assert.deepEqual(body.issues[0], {
    key: "SD-7",
    summary: "Test issue",
    status: "To Do",
    issueType: "Task",
    updated: null,
    created: null,
    url: "https://example.atlassian.net/browse/SD-7",
    description: "Details",
    sprints: ["Sprint 4"],
    labels: ["backend"],
    storyPointEstimate: 3,
    reporter: "Riley",
    assignee: { accountId: "acc-sam", displayName: "Sam" },
    priority: "High",
    dueDate: "2026-12-20",
    parent: "SD-1",
  });
  assert.deepEqual(searchBody?.fields.sort(), [
    "assignee", "created", "customfield_10016", "customfield_10020", "description", "duedate", "issuetype",
    "labels", "parent", "priority", "reporter", "status", "summary", "updated",
  ]);
});

test("returns available Jira status transitions", async () => {
  const baseUrl = await startServer();
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues/SD-7/transitions");

  assert.equal(response.status, 200);
  assert.deepEqual(body.transitions, [{ id: "31", name: "Start", status: "In Progress" }]);
});

test("updates an issue description and story point estimate", async () => {
  let updateBody: { fields: Record<string, unknown> } | undefined;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.endsWith("/rest/api/3/issue/SD-7") && init.method === "PUT" && typeof init.body === "string") {
        updateBody = JSON.parse(init.body);
      }
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues/SD-7", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ description: "Updated description", storyPointEstimate: 5 }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(body, { ok: true });
  assert.ok(updateBody);
  assert.equal(updateBody.fields.customfield_10016, 5);
  const description = updateBody.fields.description as { content: Array<{ content?: Array<{ text?: string }> }> };
  assert.equal(description.content[0].content?.[0].text, "Updated description");
});

test("changes an issue status using the requested transition", async () => {
  let transitionBody: { transition: { id: string } } | undefined;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.endsWith("/transitions") && init.method === "POST" && typeof init.body === "string") {
        transitionBody = JSON.parse(init.body);
      }
    },
  }) });
  await connectJira(baseUrl);
  const { response } = await request(baseUrl, "/api/jira/issues/SD-7", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transitionId: "31" }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(transitionBody, { transition: { id: "31" } });
});

test("rejects story point estimates outside the allowed Fibonacci values", async () => {
  let issueWasUpdated = false;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.includes("/rest/api/3/issue/") && init.method === "PUT") issueWasUpdated = true;
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues/SD-7", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ storyPointEstimate: 4 }),
  });

  assert.equal(response.status, 400);
  assert.match(body.error, /Fibonacci/);
  assert.equal(issueWasUpdated, false);
});

test("rejects an update when no changes are provided", async () => {
  const baseUrl = await startServer();
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues/SD-7", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });

  assert.equal(response.status, 400);
  assert.match(body.error, /No changes/);
});

test("rejects an issue edit from another site", async () => {
  let issueWasUpdated = false;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.includes("/rest/api/3/issue/") && init.method === "PUT") issueWasUpdated = true;
    },
  }) });
  await connectJira(baseUrl);
  const { response } = await request(baseUrl, "/api/jira/issues/SD-7", {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: JSON.stringify({ description: "Changed" }),
  });

  assert.equal(response.status, 403);
  assert.equal(issueWasUpdated, false);
});

test("does not edit an issue while Jira is turned off", async () => {
  let issueWasUpdated = false;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.includes("/rest/api/3/issue/") && init.method === "PUT") issueWasUpdated = true;
    },
  }) });
  await connectJira(baseUrl);
  const headers = { "Content-Type": "application/json" };
  await request(baseUrl, "/api/jira/connection/enabled", { method: "POST", headers, body: JSON.stringify({ enabled: false }) });
  const { response } = await request(baseUrl, "/api/jira/issues/SD-7", { method: "POST", headers, body: JSON.stringify({ description: "Changed" }) });

  assert.equal(response.status, 403);
  assert.equal(issueWasUpdated, false);
});

function post(baseUrl: string, path: string, body: unknown) {
  return request(baseUrl, path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

const jiraError = (status: number, message: string) => Response.json({ errorMessages: [message], errors: {} }, { status });

test("passes Jira's refusal of an edit on as a refusal, in Jira's words", async () => {
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ init }) => init.method === "PUT" ? jiraError(400, "Field 'description' cannot be set.") : undefined,
  }) });
  await connectJira(baseUrl);
  const { response, body } = await post(baseUrl, "/api/jira/issues/SD-7", { description: "New" });

  assert.equal(response.status, 400);
  assert.equal(body.error, "Field 'description' cannot be set.");
});

test("reports a Jira failure while editing as a failure, not a refusal", async () => {
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ init }) => init.method === "PUT" ? jiraError(503, "Service unavailable") : undefined,
  }) });
  await connectJira(baseUrl);
  const { response } = await post(baseUrl, "/api/jira/issues/SD-7", { description: "New" });

  assert.equal(response.status, 502);
});

test("reports an edit as failed, not refused, when Jira cannot be reached", async () => {
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ init }) => {
      if (init.method === "PUT") throw new TypeError("fetch failed");
      return undefined;
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await post(baseUrl, "/api/jira/issues/SD-7", { description: "New" });

  assert.equal(response.status, 502);
  assert.match(body.error, /could not be reached/);
});

test("reports a Jira failure while creating an issue as a failure, not a refusal", async () => {
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url, init }) => url.pathname.endsWith("/rest/api/3/issue") && init.method === "POST" ? jiraError(500, "Internal error") : undefined,
  }) });
  await connectJira(baseUrl);
  const { response } = await post(baseUrl, "/api/jira/issues/create", { projectKey: "SD", summary: "New", description: "" });

  assert.equal(response.status, 502);
});

test("does not send Jira a request for something that is not an issue key", async () => {
  const sent: string[] = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({ onRequest: ({ url }) => sent.push(url.pathname) }) });
  await connectJira(baseUrl);
  const before = sent.length;

  for (const key of ["SD-7%2F..%2F..%2Fmyself", "SD", "%E0%A4%A"]) {
    const { response } = await request(baseUrl, `/api/jira/issues/${key}/transitions`);
    assert.equal(response.status, 400);
  }
  assert.equal((await post(baseUrl, "/api/jira/issues/SD-7%3Fx", { description: "x" })).response.status, 400);
  assert.equal(sent.length, before);
});

test("refuses an issue reached by a link to another Jira site without asking Jira, and takes one on the connected site", async () => {
  const sent: string[] = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({ onRequest: ({ url }) => sent.push(url.pathname) }) });
  await connectJira(baseUrl);
  const before = sent.length;
  const other = "?site=othercompany.atlassian.net";

  for (const { response, body } of [
    await request(baseUrl, `/api/jira/issues/SD-7${other}`),
    await request(baseUrl, `/api/jira/issues/SD-7/transitions${other}`),
    await post(baseUrl, `/api/jira/issues/SD-7${other}`, { description: "Changed" }),
    await post(baseUrl, `/api/jira/issues/SD-7/comments${other}`, { body: "Hi" }),
  ]) {
    assert.equal(response.status, 400);
    assert.equal(body.error, "That link is to an issue on othercompany.atlassian.net, but Jira is connected to example.atlassian.net, so nothing was asked of Jira. Use an issue on example.atlassian.net, by its key or its link.");
  }
  assert.deepEqual(sent.slice(before), []);
  assert.equal((await post(baseUrl, "/api/jira/issues/SD-7?site=example.atlassian.net", { description: "Changed" })).response.status, 200);
});

const searchPath = (jql: string) => `/api/jira/search?${new URLSearchParams({ jql })}`;

test("searches Jira with the JQL given and maps each issue", async () => {
  const searches: Array<Record<string, unknown>> = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.endsWith("/search/jql")) searches.push({ method: init.method, ...JSON.parse(String(init.body)) });
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, searchPath('text ~ "login" AND sprint in openSprints()'));

  assert.equal(response.status, 200);
  assert.equal(searches.length, 1);
  assert.equal(searches[0].method, "POST");
  assert.equal(searches[0].jql, 'text ~ "login" AND sprint in openSprints()');
  assert.equal(searches[0].maxResults, 100);
  assert.equal((searches[0].fields as string[]).includes("description"), false);
  assert.equal(body.more, false);
  assert.deepEqual(
    { key: body.issues[0].key, assignee: body.issues[0].assignee, priority: body.issues[0].priority, sprints: body.issues[0].sprints, url: body.issues[0].url },
    { key: "SD-7", assignee: { accountId: "acc-sam", displayName: "Sam" }, priority: "High", sprints: ["Sprint 4"], url: "https://example.atlassian.net/browse/SD-7" },
  );
  assert.equal("description" in body.issues[0], false);
});

test("stops a Jira search at 100 issues and says there are more", async () => {
  const asked: number[] = [];
  const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ key: `SD-${from + i}`, fields: { summary: "Issue" } }));
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url, init }) => {
      if (!url.pathname.endsWith("/search/jql")) return undefined;
      const body = JSON.parse(String(init.body));
      asked.push(body.maxResults);
      return Response.json(body.nextPageToken ? { issues: page(61, 40), nextPageToken: "p3" } : { issues: page(1, 60), nextPageToken: "p2" });
    },
  }) });
  await connectJira(baseUrl);
  const { body } = await request(baseUrl, searchPath("project = SD"));

  assert.deepEqual(asked, [100, 40]);
  assert.equal(body.issues.length, 100);
  assert.equal(body.issues[99].key, "SD-100");
  assert.equal(body.more, true);
});

test("gives Jira's own words for a JQL query it cannot run", async () => {
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url }) => url.pathname.endsWith("/search/jql") ? jiraError(400, "Error in the JQL Query: Expecting operator but got 'lgin'. (line 1, character 6)") : undefined,
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, searchPath("text lgin"));

  assert.equal(response.status, 400);
  assert.equal(body.error, "Error in the JQL Query: Expecting operator but got 'lgin'. (line 1, character 6)");
});

test("answers a failed Jira search with 502, and an expired sign-in with 401", async () => {
  let status = 500;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url }) => url.pathname.endsWith("/search/jql") ? jiraError(status, "Jira broke") : undefined,
  }) });
  await connectJira(baseUrl);

  assert.equal((await request(baseUrl, searchPath("project = SD"))).response.status, 502);
  status = 401;
  const { response, body } = await request(baseUrl, searchPath("project = SD"));
  assert.equal(response.status, 401);
  assert.match(body.error, /Reconnect Jira/);
});

test("does not send Jira an empty or overlong JQL query", async () => {
  let searched = false;
  const baseUrl = await startServer({ fetch: createJiraFetch({ onRequest: ({ url }) => { searched ||= url.pathname.endsWith("/search/jql"); } }) });
  await connectJira(baseUrl);

  assert.equal((await request(baseUrl, "/api/jira/search")).response.status, 400);
  assert.equal((await request(baseUrl, searchPath("   "))).response.status, 400);
  assert.equal((await request(baseUrl, searchPath("x".repeat(5001)))).response.status, 400);
  assert.equal(searched, false);
});

const adf = (line: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: line }] }] });

// Jira's answers for reading SD-7 whole: the issue, then its comments newest first.
function readIssueAnswer(seen: URL[] = []) {
  return ({ url, init }: { url: URL; init: RequestInit }) => {
    if (init.method !== undefined && init.method !== "GET") return undefined;
    if (url.pathname.endsWith("/rest/api/3/issue/SD-7")) {
      seen.push(url);
      const { key, fields } = exampleIssue();
      return Response.json({ key, fields: {
        ...fields,
        issuelinks: [
          { type: { inward: "is blocked by", outward: "blocks" }, outwardIssue: { key: "SD-9", fields: { summary: "Ship it", status: { name: "To Do" } } } },
          { type: { inward: "is blocked by", outward: "blocks" }, inwardIssue: { key: "SD-3", fields: { summary: "Design", status: { name: "Done" } } } },
        ],
        subtasks: [{ key: "SD-8", fields: { summary: "Write tests", status: { name: "In Progress" } } }],
        attachment: [{ filename: "trace.log", size: 2048, content: "https://example.atlassian.net/secure/attachment/1" }],
      } });
    }
    if (url.pathname.endsWith("/rest/api/3/issue/SD-7/comment")) {
      seen.push(url);
      return Response.json({ total: 140, comments: [
        { id: "202", author: { displayName: "Sam" }, created: "2026-12-02T10:00:00.000+0000", body: adf("Second") },
        { id: "201", author: { displayName: "Riley" }, created: "2026-12-01T10:00:00.000+0000", body: adf("First") },
      ] });
    }
    return undefined;
  };
}

test("reads one Jira issue whole by its key", async () => {
  const seen: URL[] = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({ answer: readIssueAnswer(seen) }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues/SD-7");

  assert.equal(response.status, 200);
  const [issueUrl, commentUrl] = seen;
  assert.match(issueUrl.searchParams.get("fields") ?? "", /^summary,.*,description,issuelinks,subtasks,attachment$/);
  assert.equal(commentUrl.searchParams.get("maxResults"), "100");
  assert.equal(commentUrl.searchParams.get("orderBy"), "-created");
  assert.equal(body.issue.key, "SD-7");
  assert.equal(body.issue.description, "Details");
  assert.equal(body.issue.priority, "High");
  assert.deepEqual(body.issue.comments, [
    { id: "201", author: "Riley", created: "2026-12-01T10:00:00.000+0000", text: "First" },
    { id: "202", author: "Sam", created: "2026-12-02T10:00:00.000+0000", text: "Second" },
  ]);
  assert.equal(body.issue.commentCount, 140);
  assert.deepEqual(body.issue.links, [
    { relation: "blocks", key: "SD-9", summary: "Ship it", status: "To Do" },
    { relation: "is blocked by", key: "SD-3", summary: "Design", status: "Done" },
  ]);
  assert.deepEqual(body.issue.subtasks, [{ key: "SD-8", summary: "Write tests", status: "In Progress" }]);
  assert.deepEqual(body.issue.attachments, [{ filename: "trace.log", size: 2048 }]);
});

test("passes on Jira's 404 for an issue that does not exist or cannot be seen", async () => {
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url }) => url.pathname.includes("/rest/api/3/issue/SD-404") ? jiraError(404, "Issue does not exist or you do not have permission to see it.") : undefined,
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/issues/SD-404");

  assert.equal(response.status, 404);
  assert.equal(body.error, "Issue does not exist or you do not have permission to see it.");
});

test("answers 502 when Jira fails to give an issue's comments", async () => {
  const issueAnswer = readIssueAnswer();
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: (request) => request.url.pathname.endsWith("/comment") ? jiraError(500, "Oops") : issueAnswer(request),
  }) });
  await connectJira(baseUrl);

  assert.equal((await request(baseUrl, "/api/jira/issues/SD-7")).response.status, 502);
});

function peopleAnswer(seen: URL[] = []) {
  return ({ url }: { url: URL }) => {
    if (url.pathname.endsWith("/rest/api/3/myself")) {
      seen.push(url);
      return Response.json({ accountId: "acc-me", displayName: "Alex", emailAddress: "me@example.com", active: true });
    }
    if (url.pathname.endsWith("/rest/api/3/user/search")) {
      seen.push(url);
      return Response.json([
        { accountId: "acc-sanyam", displayName: "Sanyam", emailAddress: "sanyam@example.com", active: true, accountType: "atlassian" },
        { accountId: "acc-old", displayName: "Sanyam (old)", active: false, accountType: "atlassian" },
        { accountId: "acc-bot", displayName: "Sanyam Bot", active: true, accountType: "app" },
      ]);
    }
    return undefined;
  };
}

test("finds Jira people by name, with their email when Jira gives it, and says who you are", async () => {
  const seen: URL[] = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({ answer: peopleAnswer(seen) }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, "/api/jira/people?query=Sanyam");

  assert.equal(response.status, 200);
  const search = seen.find((url) => url.pathname.endsWith("/user/search"));
  assert.equal(search?.searchParams.get("query"), "Sanyam");
  assert.equal(search?.searchParams.get("maxResults"), "20");
  assert.deepEqual(body, {
    you: { accountId: "acc-me", displayName: "Alex" },
    people: [
      { accountId: "acc-sanyam", displayName: "Sanyam", email: "sanyam@example.com", active: true },
      { accountId: "acc-old", displayName: "Sanyam (old)", active: false },
    ],
  });
});

test("says only who you are when no name is given", async () => {
  const seen: URL[] = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({ answer: peopleAnswer(seen) }) });
  await connectJira(baseUrl);
  const { body } = await request(baseUrl, "/api/jira/people");

  assert.deepEqual(body, { you: { accountId: "acc-me", displayName: "Alex" }, people: [] });
  assert.deepEqual(seen.map((url) => url.pathname.split("/").pop()), ["myself"]);
});

test("passes on Jira's refusal to search people, and does not send an overlong name", async () => {
  const people = peopleAnswer();
  let searched = 0;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: (request) => {
      if (!request.url.pathname.endsWith("/user/search")) return people(request);
      searched += 1;
      return jiraError(429, "Too many requests");
    },
  }) });
  await connectJira(baseUrl);
  const refused = await request(baseUrl, "/api/jira/people?query=Sam");

  assert.equal(refused.response.status, 429);
  assert.equal(refused.body.error, "Too many requests");
  assert.equal((await request(baseUrl, `/api/jira/people?query=${"a".repeat(101)}`)).response.status, 400);
  assert.equal(searched, 1);
});

test("comments on a Jira issue as plain text, a paragraph per line", async () => {
  const sent: Array<{ path: string; method?: string; body: unknown }> = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url, init }) => {
      if (!url.pathname.endsWith("/comment")) return undefined;
      sent.push({ path: url.pathname, method: init.method, body: JSON.parse(String(init.body)) });
      return Response.json({ id: "10500" }, { status: 201 });
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "Looks good.\nShipping today." });

  assert.equal(response.status, 201);
  assert.deepEqual(body, { id: "10500", url: "https://example.atlassian.net/browse/SD-7?focusedCommentId=10500" });
  assert.deepEqual(sent, [{
    path: "/ex/jira/cloud-1/rest/api/3/issue/SD-7/comment",
    method: "POST",
    body: { body: { type: "doc", version: 1, content: [
      { type: "paragraph", content: [{ type: "text", text: "Looks good." }] },
      { type: "paragraph", content: [{ type: "text", text: "Shipping today." }] },
    ] } },
  }]);
});

test("does not send Jira an empty comment, or one longer than Jira keeps", async () => {
  let commented = false;
  const baseUrl = await startServer({ fetch: createJiraFetch({ onRequest: ({ url }) => { commented ||= url.pathname.endsWith("/comment"); } }) });
  await connectJira(baseUrl);

  assert.equal((await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "  " })).response.status, 400);
  assert.equal((await post(baseUrl, "/api/jira/issues/SD-7/comments", {})).response.status, 400);
  assert.equal((await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "x".repeat(32_768) })).response.status, 400);
  assert.equal(commented, false);
});

test("tells a refused comment from one that may have been posted", async () => {
  let status = 403;
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url }) => url.pathname.endsWith("/comment") ? jiraError(status, "You do not have permission to add comments.") : undefined,
  }) });
  await connectJira(baseUrl);

  const refused = await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "Hi" });
  assert.equal(refused.response.status, 403);
  assert.equal(refused.body.error, "You do not have permission to add comments.");
  status = 504;
  assert.equal((await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "Hi" })).response.status, 502);
});

function editsSent(edits: unknown[]) {
  return createJiraFetch({
    onRequest: ({ url, init }) => {
      if (url.pathname.endsWith("/rest/api/3/issue/SD-7") && init.method === "PUT") edits.push(JSON.parse(String(init.body)));
    },
  });
}

test("changes an issue's summary, assignee, priority, labels and due date", async () => {
  const edits: unknown[] = [];
  const baseUrl = await startServer({ fetch: editsSent(edits) });
  await connectJira(baseUrl);
  const { response } = await post(baseUrl, "/api/jira/issues/SD-7", {
    summary: "  Fix login  ", assignee: "712020:abc-123", priority: "High", labels: ["auth", "urgent"], dueDate: "2026-12-20",
  });

  assert.equal(response.status, 200);
  assert.deepEqual(edits, [{ fields: {
    summary: "Fix login", assignee: { accountId: "712020:abc-123" }, priority: { name: "High" }, labels: ["auth", "urgent"], duedate: "2026-12-20",
  } }]);
});

test("unassigns an issue, clears its due date and its labels", async () => {
  const edits: unknown[] = [];
  const baseUrl = await startServer({ fetch: editsSent(edits) });
  await connectJira(baseUrl);
  const { response } = await post(baseUrl, "/api/jira/issues/SD-7", { assignee: null, dueDate: null, labels: [] });

  assert.equal(response.status, 200);
  assert.deepEqual(edits, [{ fields: { assignee: null, duedate: null, labels: [] } }]);
});

test("does not send Jira an edit with a value it cannot take", async () => {
  const edits: unknown[] = [];
  const baseUrl = await startServer({ fetch: editsSent(edits) });
  await connectJira(baseUrl);
  const invalid = [
    { summary: " " }, { summary: "x".repeat(256) }, { assignee: "../myself" }, { assignee: 7 }, { priority: "" },
    { labels: ["two words"] }, { labels: "auth" }, { dueDate: "2026-02-30" }, { dueDate: "20/12/2026" }, { description: "x".repeat(32_768) },
  ];

  for (const changes of invalid) {
    const { response } = await post(baseUrl, "/api/jira/issues/SD-7", changes);
    assert.equal(response.status, 400, JSON.stringify(changes));
  }
  assert.deepEqual(edits, []);
});

function createsSent(created: Array<{ fields: Record<string, unknown> }>) {
  return createJiraFetch({
    answer: ({ url, init }) => {
      if (!url.pathname.endsWith("/rest/api/3/issue") || init.method !== "POST") return undefined;
      created.push(JSON.parse(String(init.body)));
      return Response.json({ id: "10100", key: "SD-50" }, { status: 201 });
    },
  });
}

test("creates an issue with only the four first fields exactly as before", async () => {
  const created: Array<{ fields: Record<string, unknown> }> = [];
  const baseUrl = await startServer({ fetch: createsSent(created) });
  await connectJira(baseUrl);
  const { response, body } = await post(baseUrl, "/api/jira/issues/create", { projectKey: "sd", summary: "New thing", description: "Why", issueType: "Bug" });

  assert.equal(response.status, 201);
  assert.deepEqual(body, { key: "SD-50", url: "https://example.atlassian.net/browse/SD-50" });
  assert.deepEqual(created, [{ fields: { project: { key: "SD" }, summary: "New thing", description: adf("Why"), issuetype: { name: "Bug" } } }]);
});

test("creates an issue with an assignee, priority, due date, labels, story points and a parent", async () => {
  const created: Array<{ fields: Record<string, unknown> }> = [];
  const baseUrl = await startServer({ fetch: createsSent(created) });
  await connectJira(baseUrl);
  const { response } = await post(baseUrl, "/api/jira/issues/create", {
    projectKey: "SD", summary: "Child", description: "", assignee: "acc-sam", priority: " High ", dueDate: "2026-12-11", labels: ["auth"], storyPointEstimate: 3, parentKey: "SD-1",
  });

  assert.equal(response.status, 201);
  const { fields } = created[0];
  assert.deepEqual(
    { assignee: fields.assignee, priority: fields.priority, duedate: fields.duedate, labels: fields.labels, parent: fields.parent, points: fields.customfield_10016 },
    { assignee: { accountId: "acc-sam" }, priority: { name: "High" }, duedate: "2026-12-11", labels: ["auth"], parent: { key: "SD-1" }, points: 3 },
  );
});

test("does not create an issue with an extra field Jira cannot take", async () => {
  const created: Array<{ fields: Record<string, unknown> }> = [];
  const baseUrl = await startServer({ fetch: createsSent(created) });
  await connectJira(baseUrl);
  const ticket = { projectKey: "SD", summary: "New", description: "" };

  for (const extra of [{ assignee: null }, { priority: "" }, { dueDate: null }, { dueDate: "2026-02-30" }, { labels: ["a b"] }, { storyPointEstimate: 4 }, { parentKey: "SD-1/../2" }]) {
    const { response } = await post(baseUrl, "/api/jira/issues/create", { ...ticket, ...extra });
    assert.equal(response.status, 400, JSON.stringify(extra));
  }
  assert.deepEqual(created, []);
});

test("listens on loopback only", async () => {
  await startServer();
  assert.equal(([...servers][0].address() as { address: string }).address, "127.0.0.1");
});

test("keeps a Jira connection after the server restarts", async () => {
  await connectJira(await startServer());
  const restarted = await startServer();
  const { body } = await request(restarted, "/api/jira/connection");

  assert.equal(body.jira.connected, true);
  assert.equal(body.jira.cloudId, "cloud-1");
  assert.equal((await request(restarted, "/api/jira/issues")).response.status, 200);
});

test("answers 401 with the reconnect words when Jira refuses to refresh the sign-in, for a read and a change", async () => {
  const sentToJira: string[] = [];
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: ({ url, init }) => {
      if (url.hostname === "api.atlassian.com" && url.pathname.includes("/rest/api/3/")) sentToJira.push(url.pathname);
      if (url.hostname !== "auth.atlassian.com") return undefined;
      // The first sign-in gives a token that has already run out; refreshing it is refused.
      return String(init.body).includes("refresh_token") ? Response.json({ error: "invalid_grant" }, { status: 403 }) : Response.json({ access_token: "old", refresh_token: "r", expires_in: 0 });
    },
  }) });
  await connectJira(baseUrl);

  for (const { response, body } of [await request(baseUrl, searchPath("project = SD")), await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "On it" })]) {
    assert.equal(response.status, 401);
    assert.equal(body.error, "Jira authorization expired. Reconnect Jira.");
  }
  assert.deepEqual(sentToJira, []);
});

test("answers 424, sending Jira nothing, when the sign-in cannot be refreshed for a change, whether Atlassian fails or cannot be reached", async () => {
  for (const refreshed of [() => Response.json({ error: "server_error" }, { status: 500 }), () => { throw new TypeError("fetch failed"); }]) {
    const sentToJira: string[] = [];
    const baseUrl = await startServer({ fetch: createJiraFetch({
      answer: ({ url, init }) => {
        if (url.hostname === "api.atlassian.com" && url.pathname.includes("/rest/api/3/")) sentToJira.push(url.pathname);
        if (url.hostname !== "auth.atlassian.com") return undefined;
        // The first sign-in gives a token that has already run out; refreshing it then fails.
        return String(init.body).includes("refresh_token") ? refreshed() : Response.json({ access_token: "old", refresh_token: "r", expires_in: 0 });
      },
    }) });
    await connectJira(baseUrl);

    for (const { response, body } of [
      await post(baseUrl, "/api/jira/issues/SD-7/comments", { body: "On it" }),
      await post(baseUrl, "/api/jira/issues/SD-7", { transitionId: "31" }),
      await post(baseUrl, "/api/jira/issues/create", { projectKey: "SD", summary: "New", description: "" }),
    ]) {
      assert.equal(response.status, 424);
      assert.equal(body.error, "Jira could not refresh the sign-in. Try again.");
    }
    assert.deepEqual(sentToJira, []);
  }
});

const apiRead = (path: string) => `/api/jira/api?${new URLSearchParams({ path })}`;

test("reads a path in Jira's API as the person, with a GET, and passes Jira's JSON back", async () => {
  const seen: Array<{ url: URL; init: RequestInit }> = [];
  const changelog = { values: [{ id: "1", author: { displayName: "Dana" }, items: [{ field: "status", fromString: "To Do", toString: "Done" }] }], isLast: true };
  const baseUrl = await startServer({ fetch: createJiraFetch({
    answer: (request) => {
      if (!request.url.pathname.endsWith("/changelog")) return undefined;
      seen.push(request);
      return Response.json(changelog);
    },
  }) });
  await connectJira(baseUrl);
  const { response, body } = await request(baseUrl, apiRead("/rest/api/3/issue/SD-7/changelog?maxResults=20"));

  assert.equal(response.status, 200);
  assert.deepEqual(body, { answer: changelog });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url.href, "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/SD-7/changelog?maxResults=20");
  assert.equal(seen[0].init.method ?? "GET", "GET");
  assert.equal(seen[0].init.body, undefined);
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, "Bearer test-access");
});

test("refuses a path outside Jira's API, or one that records a view, without asking Jira", async () => {
  let asked = 0;
  const baseUrl = await startServer({ fetch: createJiraFetch({ onRequest: ({ url }) => { if (url.pathname.startsWith("/ex/jira/")) asked += 1; } }) });
  await connectJira(baseUrl);
  asked = 0;
  const refused: Array<[string, RegExp]> = [
    ["https://evil.example/rest/api/3/myself", /not a full address/],
    ["/rest/api/3/../../wiki/api", /must not contain \.\./],
    ["/rest/api/3/%2e%2e/%2e%2e/wiki", /must not contain \.\./],
    ["/wiki/rest/api/space", /Only paths under \/rest\/api\/3\/ or \/rest\/agile\/1\.0\//],
    ["/rest/api/2/myself", /Only paths under/],
    ["/rest/api/3/issue/SD-7?updateHistory=true", /updateHistory/],
    ["/rest/api/3/issue/SD-7?UpdateHistory=true", /updateHistory/],
  ];
  for (const [path, error] of refused) {
    const { response, body } = await request(baseUrl, apiRead(path));
    assert.equal(response.status, 400, path);
    assert.match(body.error, error, path);
  }
  assert.equal((await request(baseUrl, "/api/jira/api")).response.status, 400);
  assert.equal(asked, 0);
});

test("a read Jira refuses comes back in Jira's words; an expired sign-in is 401 and a failure 502", async () => {
  let answer = jiraError(404, "Issue does not exist or you do not have permission to see it.");
  const baseUrl = await startServer({ fetch: createJiraFetch({ answer: ({ url }) => (url.pathname.endsWith("/rest/agile/1.0/board") ? answer : undefined) }) });
  await connectJira(baseUrl);
  const read = () => request(baseUrl, apiRead("/rest/agile/1.0/board"));

  assert.deepEqual(await read().then(({ response, body }) => [response.status, body.error]), [404, "Issue does not exist or you do not have permission to see it."]);
  answer = jiraError(401, "Unauthorized");
  assert.equal((await read()).response.status, 401);
  answer = jiraError(500, "Jira broke");
  assert.equal((await read()).response.status, 502);
});

test("a read whose answer is not JSON, or is over 1 MB, is not passed on", async () => {
  let answer = new Response("<html>", { headers: { "content-type": "text/html" } });
  const baseUrl = await startServer({ fetch: createJiraFetch({ answer: ({ url }) => (url.pathname.endsWith("/rest/api/3/attachment/content/1") ? answer : undefined) }) });
  await connectJira(baseUrl);
  const read = () => request(baseUrl, apiRead("/rest/api/3/attachment/content/1"));

  assert.deepEqual(await read().then(({ response, body }) => [response.status, body.error]), [502, "Jira answered with something other than JSON (text/html), which cannot be passed on: ask for a JSON resource."]);
  answer = Response.json({ big: "x".repeat(1024 * 1024) });
  assert.deepEqual(await read().then(({ response, body }) => [response.status, body.error]), [502, "Jira's answer is over 1 MB, too large to pass on: ask for fewer fields or a smaller page."]);
});
