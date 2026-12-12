import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { fakeSource, run } from "./testing.ts";

// Each tool runs against a stand-in Notion backend that answers as the real routes do. asked gives
// what it was sent, each body read back from JSON.
function notion(status: number, answer: unknown) {
  const source = fakeSource(status, answer);
  return {
    asked: async () => (await source).seen.map(({ method, path, body }) => (body ? { method, path, body: JSON.parse(body) as Record<string, Json> } : { method, path })),
    run: async (name: string, args: Record<string, Json>) => runTool(name, args, (await source).ctx),
  };
}

const PAGE = "1f2e3d4c-5b6a-4789-8abc-def012345678";
const SOURCE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const EDITED = "2026-12-01T09:30:00.000Z";

test("notion.pages gives each page's link", async () => {
  const source = notion(200, { pages: [{ id: PAGE, title: "Roadmap", updatedAt: EDITED, url: "https://www.notion.so/Roadmap-1f2e" }] });
  assert.deepEqual(await source.run("notion.pages", {}), { ok: true, text: `1 Notion pages:\n${PAGE} | Roadmap | edited 2026-12-01 09:30 UTC | https://www.notion.so/Roadmap-1f2e` });
});

test("notion.search finds pages and databases by title, saying what each is and where", async () => {
  const source = notion(200, {
    results: [
      { id: PAGE, kind: "page", title: "Q3 planning", updatedAt: EDITED, url: "https://www.notion.so/Q3-1f2e", parent: `page ${SOURCE}` },
      { id: SOURCE, kind: "database", title: "Planning tasks", updatedAt: EDITED, url: "https://www.notion.so/tasks", parent: "workspace" },
    ],
    hasMore: false,
  });

  assert.deepEqual(await source.run("notion.search", { query: " planning & q3 " }), {
    ok: true,
    text: [
      '2 Notion pages and databases with "planning & q3" in the title:',
      `${PAGE} | page | Q3 planning | edited 2026-12-01 09:30 UTC | in page ${SOURCE} | https://www.notion.so/Q3-1f2e`,
      `${SOURCE} | database | Planning tasks | edited 2026-12-01 09:30 UTC | in workspace | https://www.notion.so/tasks`,
    ].join("\n"),
  });
  assert.deepEqual(await source.asked(), [{ method: "GET", path: "/api/notion/search?query=planning%20%26%20q3" }]);
});

test("notion.search says when nothing matched, and when Notion had more than it gave", async () => {
  assert.deepEqual(await notion(200, { results: [], hasMore: false }).run("notion.search", { query: "zebra" }), { ok: true, text: 'No Notion pages and databases with "zebra" in the title.' });
  const many = notion(200, { results: [{ id: PAGE, kind: "page", title: "A", updatedAt: EDITED, url: "", parent: "" }], hasMore: true });
  assert.equal((await many.run("notion.search", {})).text, `1 Notion pages and databases:\nThese are only the first 1; there are more: use more words to narrow it.\n${PAGE} | page | A | edited 2026-12-01 09:30 UTC`);
  assert.deepEqual(await many.asked(), [{ method: "GET", path: "/api/notion/search" }]);
});

test("notion.search gives a long list a part at a time", async () => {
  const results = Array.from({ length: 100 }, (_, index) => ({ id: PAGE, kind: "page", title: `Meeting notes ${index}`, updatedAt: EDITED, url: `https://www.notion.so/notes-${index}`, parent: "workspace" }));
  const source = notion(200, { results, hasMore: false });

  const first = await source.run("notion.search", { query: "meeting" });
  const shown = Number(/Call again with "skip": (\d+) to read on\.$/.exec(first.text)?.[1]);
  assert.ok(shown > 0 && shown < 100);
  const next = await source.run("notion.search", { query: "meeting", skip: shown });
  assert.match(next.text, new RegExp(`^100 Notion pages and databases with "meeting" in the title, from item ${shown + 1}:\\n${PAGE} \\| page \\| Meeting notes ${shown} `));
});

