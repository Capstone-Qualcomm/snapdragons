import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_OBSERVATION } from "../agent.ts";
import { runTool } from "../agentTools.ts";
import { OUTLOOK_TOOLS } from "./outlook.ts";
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
    '2 emails matching from:lee subject:"q3 plan":',
    "AAMkAGI2= | from Lee Chen <lee@example.com> to Sam Tester <sam@example.com>, ops@example.com and 1 more | 2026-12-01 09:00 UTC | unread, has attachments | Q3 plan | https://outlook.office365.com/owa/?ItemID=AAMkAGI2%3D",
    "  Here is the plan",
    "AAMkAGI3= | from Lee Chen <lee@example.com> | 2026-12-01 09:00 UTC | Q3 plan",
  ].join("\n") });
});

// Microsoft's page names the property hasAttachment but its own example sends hasAttachments, so
// neither is offered to the model.
test("outlook.search does not offer a way to find mail with attachments that Microsoft documents two ways", () => {
  assert.doesNotMatch(OUTLOOK_TOOLS.find((tool) => tool.name === "outlook.search")!.description, /hasAttachment/);
});

test("outlook.search says when nothing matched", async () => {
  assert.equal((await run("outlook.search", { query: "invoice" }, 200, { messages: [], me })).text, "No emails matching invoice.");
});

test("a long search is given a part at a time, and skip reads on from the same request", async () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({ ...found, id: `AAMk${index}=`, preview: "word ".repeat(60) }));
  const source = await fakeSource(200, { messages, me });
  const first = await runTool("outlook.search", { query: "plan" }, source.ctx);
  assert.ok(first.text.length <= MAX_OBSERVATION);
  const [, last, skip] = first.text.match(/\nShowing items 1–(\d+) of 50\. Call again with "skip": (\d+) to read on\.$/)!;
  assert.equal(last, skip);
  const next = await runTool("outlook.search", { query: "plan", skip: Number(skip) }, source.ctx);
  assert.ok(next.text.startsWith(`50 emails matching plan, from item ${Number(skip) + 1}:\nAAMk${skip}= |`));
  assert.equal(new Set(source.seen.map((request) => request.path)).size, 1);
});

test("outlook.recent lists one folder since a date, and names the folder", async () => {
  const source = await fakeSource(200, { messages: [found], me });
  const result = await runTool("outlook.recent", { folder: "sentitems", since: "2026-12-01" }, source.ctx);
  assert.match(result.text, /^1 emails in Sent Items since 2026-12-01:\nAAMkAGI2= \| from Lee Chen/);
  await runTool("outlook.recent", { folder: "inbox" }, source.ctx);
  assert.deepEqual(source.seen.map((request) => request.path), ["/api/outlook/folders/sentitems/messages?since=2026-12-01", "/api/outlook/folders/inbox/messages"]);
});

