import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { createNotionAuth, type NotionConnection } from "./notion-auth.ts";

function connection(): NotionConnection {
  return { connected: false, enabled: false, connectedAt: null, token: null, workspaceId: null, workspaceName: null, workspaceIcon: null, botId: null, owner: null };
}

function response() {
  let location = "";
  const res = { writeHead(_status: number, headers?: Record<string, string>) { location = headers?.Location ?? ""; return this; }, end() { return this; } } as unknown as ServerResponse;
  return { res, location: () => location };
}

test("completes Notion OAuth and stores workspace credentials", async () => {
  const notionConnection = connection();
  const auth = createNotionAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", notionConnection, fetchImpl: async () => Response.json({ access_token: "access", refresh_token: "refresh", workspace_id: "w1", workspace_name: "Research" }) });
  const start = response(); auth.start(start.res);
  const state = new URL(start.location()).searchParams.get("state"); assert.ok(state);
  const done = response(); await auth.handleCallback(new URL(`http://localhost/callback?state=${state}&code=code`), done.res);
  assert.equal(new URL(done.location()).searchParams.get("notion"), "connected");
  assert.equal(notionConnection.workspaceName, "Research");
  assert.equal(await auth.getAccessToken(), "access");
});

test("rejects a callback with an unknown state", async () => {
  const auth = createNotionAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", notionConnection: connection(), fetchImpl: fetch });
  const done = response(); await auth.handleCallback(new URL("http://localhost/callback?state=unknown&code=x"), done.res);
  assert.equal(new URL(done.location()).searchParams.get("notion"), "invalid_state");
});

test("says to reconnect only when Notion refuses the refresh, and to try again when Notion fails or cannot be reached", async () => {
  const cases: Array<[typeof fetch, string]> = [
    [async () => Response.json({ error: "invalid_grant" }, { status: 400 }), "Notion authorization expired. Reconnect Notion."],
    [async () => Response.json({ error: "server_error" }, { status: 500 }), "Notion could not refresh the sign-in. Try again."],
    [async () => { throw new TypeError("fetch failed"); }, "Notion could not refresh the sign-in. Try again."],
  ];
  for (const [fetchImpl, message] of cases) {
    const notionConnection = { ...connection(), connected: true, enabled: true, token: { access_token: "old", refresh_token: "refresh" } };
    const auth = createNotionAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", notionConnection, fetchImpl });
    await assert.rejects(auth.getAccessToken(true), { message });
  }
});