test("notion.page shows where the page is, its properties and its marked text", async () => {
  const source = notion(200, {
    id: PAGE,
    title: "Fix login",
    updatedAt: EDITED,
    url: "https://www.notion.so/Fix-login-1f2e",
    parent: `database ${SOURCE}`,
    properties: ["Status: Blocked", "Owner: Ada"],
    content: "## Steps\n[ ] Reproduce\nPage \"Notes\" (id c0ffee00-0000-0000-0000-000000000001)",
  });

  assert.deepEqual(await source.run("notion.page", { id: PAGE }), {
    ok: true,
    text: [
      "Fix login (edited 2026-12-01 09:30 UTC) | https://www.notion.so/Fix-login-1f2e",
      `In database ${SOURCE}`,
      "Properties:",
      "Status: Blocked",
      "Owner: Ada",
      "## Steps",
      "[ ] Reproduce",
      'Page "Notes" (id c0ffee00-0000-0000-0000-000000000001)',
    ].join("\n"),
  });
  assert.deepEqual(await notion(200, { id: PAGE, title: "Blank", updatedAt: EDITED, content: "" }).run("notion.page", { id: PAGE }), { ok: true, text: "Blank (edited 2026-12-01 09:30 UTC)\nThe page is empty." });
});

test("notion.page says plainly when the page was cut, and how to read the rest", async () => {
  const notice = (cut: string) => `This is not the whole page: ${cut}. Read the rest with notion.api, path /v1/blocks/<id>/children?page_size=100, where <id> is ${PAGE} for the page's top level or a block's id for what is inside that block; add &start_cursor= with an answer's next_cursor to go on.`;
  const page = { id: PAGE, title: "Long", updatedAt: EDITED, content: "Intro" };
  assert.equal((await notion(200, { ...page, cutAtLength: true, cutAtDepth: false }).run("notion.page", { id: PAGE })).text, `Long (edited 2026-12-01 09:30 UTC)\n${notice("its text stops at 50,000 characters")}\nIntro`);
  assert.equal((await notion(200, { ...page, cutAtLength: true, cutAtDepth: true }).run("notion.page", { id: PAGE })).text,
    `Long (edited 2026-12-01 09:30 UTC)\n${notice("its text stops at 50,000 characters, and blocks nested more than five levels deep are left out")}\nIntro`);
  assert.equal((await notion(200, { ...page, cutAtLength: false, cutAtDepth: false }).run("notion.page", { id: PAGE })).text, "Long (edited 2026-12-01 09:30 UTC)\nIntro");
});

test("notion.page takes a notion.so link, including a page opened over a database", async () => {
  const source = notion(200, { id: PAGE, title: "T", updatedAt: EDITED, content: "x" });
  await source.run("notion.page", { id: "https://www.notion.so/acme/Fix-login-1f2e3d4c5b6a47898abcdef012345678" });
  await source.run("notion.page", { id: "https://acme.notion.site/Fix-login-1F2E3D4C5B6A47898ABCDEF012345678?pvs=4" });
  await source.run("notion.page", { id: "https://www.notion.so/acme/aaaaaaaabbbbccccddddeeeeeeeeeeee?v=0123&p=1f2e3d4c5b6a47898abcdef012345678" });
  assert.deepEqual((await source.asked()).map(({ path }) => path), Array(3).fill("/api/notion/pages/1f2e3d4c5b6a47898abcdef012345678/content"));
});

test("Notion tools refuse ids and links that are not Notion's, without asking the backend", async () => {
  const source = notion(200, {});
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["notion.page", { id: "https://evil.example/Page-1f2e3d4c5b6a47898abcdef012345678" }, /Notion page id or notion\.so link/],
    ["notion.page", { id: "https://www.notion.so/acme/settings" }, /Notion page id or notion\.so link/],
    ["notion.rows", { id: "../pages" }, /Notion database id or notion\.so link/],
    ["notion.append", { id: `${PAGE}/../../connection`, text: "x" }, /Notion page id/],
    ["notion.create_page", { parent: "root", parentKind: "page", title: "T" }, /parent must be a Notion page or database id/],
    ["notion.create_page", { parent: PAGE, parentKind: "workspace", title: "T" }, /parentKind must be one of: page, database/],
    ["notion.create_page", { parent: PAGE, parentKind: "page", title: "   " }, /title must be 1 to 2,000 characters/],
    ["notion.comment", { id: PAGE, text: "x".repeat(65_537) }, /text must be at most 65,536 characters/],
  ];
  for (const [name, args, error] of cases) {
    const result = await source.run(name, args);
    assert.equal(result.ok, false, name);
    assert.match(result.text, error);
  }
  assert.deepEqual(await source.asked(), []);
});

