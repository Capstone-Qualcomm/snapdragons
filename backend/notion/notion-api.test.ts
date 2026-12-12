import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { createNotionApi, textBlocks } from "./notion-api.ts";
import { createNotionAuth } from "./notion-auth.ts";
import type { NotionConnection } from "./notion-auth.ts";

function connection(): NotionConnection {
  return {
    connected: true,
    enabled: true,
    connectedAt: "2026-01-01T00:00:00.000Z",
    token: { access_token: "old-access", refresh_token: "old-refresh" },
    workspaceId: "old-workspace-id",
    workspaceName: "Old workspace",
    workspaceIcon: null,
    botId: "old-bot",
    owner: null,
  };
}

test("a pending token refresh cannot overwrite a newly connected Notion workspace", async () => {
  const notionConnection = connection();
  let finishRefresh!: (response: Response) => void;
  let refreshStarted!: () => void;
  const started = new Promise<void>((resolve) => { refreshStarted = resolve; });
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { grant_type: string };
    if (body.grant_type === "refresh_token") {
      refreshStarted();
      return await new Promise<Response>((resolve) => { finishRefresh = resolve; });
    }
    return Response.json({
      access_token: "new-access",
      refresh_token: "new-refresh",
      workspace_id: "new-workspace-id",
      workspace_name: "New workspace",
      bot_id: "new-bot",
    });
  };
  const auth = createNotionAuth({
    clientId: "client",
    clientSecret: "secret",
    redirectUri: "http://localhost/callback",
    appUrl: "http://localhost:5173",
    fetchImpl,
    notionConnection,
  });

  const oldRefresh = auth.getAccessToken(true);
  await started;

  let redirectLocation = "";
  const response = {
    writeHead(_status: number, headers?: Record<string, string>) { redirectLocation = headers?.Location ?? ""; return this; },
    end() { return this; },
  } as unknown as ServerResponse;
  auth.start(response);
  const state = new URL(redirectLocation).searchParams.get("state");
  assert.ok(state);
  await auth.handleCallback(new URL(`http://localhost/callback?state=${state}&code=authorization-code`), response);
  const newToken = notionConnection.token;
  assert.equal(notionConnection.workspaceName, "New workspace");

  finishRefresh(Response.json({ access_token: "stale-access", refresh_token: "stale-refresh" }));
  await assert.rejects(oldRefresh, /connection changed/i);
  assert.equal(notionConnection.token, newToken);
  assert.equal(notionConnection.token?.access_token, "new-access");
  assert.equal(notionConnection.workspaceName, "New workspace");
});

test("a write whose token refresh fails is a 4xx: Notion refused the first try and the retry was never sent", async () => {
  const sent: string[] = [];
  const notionApi = createNotionApi({
    notionConnection: connection(),
    fetchImpl: async (input, init) => {
      sent.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return Response.json({ object: "error", status: 401, code: "unauthorized", message: "API token is invalid." }, { status: 401 });
    },
    getAccessToken: async (forceRefresh) => {
      if (forceRefresh) throw new Error("The Notion connection changed during token refresh. Retry the request.");
      return "old-access";
    },
  });

  await assert.rejects(notionApi.appendToPage("11111111-2222-3333-4444-555555555555", "More"), { status: 424, message: "The Notion connection changed during token refresh. Retry the request." });
  assert.deepEqual(sent, ["PATCH /v1/blocks/11111111-2222-3333-4444-555555555555/children"]);
});

test("Notion page search follows cursors and returns pages from every response", async () => {
  const notionConnection = connection();
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (bodies.length === 1) {
      return Response.json({
        results: [{
          object: "page",
          id: "page-one",
          url: "https://www.notion.so/page-one",
          last_edited_time: "2026-01-02T00:00:00.000Z",
          properties: { title: { type: "title", title: [{ plain_text: "First page" }] } },
        }],
        has_more: true,
        next_cursor: "cursor-two",
      });
    }
    return Response.json({
      results: [{
        object: "page",
        id: "page-two",
        url: "https://www.notion.so/page-two",
        last_edited_time: "2026-01-03T00:00:00.000Z",
        properties: { Name: { type: "title", title: [{ plain_text: "Second page" }] } },
      }],
      has_more: false,
    });
  };
  const api = createNotionApi({ notionConnection, fetchImpl, getAccessToken: async () => "access-token" });

  const pages = await api.getPages();

  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].start_cursor, undefined);
  assert.equal(bodies[1].start_cursor, "cursor-two");
  assert.deepEqual(pages.map(({ id, title }) => ({ id, title })), [
    { id: "page-one", title: "First page" },
    { id: "page-two", title: "Second page" },
  ]);
});

test("plain text becomes headings, bullets, to-dos and paragraphs split at blank lines", () => {
  const blocks = textBlocks("# Plan\r\nFirst line\nsame paragraph\n\n#not a heading\n- point\n[ ] task\n\n\n" + "y".repeat(2_001));
  const shown = blocks.map((block) => {
    const value = block[block.type] as { rich_text: Array<{ text: { content: string } }> };
    return [block.type, value.rich_text.map((piece) => piece.text.content.length > 100 ? piece.text.content.length : piece.text.content)];
  });
  assert.deepEqual(shown, [
    ["heading_1", ["Plan"]],
    ["paragraph", ["First line\nsame paragraph"]],
    ["paragraph", ["#not a heading"]],
    ["bulleted_list_item", ["point"]],
    ["to_do", ["task"]],
    ["paragraph", [2_000, "y"]],
  ]);
});

test("long text is not split in the middle of an emoji", () => {
  const text = "a".repeat(1_999) + "😀" + "b";
  const [block] = textBlocks(text);
  const pieces = (block.paragraph as { rich_text: Array<{ text: { content: string } }> }).rich_text.map((piece) => piece.text.content);
  // isWellFormed is in Node 24 but not in this package's ES2022 types.
  assert.deepEqual(pieces.map((piece) => (piece as unknown as { isWellFormed(): boolean }).isWellFormed()), [true, true]);
  assert.equal(pieces.join(""), text);
});
