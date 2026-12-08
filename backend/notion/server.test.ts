import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { after, afterEach, test } from "node:test";
import { createNotionServer } from "./server.ts";

const dataDir = mkdtempSync(join(tmpdir(), "snapdragons-notion-"));
process.env.DATA_DIR = dataDir;
// Send the session cookie and the app's Origin like a browser, so one test is one browser.
let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { Origin: "http://localhost:5173", ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}
const servers = new Set<Server>();
async function startServer(fetchImpl: typeof fetch = async () => { throw new Error("Unexpected Notion request"); }) {
  const server = createNotionServer({ port: 0, clientId: "client", clientSecret: "secret", appUrl: "http://localhost:5173/snapdragons", fetch: fetchImpl });
  servers.add(server); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await Promise.all([...servers].map((server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
  servers.clear(); cookie = "";
});
after(() => rmSync(dataDir, { recursive: true, force: true }));

type Sent = { method: string; path: string; body?: Record<string, unknown> };

// A server connected to a fake Notion that answers every API call with notion(...) and keeps
// what was sent, apart from the sign-in.
async function connected(notion: (request: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const base = await startServer(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/oauth/token") return Response.json({ access_token: "token", refresh_token: "refresh", workspace_id: "w1", workspace_name: "Research" });
    const request = { method: init?.method ?? "GET", path: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined };
    sent.push(request);
    return notion(request);
  });
  const start = await fetch(base + "/auth/notion/start", { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  await fetch(base + `/auth/notion/callback?state=${state}&code=test`, { redirect: "manual" });
  return { base, sent };
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const refusal = (status: number, code: string, message: string) => Response.json({ object: "error", status, code, message }, { status });
const answer = async (response: Response) => ({ status: response.status, body: await response.json() as Record<string, unknown> });

const PAGE = "11111111-2222-3333-4444-555555555555";
const SOURCE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DATABASE = "99999999-8888-7777-6666-555555555555";
const text = (content: string, href: string | null = null) => ({ plain_text: content, href });
const title = (content: string) => ({ Name: { id: "title", type: "title", title: [text(content)] } });

test("redirects Notion OAuth start to authorization with a state", async () => {
  const base = await startServer();
  const response = await fetch(base + "/auth/notion/start", { redirect: "manual" });
  const location = new URL(response.headers.get("location")!);
  assert.equal(location.origin + location.pathname, "https://api.notion.com/v1/oauth/authorize");
  assert.ok(location.searchParams.get("state"));
  assert.equal(location.searchParams.get("client_id"), "client");
});

test("keeps page text out of the page list", async () => {
  const { base } = await connected(({ path }) => {
    if (path.startsWith("/v1/search")) return Response.json({ results: [{ object: "page", id: PAGE, url: "https://notion.so/p1", last_edited_time: "2026-01-01", properties: title("Notes") }] });
    if (path.startsWith(`/v1/pages/${PAGE}`)) return Response.json({ id: PAGE, url: "https://notion.so/p1", properties: title("Notes") });
    return Response.json({ results: [{ type: "paragraph", paragraph: { rich_text: [text("Private page text")] } }] });
  });
  const listing = await (await fetch(base + "/api/notion/pages")).json() as { pages: Array<Record<string, unknown>> };
  assert.equal(listing.pages[0].title, "Notes");
  assert.equal(JSON.stringify(listing).includes("Private page text"), false);
  const content = await (await fetch(base + `/api/notion/pages/${PAGE}/content`)).json() as { content: string };
  assert.equal(content.content, "Private page text");
});

test("reads a page with its properties, marked blocks and child pages, without searching first", async () => {
  const { base, sent } = await connected(({ path }) => {
    if (path === `/v1/pages/${PAGE}`) {
      return Response.json({
        id: PAGE,
        url: "https://www.notion.so/Launch-111",
        last_edited_time: "2026-02-01T10:00:00.000Z",
        parent: { type: "data_source_id", data_source_id: SOURCE, database_id: DATABASE },
        properties: {
          ...title("Launch"),
          Status: { type: "status", status: { name: "Blocked" } },
          Owner: { type: "people", people: [{ object: "user", id: "u1", name: "Ada" }, { object: "user", id: "u2" }] },
          Due: { type: "date", date: { start: "2026-03-01", end: null } },
          Tags: { type: "multi_select", multi_select: [{ name: "web" }, { name: "q1" }] },
          Shipped: { type: "checkbox", checkbox: false },
          Blocks: { type: "relation", relation: [{ id: "r1" }], has_more: true },
          Score: { type: "formula", formula: { type: "number", number: 7 } },
          Notes: { type: "rich_text", rich_text: [] },
        },
      });
    }
    if (path.startsWith(`/v1/blocks/${PAGE}/children`)) {
      return Response.json({
        results: [
          { type: "heading_2", heading_2: { rich_text: [text("Plan")] } },
          { type: "paragraph", paragraph: { rich_text: [text("See "), text("the spec", "https://example.com/spec")] } },
          { type: "numbered_list_item", numbered_list_item: { rich_text: [text("Design")] } },
          { type: "numbered_list_item", numbered_list_item: { rich_text: [text("Build")] } },
          { id: "toggle-1", type: "toggle", has_children: true, toggle: { rich_text: [text("Details")] } },
          { type: "to_do", to_do: { rich_text: [text("Write tests")], checked: true } },
          { id: "c0ffee00-0000-0000-0000-000000000001", type: "child_page", has_children: true, child_page: { title: "Retro" } },
          { id: "c0ffee00-0000-0000-0000-000000000002", type: "child_database", child_database: { title: "Tasks" } },
        ],
      });
    }
    if (path.startsWith("/v1/blocks/toggle-1/children")) return Response.json({ results: [{ type: "bulleted_list_item", bulleted_list_item: { rich_text: [text("Nested point")] } }] });
    throw new Error(`Unexpected Notion request: ${path}`);
  });

  const { status, body } = await answer(await fetch(base + `/api/notion/pages/${PAGE.replace(/-/g, "")}/content`));

  assert.equal(status, 200);
  assert.deepEqual(sent.map(({ method, path }) => `${method} ${path.split("?")[0]}`), [
    `GET /v1/pages/${PAGE}`,
    `GET /v1/blocks/${PAGE}/children`,
    "GET /v1/blocks/toggle-1/children",
  ]);
  assert.deepEqual(body, {
    id: PAGE,
    title: "Launch",
    updatedAt: "2026-02-01T10:00:00.000Z",
    url: "https://www.notion.so/Launch-111",
    parent: `database ${SOURCE}`,
    properties: ["Status: Blocked", "Owner: Ada, u2", "Due: 2026-03-01", "Tags: web, q1", "Shipped: no", "Blocks: r1, and more", "Score: 7"],
    content: [
      "## Plan",
      "See the spec (https://example.com/spec)",
      "1. Design",
      "2. Build",
      "Details",
      "  - Nested point",
      "[x] Write tests",
      'Page "Retro" (id c0ffee00-0000-0000-0000-000000000001)',
      'Database "Tasks" (id c0ffee00-0000-0000-0000-000000000002)',
    ].join("\n"),
    cutAtLength: false,
    cutAtDepth: false,
  });
});

test("follows a page's block cursors and stops at 50,000 characters", async () => {
  const line = "x".repeat(999);
  const { base, sent } = await connected(({ path }) => {
    if (path.startsWith("/v1/pages/")) return Response.json({ id: PAGE, properties: title("Long") });
    const cursor = new URL(path, "https://api.notion.com").searchParams.get("start_cursor");
    const next = Number(cursor ?? 0) + 1;
    return Response.json({ results: Array.from({ length: 10 }, () => ({ type: "paragraph", paragraph: { rich_text: [text(line)] } })), has_more: true, next_cursor: String(next) });
  });

  const { body } = await answer(await fetch(base + `/api/notion/pages/${PAGE}/content`));

  assert.equal((body.content as string).length, 50_000 - 1);
  assert.deepEqual([body.cutAtLength, body.cutAtDepth], [true, false]);
  assert.equal(sent.length, 1 + 5);
  assert.equal(new URL(sent[2].path, "https://api.notion.com").searchParams.get("start_cursor"), "1");
});

test("says when blocks nested past five levels were left out", async () => {
  const { base } = await connected(({ path }) => {
    if (path.startsWith("/v1/pages/")) return Response.json({ id: PAGE, properties: title("Deep") });
    const parent = /^\/v1\/blocks\/([^/]+)\/children/.exec(path)![1];
    const depth = parent === PAGE ? 0 : Number(parent.slice("level-".length));
    return Response.json({ results: [{ id: `level-${depth + 1}`, type: "toggle", has_children: true, toggle: { rich_text: [text(`Level ${depth}`)] } }] });
  });

  const { body } = await answer(await fetch(base + `/api/notion/pages/${PAGE}/content`));

  assert.equal((body.content as string).split("\n").length, 6);
  assert.deepEqual([body.cutAtLength, body.cutAtDepth], [false, true]);
});

test("refuses a page id that is not a Notion id without asking Notion", async () => {
  const { base, sent } = await connected(() => Response.json({}));
  const { status, body } = await answer(await fetch(base + "/api/notion/pages/users%2Fme/content"));
  assert.equal(status, 400);
  assert.equal(body.error, "id must be a Notion id.");
  assert.equal(sent.length, 0);
});

test("passes on Notion's refusal of a page that is not shared", async () => {
  const { base } = await connected(() => refusal(404, "object_not_found", "Could not find page. Make sure it is shared with your integration."));
  const { status, body } = await answer(await fetch(base + `/api/notion/pages/${PAGE}/content`));
  assert.equal(status, 404);
  assert.equal(body.error, "Notion refused to read this page. Notion said: Could not find page. Make sure it is shared with your integration.");
});

test("read failures: reconnect, busy, not allowed, Notion down, and unreachable", async () => {
  const cases: Array<[() => Response, number, string]> = [
    [() => refusal(401, "unauthorized", "API token is invalid."), 401, "Notion authorization expired. Reconnect Notion."],
    [() => refusal(429, "rate_limited", "Slow down."), 429, "Notion is busy. Wait a moment and try again."],
    [() => refusal(403, "restricted_resource", "No access."), 403, "This Notion connection is not allowed to read this page. Notion said: No access."],
    [() => refusal(500, "internal_server_error", "Oops."), 502, "Notion could not read this page (500). Notion said: Oops."],
    [() => { throw new TypeError("fetch failed"); }, 502, "Notion could not be reached to read this page."],
  ];
  for (const [notion, status, error] of cases) {
    const { base } = await connected(notion);
    assert.deepEqual(await answer(await fetch(base + `/api/notion/pages/${PAGE}/content`)), { status, body: { error } });
  }
});

test("searches page and database titles with the person's words", async () => {
  const { base, sent } = await connected(() => Response.json({
    results: [
      { object: "page", id: PAGE, url: "https://www.notion.so/p", last_edited_time: "2026-02-01", parent: { type: "page_id", page_id: "parent-page" }, properties: title("Roadmap notes") },
      { object: "data_source", id: SOURCE, url: "https://www.notion.so/d", last_edited_time: "2026-01-01", title: [text("Roadmap")], database_parent: { type: "workspace", workspace: true } },
      { object: "page", id: "trashed", in_trash: true, properties: title("Old roadmap") },
    ],
    has_more: true,
  }));

  const { status, body } = await answer(await fetch(base + "/api/notion/search?query=%20roadmap%20"));

  assert.equal(status, 200);
  assert.deepEqual(sent, [{ method: "POST", path: "/v1/search?filter_properties=title", body: { page_size: 100, query: "roadmap" } }]);
  assert.deepEqual(body, {
    results: [
      { id: PAGE, kind: "page", title: "Roadmap notes", updatedAt: "2026-02-01", url: "https://www.notion.so/p", parent: "page parent-page" },
      { id: SOURCE, kind: "database", title: "Roadmap", updatedAt: "2026-01-01", url: "https://www.notion.so/d", parent: "workspace" },
    ],
    hasMore: true,
  });
});

test("search with no words lists the newest edited first, and refuses a long query", async () => {
  const { base, sent } = await connected(() => Response.json({ results: [] }));
  assert.deepEqual((await answer(await fetch(base + "/api/notion/search"))).body, { results: [], hasMore: false });
  assert.deepEqual(sent[0].body, { page_size: 100, sort: { direction: "descending", timestamp: "last_edited_time" } });

  const { status, body } = await answer(await fetch(base + `/api/notion/search?query=${"a".repeat(201)}`));
  assert.equal(status, 400);
  assert.equal(body.error, "query must be at most 200 characters.");
  assert.equal(sent.length, 1);
});

const schema = { id: SOURCE, url: "https://www.notion.so/tasks", title: [text("Tasks")], properties: { Name: { id: "title", name: "Name", type: "title" }, Status: { id: "s%3D", name: "Status", type: "status" } } };
const row = (id: string, name: string, status: string) => ({ object: "page", id, url: `https://www.notion.so/${id}`, last_edited_time: "2026-02-01", properties: { ...title(name), Status: { type: "status", status: { name: status } } } });

test("lists a database's rows newest first, filtered on the title", async () => {
  const { base, sent } = await connected(({ path }) => {
    if (path === `/v1/data_sources/${SOURCE}`) return Response.json(schema);
    return Response.json({ results: [row("r1", "Fix login", "Blocked"), row("r2", "Fix logout", "Done")], has_more: true });
  });

  const { status, body } = await answer(await fetch(base + `/api/notion/databases/${SOURCE}/rows?query=fix`));

  assert.equal(status, 200);
  assert.deepEqual(sent[1], {
    method: "POST",
    path: `/v1/data_sources/${SOURCE}/query`,
    body: { page_size: 100, sorts: [{ timestamp: "last_edited_time", direction: "descending" }], filter: { property: "title", title: { contains: "fix" } } },
  });
  assert.deepEqual(body, {
    id: SOURCE,
    title: "Tasks",
    url: "https://www.notion.so/tasks",
    rows: [
      { id: "r1", title: "Fix login", updatedAt: "2026-02-01", url: "https://www.notion.so/r1", properties: ["Status: Blocked"] },
      { id: "r2", title: "Fix logout", updatedAt: "2026-02-01", url: "https://www.notion.so/r2", properties: ["Status: Done"] },
    ],
    hasMore: true,
    otherSources: [],
  });
});

test("lists rows from a database id, as in a notion.so link, through its first data source", async () => {
  const other = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const { base, sent } = await connected(({ path }) => {
    if (path === `/v1/data_sources/${DATABASE}`) return refusal(404, "object_not_found", "Could not find data source.");
    if (path === `/v1/databases/${DATABASE}`) return Response.json({ id: DATABASE, data_sources: [{ id: SOURCE, name: "Tasks" }, { id: other, name: "Archive" }] });
    if (path === `/v1/data_sources/${SOURCE}`) return Response.json(schema);
    return Response.json({ results: [] });
  });

  const { body } = await answer(await fetch(base + `/api/notion/databases/${DATABASE}/rows`));

  assert.equal(sent.at(-1)?.path, `/v1/data_sources/${SOURCE}/query`);
  assert.equal(sent.at(-1)?.body?.filter, undefined);
  assert.deepEqual(body.otherSources, [{ id: other, name: "Archive" }]);
});

test("passes on Notion's words when an id is neither a data source nor a database", async () => {
  const { base } = await connected(({ path }) => refusal(404, "object_not_found", path.startsWith("/v1/data_sources") ? "Could not find data source." : "Could not find database."));
  const { status, body } = await answer(await fetch(base + `/api/notion/databases/${DATABASE}/rows`));
  assert.equal(status, 404);
  assert.equal(body.error, "Notion refused to read this database. Notion said: Could not find data source.");
});

test("creates a page under a page with its text as blocks", async () => {
  const { base, sent } = await connected(() => Response.json({ object: "page", id: "new-page", url: "https://www.notion.so/New-1" }));

  const { status, body } = await answer(await post(base + "/api/notion/pages", { parentId: PAGE, parentKind: "page", title: "Retro", text: "## Went well\n- shipping" }));

  assert.equal(status, 201);
  assert.deepEqual(body, { id: "new-page", url: "https://www.notion.so/New-1" });
  assert.deepEqual(sent, [{
    method: "POST",
    path: "/v1/pages",
    body: {
      parent: { type: "page_id", page_id: PAGE },
      properties: { title: { title: [{ type: "text", text: { content: "Retro" } }] } },
      children: [
        { object: "block", type: "heading_2", heading_2: { rich_text: [{ type: "text", text: { content: "Went well" } }] } },
        { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ type: "text", text: { content: "shipping" } }] } },
      ],
    },
  }]);
});

test("creates a row in a database under its title property", async () => {
  const { base, sent } = await connected(({ path }) => path === "/v1/pages"
    ? Response.json({ object: "page", id: "new-row" })
    : Response.json(schema));

  const { status, body } = await answer(await post(base + "/api/notion/pages", { parentId: SOURCE, parentKind: "database", title: "Fix signup" }));

  assert.equal(status, 201);
  assert.deepEqual(body, { id: "new-row", url: "https://www.notion.so/newrow" });
  assert.deepEqual(sent[1].body, { parent: { type: "data_source_id", data_source_id: SOURCE }, properties: { title: { title: [{ type: "text", text: { content: "Fix signup" } }] } } });
});

test("refuses a new page it cannot send, without asking Notion", async () => {
  const { base, sent } = await connected(() => Response.json({}));
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ parentId: "../users", parentKind: "page", title: "T" }, "parentId must be a Notion id."],
    [{ parentId: PAGE, parentKind: "workspace", title: "T" }, 'parentKind must be "page" or "database".'],
    [{ parentId: PAGE, parentKind: "page", title: " " }, "title must be 1 to 2,000 characters."],
    [{ parentId: PAGE, parentKind: "page", title: "T", text: 5 }, "text must be at most 65,536 characters."],
    [{ parentId: PAGE, parentKind: "page", title: "T", text: "- a\n".repeat(101) }, "That text makes 101 paragraphs, headings and list items; Notion takes at most 100 at once."],
  ];
  for (const [input, error] of cases) assert.deepEqual(await answer(await post(base + "/api/notion/pages", input)), { status: 400, body: { error } });
  assert.deepEqual(await answer(await fetch(base + "/api/notion/pages", { method: "POST", body: "not json" })), { status: 400, body: { error: "Invalid request body" } });
  assert.equal(sent.length, 0);
});

