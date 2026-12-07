import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_OBSERVATION } from "../agent.ts";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { fakeSource, run } from "./testing.ts";
import type { Seen } from "./testing.ts";

// What reached the stand-in Outlook backend: method, path, and the JSON body of a POST.
const requests = (seen: Seen[]) => seen.map(({ method, path, body }) => (body ? { method, path, body: JSON.parse(body) } : { method, path }));

const me = { name: "Sam Tester", email: "sam@example.com" };
const found = {
  id: "AAMkAGI2=", from: "Lee Chen", fromAddress: "lee@example.com", to: ["Sam Tester <sam@example.com>", "ops@example.com"], toCount: 3, subject: "Q3 plan",
  receivedAt: "2026-12-01T09:00:00Z", isRead: false, hasAttachments: true, preview: "Here is   the plan", url: "https://outlook.office365.com/owa/?ItemID=AAMkAGI2%3D",
};

test("outlook.search asks with the query as given and shows each email with who it is from and to", async () => {
  const result = await run("outlook.search", { query: 'from:lee subject:"q3 plan"' }, 200, { messages: [found, { ...found, id: "AAMkAGI3=", isRead: true, hasAttachments: false, to: [], toCount: 0, preview: "", url: "" }], me });
  assert.deepEqual(requests(result.seen), [{ method: "GET", path: "/api/outlook/search?q=from%3Alee%20subject%3A%22q3%20plan%22" }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: [
    '2 emails matching from:lee subject:"q3 plan" (the mailbox of Sam Tester <sam@example.com>):',
    "AAMkAGI2= | from Lee Chen <lee@example.com> to Sam Tester <sam@example.com>, ops@example.com and 1 more | 2026-12-01 09:00 UTC | unread, has attachments | Q3 plan | https://outlook.office365.com/owa/?ItemID=AAMkAGI2%3D",
    "  Here is the plan",
    "AAMkAGI3= | from Lee Chen <lee@example.com> | 2026-12-01 09:00 UTC | Q3 plan",
  ].join("\n") });
});

test("outlook.search says when nothing matched", async () => {
  assert.equal((await run("outlook.search", { query: "invoice" }, 200, { messages: [], me })).text, "No emails matching invoice (the mailbox of Sam Tester <sam@example.com>).");
});

test("a long search is given a part at a time, and skip reads on from the same request", async () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({ ...found, id: `AAMk${index}=`, preview: "word ".repeat(60) }));
  const source = await fakeSource(200, { messages, me });
  const first = await runTool("outlook.search", { query: "plan" }, source.ctx);
  assert.ok(first.text.length <= MAX_OBSERVATION);
  const [, last, skip] = first.text.match(/\nShowing items 1–(\d+) of 50\. Call again with "skip": (\d+) to read on\.$/)!;
  assert.equal(last, skip);
  const next = await runTool("outlook.search", { query: "plan", skip: Number(skip) }, source.ctx);
  assert.ok(next.text.startsWith(`50 emails matching plan (the mailbox of Sam Tester <sam@example.com>), from item ${Number(skip) + 1}:\nAAMk${skip}= |`));
  assert.equal(new Set(source.seen.map((request) => request.path)).size, 1);
});

test("outlook.recent lists one folder since a date, and names the folder", async () => {
  const source = await fakeSource(200, { messages: [found], me });
  const result = await runTool("outlook.recent", { folder: "sentitems", since: "2026-12-01" }, source.ctx);
  assert.match(result.text, /^1 emails in Sent Items since 2026-12-01 \(the mailbox of Sam Tester <sam@example.com>\):\nAAMkAGI2= \| from Lee Chen/);
  await runTool("outlook.recent", { folder: "inbox" }, source.ctx);
  assert.deepEqual(source.seen.map((request) => request.path), ["/api/outlook/folders/sentitems/messages?since=2026-12-01", "/api/outlook/folders/inbox/messages"]);
});

test("outlook.thread opens an email from its Outlook link and shows recipients and attachments", async () => {
  const result = await run("outlook.thread", { id: "https://outlook.office365.com/owa/?ItemID=AAMk%2Fx%2By%3D&exvsurl=1&viewmodel=ReadMessageItem" }, 200, { me, messages: [
    { id: "AAMk-x_y=", from: "Lee Chen", fromAddress: "lee@example.com", subject: "Q3", receivedAt: "2026-12-01T09:00:00Z", content: "Plan\nattached", to: ["Sam Tester <sam@example.com>"], toCount: 1, cc: ["Ops <ops@example.com>"], ccCount: 1, attachments: ["plan.pdf"], url: "https://outlook.office365.com/owa/?ItemID=x" },
  ] });
  assert.deepEqual(requests(result.seen), [{ method: "GET", path: "/api/outlook/messages/AAMk-x_y%3D/thread" }]);
  assert.equal(result.text, [
    "1 emails in that conversation (the mailbox of Sam Tester <sam@example.com>):",
    'AAMk-x_y= | from Lee Chen <lee@example.com>, 2026-12-01 09:00 UTC, "Q3" | https://outlook.office365.com/owa/?ItemID=x:',
    "  to Sam Tester <sam@example.com>; cc Ops <ops@example.com>; attachments: plan.pdf",
    "  Plan attached",
  ].join("\n"));
});

test("outlook.messages shows the sender's address and the start of the text", async () => {
  assert.equal((await run("outlook.messages", {}, 200, { messages: [found] })).text, "1 unread emails:\nAAMkAGI2= | from Lee Chen <lee@example.com> | 2026-12-01 09:00 UTC | Q3 plan\n  Here is the plan");
});

test("bad arguments are refused before Outlook is asked", async () => {
  const source = await fakeSource(200, { messages: [] });
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["outlook.search", { query: "  " }, /query must be 1 to 500 characters on one line/],
    ["outlook.search", { query: "from:lee\nsubject:x" }, /on one line/],
    ["outlook.search", { query: "x".repeat(501) }, /1 to 500/],
    ["outlook.recent", { folder: "drafts" }, /folder must be one of: inbox, sentitems, archive, deleteditems, junkemail/],
    ["outlook.recent", { folder: "inbox", since: "yesterday" }, /since must be a date/],
    ["outlook.thread", { id: "https://evil.example/owa/?ItemID=AAMk" }, /Outlook email link/],
    ["outlook.thread", { id: "https://outlook.office365.com/owa/?ItemID=..%2F..%2Fsend" }, /email id/],
  ];
  for (const [name, args, error] of cases) {
    const result = await runTool(name, args, source.ctx);
    assert.equal(result.ok, false, name);
    assert.match(result.text, error, `${name} ${JSON.stringify(args).slice(0, 80)}`);
  }
  assert.deepEqual(source.seen, []);
});
