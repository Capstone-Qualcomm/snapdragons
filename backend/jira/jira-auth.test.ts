import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { createJiraAuth, type JiraConnection } from "./jira-auth.ts";

function response() { let location = ""; return { res: { writeHead(_status: number, headers?: Record<string, string>) { location = headers?.Location ?? ""; return this; }, end() { return this; } } as unknown as ServerResponse, location: () => location }; }
function connection(): JiraConnection { return { connected: false, enabled: false, connectedAt: null, cloudId: null, sites: [], token: null }; }

test("starts OAuth, exchanges code, and selects the accessible Jira site", async () => {
  const jiraConnection = connection();
  const auth = createJiraAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", scopes: "read:jira-work", fetchImpl: async (input) => String(input).endsWith("/oauth/token") ? Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }) : Response.json([{ id: "cloud-1", name: "Workspace", url: "https://example.atlassian.net" }]), jiraConnection });
  const started = response(); auth.start(started.res);
  const state = new URL(started.location()).searchParams.get("state"); assert.ok(state);
  const completed = response(); await auth.handleCallback(new URL(`http://localhost/callback?state=${state}&code=code`), completed.res);
  assert.equal(new URL(completed.location()).searchParams.get("jira"), "connected");
  assert.equal(jiraConnection.cloudId, "cloud-1");
  assert.equal(await auth.getAccessToken(), "access");
});

test("rejects an unknown OAuth state and refreshes expired credentials", async () => {
  const jiraConnection = connection(); let refreshes = 0;
  const auth = createJiraAuth({ clientId: "client", clientSecret: "secret", redirectUri: "http://localhost/callback", appUrl: "http://localhost:5173", scopes: "read:jira-work", fetchImpl: async () => { refreshes++; return Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }); }, jiraConnection });
  const invalid = response(); await auth.handleCallback(new URL("http://localhost/callback?state=bad&code=x"), invalid.res);
  assert.equal(new URL(invalid.location()).searchParams.get("jira"), "invalid_state");
  Object.assign(jiraConnection, { connected: true, token: { access_token: "old", refresh_token: "refresh" }, tokenExpiresAt: 0 });
  assert.equal(await auth.getAccessToken(), "new"); assert.equal(refreshes, 1); assert.equal(jiraConnection.token?.refresh_token, "rotated");
});