const row = (index: number) => ({ id: `0000000${index}-0000-0000-0000-000000000000`.slice(-36), title: `Task ${index}`, updatedAt: EDITED, url: `https://www.notion.so/task-${index}`, properties: ["Status: Blocked", `Owner: Person ${index}`] });

test("notion.rows lists a database's rows with their properties", async () => {
  const source = notion(200, { id: SOURCE, title: "Tasks", url: "https://www.notion.so/tasks", rows: [row(1)], hasMore: true, otherSources: [{ id: PAGE, name: "Archive" }] });

  assert.deepEqual(await source.run("notion.rows", { id: "https://www.notion.so/acme/aaaaaaaabbbbccccddddeeeeeeeeeeee?v=0123", query: "login" }), {
    ok: true,
    text: [
      `1 rows in Notion database "Tasks" with "login" in the title; the database also holds "Archive" (id ${PAGE}):\nThese are only the most recently edited 1; there are more: give a query to narrow them.`,
      "00000001-0000-0000-0000-000000000000 | Task 1 | edited 2026-12-01 09:30 UTC | https://www.notion.so/task-1",
      "  Status: Blocked",
      "  Owner: Person 1",
    ].join("\n"),
  });
  assert.deepEqual(await source.asked(), [{ method: "GET", path: "/api/notion/databases/aaaaaaaabbbbccccddddeeeeeeeeeeee/rows?query=login" }]);
  assert.deepEqual(await notion(200, { id: SOURCE, title: "Tasks", url: "", rows: [], hasMore: false, otherSources: [] }).run("notion.rows", { id: SOURCE }), { ok: true, text: 'No rows in Notion database "Tasks".' });
});

test("notion.rows and a new row take the database from a link copied while a row was open", async () => {
  const link = "https://www.notion.so/acme/aaaaaaaabbbbccccddddeeeeeeeeeeee?v=0123&p=1f2e3d4c5b6a47898abcdef012345678";
  const rows = notion(200, { id: SOURCE, title: "Tasks", url: "", rows: [], hasMore: false, otherSources: [] });
  await rows.run("notion.rows", { id: link });
  assert.deepEqual((await rows.asked()).map(({ path }) => path), ["/api/notion/databases/aaaaaaaabbbbccccddddeeeeeeeeeeee/rows"]);
  const created = notion(201, { id: "new", url: "https://www.notion.so/new" });
  await created.run("notion.create_page", { parent: link, parentKind: "database", title: "Fix signup" });
  await created.run("notion.create_page", { parent: link, parentKind: "page", title: "Notes" });
  assert.deepEqual((await created.asked()).map(({ body }) => body?.parentId), ["aaaaaaaabbbbccccddddeeeeeeeeeeee", "1f2e3d4c5b6a47898abcdef012345678"]);
});

test("notion.rows gives a long list a part at a time", async () => {
  const source = notion(200, { id: SOURCE, title: "Tasks", url: "", rows: Array.from({ length: 100 }, (_, index) => row(index)), hasMore: false, otherSources: [] });
  const first = await source.run("notion.rows", { id: SOURCE });
  const shown = Number(/Call again with "skip": (\d+) to read on\.$/.exec(first.text)?.[1]);
  assert.ok(shown > 0 && shown < 100);
  const next = await source.run("notion.rows", { id: SOURCE, skip: shown });
  assert.match(next.text, new RegExp(`^100 rows in Notion database "Tasks", from item ${shown + 1}:\\n[0-9-]+ \\| Task ${shown} `));
});

test("notion.create_page makes a page or a row, and names its link", async () => {
  const source = notion(201, { id: "new", url: "https://www.notion.so/Retro-new" });
  assert.deepEqual(await source.run("notion.create_page", { parent: "https://www.notion.so/Team-1f2e3d4c5b6a47898abcdef012345678", parentKind: "page", title: "Retro", text: "## Went well\n- shipping" }), {
    ok: true,
    text: 'Created the Notion page "Retro": https://www.notion.so/Retro-new',
  });
  assert.deepEqual(await source.run("notion.create_page", { parent: SOURCE, parentKind: "database", title: "Fix signup" }), {
    ok: true,
    text: 'Created the Notion row "Fix signup": https://www.notion.so/Retro-new',
  });
  assert.deepEqual((await source.asked()).map((request) => request.body), [
    { parentId: "1f2e3d4c5b6a47898abcdef012345678", parentKind: "page", title: "Retro", text: "## Went well\n- shipping" },
    { parentId: SOURCE, parentKind: "database", title: "Fix signup", text: "" },
  ]);
  assert.deepEqual((await source.asked()).map(({ path }) => path), ["/api/notion/pages", "/api/notion/pages"]);
});