test("says plainly when the connection may not write, and when a change may or may not have been made", async () => {
  const cases: Array<[() => Response, number, string]> = [
    [() => refusal(403, "restricted_resource", "Insufficient permissions."), 403, 'This Notion connection is not allowed to create a page there: Notion has not given it the "insert content" capability. Nothing was changed. Notion said: Insufficient permissions.'],
    [() => refusal(400, "validation_error", "body.children[0] is invalid."), 400, "Notion refused to create a page there. Notion said: body.children[0] is invalid. Nothing was changed."],
    [() => refusal(503, "service_unavailable", "Try later."), 502, "Notion did not confirm that it could create a page there, so the change may or may not have been made. Check Notion before trying again. Notion said: Try later."],
    [() => { throw new TypeError("fetch failed"); }, 502, "Notion did not confirm that it could create a page there, so the change may or may not have been made. Check Notion before trying again."],
  ];
  for (const [notion, status, error] of cases) {
    const { base } = await connected(notion);
    assert.deepEqual(await answer(await post(base + "/api/notion/pages", { parentId: PAGE, parentKind: "page", title: "T" })), { status, body: { error } });
  }
});

test("a change whose sign-in cannot be refreshed says to reconnect only when Notion refuses the refresh, and sends it once", async () => {
  const cases: Array<[() => Response, number, string]> = [
    [() => Response.json({ error: "invalid_grant" }, { status: 400 }), 401, "Notion authorization expired. Reconnect Notion."],
    [() => Response.json({ error: "server_error" }, { status: 500 }), 424, "Notion could not refresh the sign-in. Try again."],
    [() => { throw new TypeError("fetch failed"); }, 424, "Notion could not refresh the sign-in. Try again."],
  ];
  for (const [refreshed, status, error] of cases) {
    const sent: string[] = [];
    const base = await startServer(async (input, init) => {
      const url = new URL(String(input));
      sent.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname !== "/v1/oauth/token") return refusal(401, "unauthorized", "API token is invalid.");
      return String(init?.body).includes("refresh_token") ? refreshed() : Response.json({ access_token: "token", refresh_token: "refresh", workspace_id: "w1" });
    });
    const start = await fetch(base + "/auth/notion/start", { redirect: "manual" });
    await fetch(base + `/auth/notion/callback?state=${new URL(start.headers.get("location")!).searchParams.get("state")}&code=test`, { redirect: "manual" });

    assert.deepEqual(await answer(await post(base + `/api/notion/pages/${PAGE}/append`, { text: "More" })), { status, body: { error } });
    assert.deepEqual(sent, ["POST /v1/oauth/token", `PATCH /v1/blocks/${PAGE}/children`, "POST /v1/oauth/token"]);
  }
});