test("outlook.thread opens an email from its Outlook link and shows recipients and attachments", async () => {
  const result = await run("outlook.thread", { id: "https://outlook.office365.com/owa/?ItemID=AAMk%2Fx%2By%3D&exvsurl=1&viewmodel=ReadMessageItem" }, 200, { me, messages: [
    { id: "AAMk-x_y=", from: "Lee Chen", fromAddress: "lee@example.com", subject: "Q3", receivedAt: "2026-12-01T09:00:00Z", content: "Plan\nattached", to: ["Sam Tester <sam@example.com>"], toCount: 1, cc: ["Ops <ops@example.com>"], ccCount: 1, attachments: ["plan.pdf"], url: "https://outlook.office365.com/owa/?ItemID=x" },
  ] });
  assert.deepEqual(requests(result.seen), [{ method: "GET", path: "/api/outlook/messages/AAMk-x_y%3D/thread" }]);
  assert.equal(result.text, [
    "1 emails in that conversation:",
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
  const email = { to: ["lee@example.com"], subject: "Q3", body: "Plan attached." };
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["outlook.search", { query: "  " }, /query must be a search of 1 to 500 characters/],
    ["outlook.search", { query: "x".repeat(501) }, /1 to 500/],
    ["outlook.recent", { folder: "drafts" }, /folder must be one of: inbox, sentitems, archive, deleteditems, junkemail/],
    ["outlook.recent", { folder: "inbox", since: "yesterday" }, /since must be a date/],
    ["outlook.thread", { id: "https://evil.example/owa/?ItemID=AAMk" }, /Outlook email link/],
    ["outlook.thread", { id: "https://outlook.office365.com/owa/?ItemID=..%2F..%2Fsend" }, /email id/],
    ["outlook.delete", { id: "../connection/disconnect" }, /email id/],
    ["outlook.mark", { id: "AAMk=" }, /at least one change: read or flagged/],
    ["outlook.mark", { id: "AAMk=", read: "no" }, /read must be a boolean/],
    ["outlook.move", { id: "AAMk=", folder: "deleteditems" }, /folder must be one of: archive, inbox/],
    ["outlook.reply", { id: "AAMk=", comment: "hi", replyAll: "yes" }, /replyAll must be a boolean/],
    ["outlook.send", { ...email, to: [] }, /to must have at least one address/],
    ["outlook.send", { ...email, to: "lee@example.com" }, /to must be a list of strings/],
    ["outlook.send", { ...email, to: ["Lee Chen <lee@example.com>"] }, /plain email addresses/],
    ["outlook.send", { ...email, cc: ["lee@example.com, ops@example.com"] }, /cc must hold plain email addresses/],
    ["outlook.send", { ...email, subject: " " }, /subject must be 1 to 255 characters/],
    ["outlook.send", { ...email, body: "" }, /body must not be empty/],
    ["outlook.send", { ...email, body: "x".repeat(65_537) }, /body must be at most 65,536 characters/],
    ["outlook.forward", { id: "AAMk=", to: ["lee"] }, /plain email addresses/],
  ];
  for (const [name, args, error] of cases) {
    const result = await runTool(name, args, source.ctx);
    assert.equal(result.ok, false, name);
    assert.match(result.text, error, `${name} ${JSON.stringify(args).slice(0, 80)}`);
  }
  assert.deepEqual(source.seen, []);
});

test("outlook.reply can answer everyone on the email", async () => {
  const result = await run("outlook.reply", { id: "AAMk=", comment: "Done", replyAll: true }, 200, { ok: true, markedRead: true });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "Sent the reply to everyone on the email." });
  assert.deepEqual(requests(result.seen), [{ method: "POST", path: "/api/outlook/messages/AAMk%3D/reply", body: { comment: "Done", replyAll: true } }]);
});

test("outlook.send sends a new email and says Outlook gave it no id", async () => {
  const result = await run("outlook.send", { to: ["lee@example.com", "dana@example.com"], cc: ["ops@example.com"], subject: "Q3 plan", body: "Attached." }, 200, { ok: true });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: 'Sent the email "Q3 plan" to lee@example.com, dana@example.com, copying ops@example.com. Outlook gives a new email no id; the copy is in Sent Items.' });
  assert.deepEqual(requests(result.seen), [{ method: "POST", path: "/api/outlook/send", body: { to: ["lee@example.com", "dana@example.com"], cc: ["ops@example.com"], subject: "Q3 plan", body: "Attached." } }]);
});

test("outlook.forward forwards an email to the addresses given", async () => {
  const result = await run("outlook.forward", { id: "AAMk=", to: ["lee@example.com"], comment: "FYI" }, 200, { ok: true });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "Forwarded the email to lee@example.com." });
  assert.deepEqual(requests(result.seen), [{ method: "POST", path: "/api/outlook/messages/AAMk%3D/forward", body: { to: ["lee@example.com"], comment: "FYI" } }]);
});

test("outlook.delete moves the email to Deleted Items, and says so", async () => {
  const result = await run("outlook.delete", { id: "AAMk=" }, 200, { ok: true });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "Moved the email to Deleted Items." });
  assert.deepEqual(requests(result.seen), [{ method: "POST", path: "/api/outlook/messages/AAMk%3D/delete", body: {} }]);
});

test("outlook.mark sends only the changes given and names them", async () => {
  const source = await fakeSource(200, { ok: true, subject: "Q3 plan" });
  assert.deepEqual(await runTool("outlook.mark", { id: "AAMk=", read: false, flagged: true }, source.ctx), { ok: true, text: "Marked the email \"Q3 plan\" unread and flagged." });
  assert.deepEqual(await runTool("outlook.mark", { id: "AAMk=", flagged: false }, source.ctx), { ok: true, text: "Marked the email \"Q3 plan\" not flagged." });
  assert.deepEqual(source.seen.map((request) => JSON.parse(request.body)), [{ read: false, flagged: true }, { flagged: false }]);
});

test("outlook.move gives the email's new id and link", async () => {
  const result = await run("outlook.move", { id: "AAMk=", folder: "archive" }, 200, { ok: true, id: "AAMkNew=", subject: "Q3 plan", url: "https://outlook.office365.com/owa/?ItemID=AAMkNew%3D" });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "Moved the email \"Q3 plan\" to Archive. Its id is now AAMkNew=: https://outlook.office365.com/owa/?ItemID=AAMkNew%3D" });
  assert.deepEqual(requests(result.seen), [{ method: "POST", path: "/api/outlook/messages/AAMk%3D/move", body: { folder: "archive" } }]);
});