test("a Notion write the connection may not make is a refusal in plain words", async () => {
  const error = 'This Notion connection is not allowed to create a page there: Notion has not given it the "insert content" capability. Nothing was changed.';
  assert.deepEqual(await notion(403, { error }).run("notion.create_page", { parent: PAGE, parentKind: "page", title: "Retro" }), { ok: false, text: error });
});

test("a Notion write with no clear answer says it may have been made", async () => {
  const error = "Notion did not confirm the change, so the change may or may not have been made. Check Notion before trying again.";
  assert.deepEqual(await notion(502, { error }).run("notion.create_page", { parent: PAGE, parentKind: "page", title: "Retro" }), { ok: null, text: `Whether the Notion page "Retro" was created is unknown: check Notion. ${error}` });
  assert.deepEqual(await notion(502, { error }).run("notion.append", { id: PAGE, text: "More" }), { ok: null, text: `Whether the text was added to the Notion page is unknown: check Notion. ${error}` });
  assert.deepEqual(await notion(502, { error }).run("notion.comment", { id: PAGE, text: "Nice" }), { ok: null, text: `Whether the comment was posted on the Notion page is unknown: check Notion. ${error}` });
});

test("notion.append sends the text and names the page", async () => {
  const source = notion(200, { id: PAGE, url: "https://www.notion.so/1f2e3d4c5b6a47898abcdef012345678", added: 1 });
  assert.deepEqual(await source.run("notion.append", { id: PAGE, text: "[ ] Book the room" }), { ok: true, text: "Added the text to the end of the Notion page: https://www.notion.so/1f2e3d4c5b6a47898abcdef012345678" });
  assert.deepEqual(await source.asked(), [{ method: "POST", path: `/api/notion/pages/${PAGE}/append`, body: { text: "[ ] Book the room" } }]);
});

test("notion.comment sends the comment and names the page", async () => {
  const source = notion(201, { id: "comment-1", url: "https://www.notion.so/1f2e3d4c5b6a47898abcdef012345678" });
  assert.deepEqual(await source.run("notion.comment", { id: PAGE, text: "Looks good" }), { ok: true, text: "Commented on the Notion page: https://www.notion.so/1f2e3d4c5b6a47898abcdef012345678" });
  assert.deepEqual(await source.asked(), [{ method: "POST", path: `/api/notion/pages/${PAGE}/comments`, body: { text: "Looks good" } }]);
});

test("notion.search and notion.rows are not sent words longer than 200 characters", async () => {
  const source = notion(200, { results: [], rows: [] });
  assert.deepEqual(await source.run("notion.search", { query: "x".repeat(201) }), { ok: false, text: "query must be at most 200 characters." });
  assert.deepEqual(await source.run("notion.rows", { id: SOURCE, query: "x".repeat(201) }), { ok: false, text: "query must be at most 200 characters." });
  assert.deepEqual(await source.asked(), []);
});

test("notion.api shows a page's blocks without avatars or the request id, and Notion's refusal in its words", async () => {
  const path = "/v1/blocks/1f2e3d4c-5b6a-4789-8abc-def012345678/children?page_size=50";
  const children = { object: "list", results: [{ object: "block", id: "b1", type: "to_do", created_by: { object: "user", id: "u1" }, to_do: { rich_text: [{ type: "text", plain_text: "Ship search", annotations: { bold: false, color: "default" }, href: null }], checked: true } }], next_cursor: null, has_more: false, request_id: "r1" };
  const result = await run("notion.api", { path }, 200, { answer: children });
  assert.deepEqual(result.seen.map((seen) => seen.path), [`/api/notion/api?${new URLSearchParams({ path })}`]);
  assert.equal(result.text, "object: list\nresults:\n  - object: block\n    id: b1\n    type: to_do\n    created_by:\n      object: user\n      id: u1\n    to_do:\n      rich_text:\n        - type: text\n          plain_text: Ship search\n      checked: true\nhas_more: false");
  const refused = await run("notion.api", { path: "/v1/users" }, 403, { error: "This Notion connection is not allowed to read that. Notion said: Insufficient permissions for this endpoint." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "This Notion connection is not allowed to read that. Notion said: Insufficient permissions for this endpoint." });
});
