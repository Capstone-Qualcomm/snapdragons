import assert from "node:assert/strict";
import { test } from "node:test";
import { createOutlookApi } from "./outlook-api.ts";
import type { OutlookConnection } from "./outlook-auth.ts";

function connection(): OutlookConnection { return { connected: true, enabled: true, connectedAt: null, user: null, token: null }; }

test("loads unread messages and ignores read messages", async () => {
  const api = createOutlookApi({ outlookConnection: connection(), getAccessToken: async () => "token", fetchImpl: async () => Response.json({ value: [
    { id: "m1", isRead: false, subject: "Unread", receivedDateTime: "2026-12-01T10:00:00Z", from: { emailAddress: { name: "Sam" } }, webLink: "https://outlook.test/m1" },
    { id: "m2", isRead: true, subject: "Read" },
  ] }) });
  const messages = await api.getUnreadMessages();
  assert.deepEqual(messages.map(({ id, from, subject }) => ({ id, from, subject })), [{ id: "m1", from: "Sam", subject: "Unread" }]);
});

test("does not follow pagination outside Microsoft Graph", async () => {
  const api = createOutlookApi({ outlookConnection: connection(), getAccessToken: async () => "token", fetchImpl: async () => Response.json({ value: [], "@odata.nextLink": "https://attacker.example/collect" }) });
  await assert.rejects(api.getUnreadMessages(), /unexpected page URL/i);
});