test("a change Outlook refuses is failed in its words; one with no clear answer is unknown", async () => {
  const changes: Array<[string, Record<string, Json>, string]> = [
    ["outlook.send", { to: ["lee@example.com"], subject: "Q3", body: "Hi" }, 'Whether the email "Q3" was sent is unknown'],
    ["outlook.forward", { id: "AAMk=", to: ["lee@example.com"] }, "Whether the email was forwarded is unknown"],
    ["outlook.delete", { id: "AAMk=" }, "Whether the email was deleted is unknown"],
    ["outlook.mark", { id: "AAMk=", read: true }, "Whether the email was changed is unknown"],
    ["outlook.move", { id: "AAMk=", folder: "inbox" }, "Whether the email was moved is unknown"],
  ];
  for (const [name, args, unsure] of changes) {
    const refused = await run(name, args, 404, { error: "This Outlook message could not be found." });
    assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "This Outlook message could not be found." }, name);
    const unclear = await run(name, args, 502, { error: "Outlook could not be reached." });
    assert.deepEqual({ ok: unclear.ok, text: unclear.text }, { ok: null, text: `${unsure}: check Outlook. Outlook could not be reached.` }, name);
  }
});

test("outlook.search sends a query written on several lines as one line", async () => {
  const result = await run("outlook.search", { query: "from:lee\n  subject:x" }, 200, { messages: [], me });
  assert.deepEqual(requests(result.seen), [{ method: "GET", path: "/api/outlook/search?q=from%3Alee%20subject%3Ax" }]);
});

test("outlook.search and outlook.recent say when Outlook has more than the 50 they show", async () => {
  const search = await run("outlook.search", { query: "plan" }, 200, { messages: [found], more: true, me });
  assert.equal(search.text.split("\n")[1], "These are only the newest 1; there are more: narrow the search to see the others.");
  const recent = await run("outlook.recent", { folder: "inbox" }, 200, { messages: [found], more: true, me });
  assert.equal(recent.text.split("\n")[1], "These are only the newest 1; there are more: give a later since, or find older mail with outlook.search.");
  const all = await run("outlook.recent", { folder: "inbox" }, 200, { messages: [found], more: false, me });
  assert.equal(all.text.split("\n")[1].startsWith("AAMkAGI2= |"), true);
});

test("outlook.api shows a folder's unread count without Graph's metadata, and Graph's refusal in its words", async () => {
  const path = "/v1.0/me/mailFolders?$select=displayName,unreadItemCount&$top=50";
  const folders = { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#x", value: [{ id: "AAMkInbox", displayName: "Inbox", unreadItemCount: 7 }, { id: "AAMkArchive", displayName: "Archive", unreadItemCount: 0 }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders?$skip=50" };
  const result = await run("outlook.api", { path }, 200, { answer: folders });
  assert.deepEqual(result.seen.map((seen) => seen.path), [`/api/outlook/api?${new URLSearchParams({ path })}`]);
  assert.equal(result.text, "value:\n  - id: AAMkInbox\n    displayName: Inbox\n    unreadItemCount: 7\n  - id: AAMkArchive\n    displayName: Archive\n    unreadItemCount: 0\n@odata.nextLink: https://graph.microsoft.com/v1.0/me/mailFolders?$skip=50");
  assert.equal((await run("outlook.api", { path: "/v1.0/me/messages?$top=5" }, 200, { answer: { value: [] } })).text, "The answer is empty.");
  const refused = await run("outlook.api", { path: "/v1.0/me/events" }, 403, { error: "Outlook refused to read that: Access is denied." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "Outlook refused to read that: Access is denied." });
});

test("outlook.api takes Graph's next-page link as it is, and no address on another host", async () => {
  const next = "https://graph.microsoft.com/v1.0/me/mailFolders?$top=50&$skip=50";
  const result = await run("outlook.api", { path: next }, 200, { answer: { value: [{ displayName: "Archive" }] } });
  assert.deepEqual(result.seen.map((seen) => seen.path), [`/api/outlook/api?${new URLSearchParams({ path: "/v1.0/me/mailFolders?$top=50&$skip=50" })}`]);
  assert.equal(result.text, "value:\n  - displayName: Archive");
  for (const path of ["https://evil.example/v1.0/me/messages", "https://graph.microsoft.com.evil.example/v1.0/me"]) {
    const refused = await run("outlook.api", { path }, 200, { answer: {} });
    assert.deepEqual({ ok: refused.ok, seen: refused.seen.length }, { ok: false, seen: 0 }, path);
  }
});
