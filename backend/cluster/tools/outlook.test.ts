import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./testing.ts";

const found = {
  id: "AAMkAGI2=", from: "Lee Chen", fromAddress: "lee@example.com", to: ["Sam Tester <sam@example.com>", "ops@example.com"], toCount: 3, subject: "Q3 plan",
  receivedAt: "2026-12-01T09:00:00Z", isRead: false, hasAttachments: true, preview: "Here is   the plan", url: "https://outlook.office365.com/owa/?ItemID=AAMkAGI2%3D",
};

test("outlook.messages shows the sender's address and the start of the text", async () => {
  assert.equal((await run("outlook.messages", {}, 200, { messages: [found] })).text, "1 unread emails:\nAAMkAGI2= | from Lee Chen <lee@example.com> | 2026-12-01 09:00 UTC | Q3 plan\n  Here is the plan");
});
