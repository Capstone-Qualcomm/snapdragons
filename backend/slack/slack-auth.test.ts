import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { createSlackAuth, type SlackConnection } from "./slack-auth.ts";

function makeResponse() { let location = ""; return { res: { writeHead(_status: number, headers?: Record<string, string>) { location = headers?.Location ?? ""; return this; }, end() { return this; } } as unknown as ServerResponse, location: () => location }; }
function connection(): SlackConnection { return { connected: false, enabled: false, connectedAt: null, userId: null, team: null, token: null }; }

test("completes Slack OAuth and stores user and team credentials", async () => {
  const slackConnection = connection();
  const auth = createSlackAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", slackConnection, fetchImpl: async () => Response.json({ ok: true, authed_user: { id: "U1", access_token: "secret-token" }, team: { id: "T1", name: "Team" } }) });
  const start = makeResponse(); auth.startAuthorization(start.res); const state = new URL(start.location()).searchParams.get("state"); assert.ok(state);
  const done = makeResponse(); await auth.handleCallback(new URL(`http://localhost/callback?state=${state}&code=code`), done.res);
  assert.equal(new URL(done.location()).searchParams.get("slack"), "connected");
  assert.equal(slackConnection.userId, "U1"); assert.equal(slackConnection.team?.name, "Team"); assert.equal(slackConnection.token?.accessToken, "secret-token");
});

test("rejects callbacks with an unknown state", async () => {
  const auth = createSlackAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", slackConnection: connection(), fetchImpl: fetch });
  const done = makeResponse(); await auth.handleCallback(new URL("http://localhost/callback?state=unknown&code=x"), done.res);
  assert.equal(new URL(done.location()).searchParams.get("slack"), "invalid_state");
});
