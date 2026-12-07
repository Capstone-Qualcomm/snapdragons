import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { fakeSource } from "./testing.ts";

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
  ];
  for (const [name, args, error] of cases) {
    const result = await source.run(name, args);
    assert.equal(result.ok, false, name);
    assert.match(result.text, error);
  }
  assert.deepEqual(await source.asked(), []);
});
