import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlackApi } from "./slack-api.ts";

test("loads and normalizes Slack mentions", async () => {
  const connection = { connected: true, enabled: true, connectedAt: null, userId: "U1", team: null, token: { accessToken: "token" } };
  const api = createSlackApi({ slackConnection: connection, fetchImpl: async (input) => new URL(String(input)).pathname.endsWith("search.messages")
    ? Response.json({ ok: true, messages: { matches: [{ user: "U2", ts: String(Date.now() / 1000), channel: { id: "C1", name: "general" }, username: "sam", text: "Hi <@U1> <https://x.test|there>", permalink: "https://slack.test/p" }] } })
    : Response.json({ ok: true, channels: [] }) });
  const messages = await api.getMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "Hi @you there");
  assert.equal(messages[0].where, "#general");
});

test("reports revoked Slack authorization", async () => {
  const api = createSlackApi({ slackConnection: { connected: true, enabled: true, connectedAt: null, userId: "U1", team: null, token: { accessToken: "bad" } }, fetchImpl: async () => Response.json({ ok: false, error: "token_revoked" }) });
  await assert.rejects(api.getMessages(), /authorization expired/i);
});

test("a server error from Slack is a failure, never a refusal, so a message Slack may have posted is not sent again", async () => {
  const connection = { connected: true, enabled: true, connectedAt: null, userId: "U1", team: null, token: { accessToken: "token" } };
  const api = createSlackApi({ slackConnection: connection, fetchImpl: async () => Response.json({ ok: false, error: "upstream_error" }, { status: 503 }) });
  await assert.rejects(api.sendMessage("C1", "Hi"), (error: Error & { status?: number }) => error.status === 502 && /Slack failed \(upstream_error\)/.test(error.message));
});