test("adds text to the end of a page", async () => {
  const { base, sent } = await connected(() => Response.json({ object: "list", results: [] }));

  const { status, body } = await answer(await post(base + `/api/notion/pages/${PAGE}/append`, { text: "[ ] Book the room\n\nThanks all" }));

  assert.equal(status, 200);
  assert.deepEqual(body, { id: PAGE, url: "https://www.notion.so/11111111222233334444555555555555", added: 2 });
  assert.deepEqual(sent, [{
    method: "PATCH",
    path: `/v1/blocks/${PAGE}/children`,
    body: { children: [
      { object: "block", type: "to_do", to_do: { rich_text: [{ type: "text", text: { content: "Book the room" } }], checked: false } },
      { object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "Thanks all" } }] } },
    ] },
  }]);
  assert.deepEqual(await answer(await post(base + `/api/notion/pages/${PAGE}/append`, { text: "\n\n" })), { status: 400, body: { error: "text must not be empty." } });
  assert.equal(sent.length, 1);
});

test("comments on a page, and says when comments are not allowed", async () => {
  let allowed = true;
  const { base, sent } = await connected(() => allowed ? Response.json({ object: "comment", id: "comment-1" }) : refusal(403, "restricted_resource", "Insufficient permissions."));

  assert.deepEqual(await answer(await post(base + `/api/notion/pages/${PAGE}/comments`, { text: "Looks good" })), {
    status: 201,
    body: { id: "comment-1", url: "https://www.notion.so/11111111222233334444555555555555" },
  });
  assert.deepEqual(sent[0], { method: "POST", path: "/v1/comments", body: { parent: { page_id: PAGE }, rich_text: [{ type: "text", text: { content: "Looks good" } }] } });

  allowed = false;
  const { status, body } = await answer(await post(base + `/api/notion/pages/${PAGE}/comments`, { text: "Looks good" }));
  assert.equal(status, 403);
  assert.match(String(body.error), /not allowed to comment on this page: Notion has not given it the "insert comments" capability\. Nothing was changed\./);
  assert.deepEqual(await answer(await post(base + `/api/notion/pages/${PAGE}/comments`, { text: "" })), { status: 400, body: { error: "text must be 1 to 65,536 characters." } });
});

