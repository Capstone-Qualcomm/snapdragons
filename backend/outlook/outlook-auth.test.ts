import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { createOutlookAuth, type OutlookConnection } from "./outlook-auth.ts";

function makeResponse() { let location = ""; return { res: { writeHead(_status: number, headers?: Record<string, string>) { location = headers?.Location ?? ""; return this; }, end() { return this; } } as unknown as ServerResponse, location: () => location }; }
function connection(): OutlookConnection { return { connected: false, enabled: false, connectedAt: null, user: null, token: null }; }

test("completes Microsoft OAuth and confirms the signed-in profile", async () => {
  const outlookConnection = connection();
  const auth = createOutlookAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", outlookConnection, fetchImpl: async (input) => String(input).includes("/token")
    ? Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 })
    : Response.json({ id: "u1", displayName: "Sam", mail: "sam@example.com" }) });
  const start = makeResponse(); auth.startAuthorization(start.res); const state = new URL(start.location()).searchParams.get("state"); assert.ok(state);
  const done = makeResponse(); await auth.handleCallback(new URL(`http://localhost/callback?state=${state}&code=code`), done.res);
  assert.equal(new URL(done.location()).searchParams.get("outlook"), "connected");
  assert.equal(outlookConnection.user?.name, "Sam"); assert.equal(outlookConnection.user?.email, "sam@example.com");
  assert.equal(await auth.getAccessToken(), "access");
});

test("rejects an unknown OAuth state", async () => {
  const auth = createOutlookAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", outlookConnection: connection(), fetchImpl: fetch });
  const done = makeResponse(); await auth.handleCallback(new URL("http://localhost/callback?state=unknown&code=x"), done.res);
  assert.equal(new URL(done.location()).searchParams.get("outlook"), "invalid_state");
});