const apiRead = (path: string) => `/api/notion/api?${new URLSearchParams({ path })}`;

test("reads a path under /v1 in Notion's API with a GET and passes Notion's JSON back", async () => {
  const children = { object: "list", results: [{ object: "block", id: PAGE, type: "paragraph", paragraph: { rich_text: [text("Hello")] } }], has_more: false, next_cursor: null };
  const notion = await connected(() => Response.json(children));
  const response = await answer(await fetch(notion.base + apiRead(`/v1/blocks/${PAGE}/children?page_size=50`)));

  assert.deepEqual(response, { status: 200, body: { answer: children } });
  assert.deepEqual(notion.sent, [{ method: "GET", path: `/v1/blocks/${PAGE}/children?page_size=50`, body: undefined }]);
});

test("refuses a Notion path outside /v1, or one that could leave Notion's API, without asking Notion", async () => {
  const notion = await connected(() => Response.json({}));
  const refused: Array<[string, RegExp]> = [
    ["/v2/users", /Only paths under \/v1\//],
    ["/oauth/token", /Only paths under/],
    ["/v1/../v1/oauth/token", /must not contain \.\./],
    ["/v1/%2e%2e/oauth", /must not contain \.\./],
    ["//api.notion.com.evil.example/v1/users", /not a full address/],
    ["/v1/users#x", /must not contain #/],
  ];
  for (const [path, words] of refused) {
    const response = await answer(await fetch(notion.base + apiRead(path)));
    assert.equal(response.status, 400, path);
    assert.match(String(response.body.error), words, path);
  }
  assert.equal(notion.sent.length, 0);
});

test("Notion's refusal of a read comes back in its words; a failure is 502; a non-JSON answer is not passed on", async () => {
  let reply = () => refusal(403, "restricted_resource", "Insufficient permissions for this endpoint.");
  const notion = await connected(() => reply());
  const read = async () => answer(await fetch(notion.base + apiRead("/v1/users?page_size=20")));

  assert.deepEqual(await read(), { status: 403, body: { error: "This Notion connection is not allowed to read that. Notion said: Insufficient permissions for this endpoint." } });
  reply = () => refusal(404, "object_not_found", "Could not find block.");
  assert.deepEqual(await read(), { status: 404, body: { error: "Notion refused to read that. Notion said: Could not find block." } });
  reply = () => new Response("busy", { status: 503 });
  assert.equal((await read()).status, 502);
  reply = () => new Response("<html>", { headers: { "content-type": "text/html" } });
  assert.deepEqual(await read(), { status: 502, body: { error: "Notion answered with something other than JSON (text/html), which cannot be passed on: ask for a JSON resource." } });
});
