import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { SLACK_TOOLS } from "./slack.ts";
import { fakeSource, run } from "./testing.ts";

// A stand-in Slack backend that answers every request with answer, and a way to run tools against it.
async function slack(answer: unknown, status = 200) {
  const source = await fakeSource(status, answer);
  return { seen: source.seen, run: (name: string, args: Record<string, Json>) => runTool(name, args, source.ctx) };
}

const SENT = "2026-12-01T09:30:00.000Z";
const found = (fields: Record<string, unknown> = {}) => ({ id: "C1:1796000000.000200", from: "Maya", sentAt: SENT, text: "deploy\nis done", replies: 0, channelId: "C1", where: "#dev", url: "https://x.slack.com/archives/C1/p1796000000000200", threadId: null, ...fields });

test("slack.search shows each match with its conversation's id, its thread and its link, and says when there are more", async () => {
  const source = await slack({ total: 240, messages: [found({ threadId: "C1:1796000000.000100" }), found({ id: "D9:1796000000.000100", where: "direct message with Sam", channelId: "D9", from: "Sam", text: "deploy?" })] });
  const result = await source.run("slack.search", { query: ' from:@maya "deploy" ' });
  assert.deepEqual(source.seen.map((seen) => seen.path), ["/api/slack/search?query=from%3A%40maya%20%22deploy%22"]);
  assert.deepEqual(result, { ok: true, text: [
    "2 Slack messages matching from:@maya \"deploy\":",
    "These are only the newest 2 of 240: narrow the search to see the others (in:, from:, after:).",
    "C1:1796000000.000200 | #dev (C1) | Maya | 2026-12-01 09:30 UTC | deploy is done | reply in thread C1:1796000000.000100 | https://x.slack.com/archives/C1/p1796000000000200",
    "D9:1796000000.000100 | direct message with Sam (D9) | Sam | 2026-12-01 09:30 UTC | deploy? | https://x.slack.com/archives/C1/p1796000000000200",
  ].join("\n") });
});

const description = (name: string) => SLACK_TOOLS.find((tool) => tool.name === name)!.description;

// Slack's search documents phrases, - to leave words out and modifiers, but no OR, so a query
// that uses OR does not find what it asks for.
test("slack.search tells the model to search once per word instead of using OR", () => {
  assert.match(description("slack.search"), /There is no OR: search once for each word or person\./);
});

// Slack documents from:<@UserID> for search, not from:me, and the connection status names only the
// workspace, so the agent finds your own id with slack.people.
test("slack.search tells the model how to find your own messages", () => {
  assert.match(description("slack.search"), /For your own messages use `from:<@your user id>`; slack\.people gives your id\./);
  assert.match(description("slack.people"), /Also says who you are\./);
});

test("slack.search with no matches says so", async () => {
  assert.deepEqual(await (await slack({ total: 0, messages: [] })).run("slack.search", { query: "in:#dev nothing" }), { ok: true, text: "No Slack messages matching in:#dev nothing." });
});

test("slack.search gives a long result a part at a time", async () => {
  const source = await slack({ total: 100, messages: Array.from({ length: 100 }, (_, index) => found({ id: `C1:1796000000.${index}`, text: "word ".repeat(80) })) });
  const first = await source.run("slack.search", { query: "word" });
  const next = await source.run("slack.search", { query: "word", skip: Number(first.text.match(/"skip": (\d+)/)![1]) });
  assert.match(first.text, /\nShowing items 1–\d+ of 100\. Call again with "skip": \d+ to read on\.$/);
  assert.match(next.text, /^100 Slack messages matching word, from item \d+:\n/);
  assert.equal(source.seen[0].path, source.seen[1].path);
});

test("slack.search refuses an empty or overlong query without asking Slack", async () => {
  const source = await slack({ messages: [] });
  for (const query of ["  ", "x".repeat(501)]) assert.deepEqual(await source.run("slack.search", { query }), { ok: false, text: "query must be a search of 1 to 500 characters." });
  assert.deepEqual(await source.run("slack.search", {}), { ok: false, text: "slack.search needs query." });
  assert.deepEqual(source.seen, []);
});

test("a Slack refusal reaches the model in the backend's words", async () => {
  assert.deepEqual(await (await slack({ error: "Slack authorization expired. Reconnect Slack." }, 401)).run("slack.search", { query: "deploy" }), { ok: false, text: "Slack authorization expired. Reconnect Slack." });
});

const post = (id: string, from: string, text: string, replies = 0) => ({ id, from, sentAt: SENT, text, replies });

test("slack.thread reads the thread from a message id or the message's Slack link", async () => {
  const source = await slack({ threaded: true, more: true, url: "https://x.slack.com/archives/C1/p1796000000000100", messages: [post("C1:1796000000.000100", "Maya", "Ship it?", 140), post("C1:1796000000.000200", "you", "Yes")] });
  const byLink = await source.run("slack.thread", { id: "https://x.slack.com/archives/C1/p1796000000000200?thread_ts=1796000000.000100&cid=C1" });
  assert.deepEqual(byLink, { ok: true, text: [
    "The thread (https://x.slack.com/archives/C1/p1796000000000100):",
    "These are only the first 2; there are more: the later replies cannot be read here.",
    "2 messages:",
    "C1:1796000000.000100 | Maya | 2026-12-01 09:30 UTC | Ship it? | 140 replies",
    "C1:1796000000.000200 | you | 2026-12-01 09:30 UTC | Yes",
  ].join("\n") });
  await source.run("slack.thread", { id: "C1:1796000000.000200" });
  assert.deepEqual(source.seen.map((seen) => seen.path), ["/api/slack/messages/C1%3A1796000000.000200/thread", "/api/slack/messages/C1%3A1796000000.000200/thread"]);
});

test("slack.thread says when a message is not in a thread, and gives what came before it", async () => {
  const result = await (await slack({ threaded: false, more: false, url: "", messages: [post("C1:1796000000.000100", "Sam", "Hungry"), post("C1:1796000000.000300", "Maya", "Lunch?")] })).run("slack.thread", { id: "C1:1796000000.000300" });
  assert.equal(result.text, "That message is not in a thread. It and the messages before it in its conversation:\n2 messages:\nC1:1796000000.000100 | Sam | 2026-12-01 09:30 UTC | Hungry\nC1:1796000000.000300 | Maya | 2026-12-01 09:30 UTC | Lunch?");
});

test("slack.thread takes only a Slack message id or a Slack message link", async () => {
  const source = await slack({ messages: [] });
  for (const id of ["C1", "https://evil.example/archives/C1/p1796000000000200", "http://x.slack.com/archives/C1/p1796000000000200", "https://x.slack.com/archives/C1", "../../connection/disconnect"]) {
    assert.deepEqual(await source.run("slack.thread", { id }), { ok: false, text: "id must be a Slack message id like C0123ABC:1712345678.000100, or the message's Slack link." }, id);
  }
  assert.deepEqual(source.seen, []);
});

test("slack.history reads a conversation between two times, and says how to read further back", async () => {
  const source = await slack({ more: true, messages: [post("C1:1796000000.000300", "Sam", "second", 4), post("C1:1796000000.000100", "Maya", "first")] });
  const result = await source.run("slack.history", { conversation: "C1", before: "2026-12-02", after: "2026-11-30T12:00:00Z" });
  assert.deepEqual(source.seen.map((seen) => seen.path), ["/api/slack/conversations/C1/messages?before=1796169600&after=1796040000"]);
  assert.deepEqual(result, { ok: true, text: [
    "2 messages in C1:",
    `There are older messages: call again with "before": "1796000000.000100" to read them.`,
    "C1:1796000000.000300 | Sam | 2026-12-01 09:30 UTC | second | 4 replies",
    "C1:1796000000.000100 | Maya | 2026-12-01 09:30 UTC | first",
  ].join("\n") });
});

// The digits after a Slack time's dot order messages within one second, so a page that stops at
// .000200 must go on from exactly there, or .000100 in the same second is never shown.
test("slack.history reads on from the exact Slack time of the oldest message shown", async () => {
  const source = await slack({ more: true, messages: [post("C1:1796000000.000300", "Sam", "later"), post("C1:1796000000.000200", "Maya", "oldest shown")] });
  const first = await source.run("slack.history", { conversation: "C1" });
  const before = first.text.match(/"before": "([^"]+)"/)?.[1];
  assert.equal(before, "1796000000.000200");
  await source.run("slack.history", { conversation: "C1", before: before! });
  assert.equal(source.seen[1].path, "/api/slack/conversations/C1/messages?before=1796000000.000200");
});

test("slack.history tells the model that before and after both take a Slack time", () => {
  const { params } = SLACK_TOOLS.find((tool) => tool.name === "slack.history")!;
  for (const name of ["before", "after"]) assert.match(params[name].description, /or a Slack time like 1712345678\.000100\.$/, name);
});

test("slack.history takes a conversation id, a message id in it, or its Slack link", async () => {
  const source = await slack({ more: false, messages: [] });
  for (const conversation of ["D0123ABC", "D0123ABC:1796000000.000100", "https://x.slack.com/archives/D0123ABC", "https://x.slack.com/archives/D0123ABC/p1796000000000100"]) {
    assert.deepEqual(await source.run("slack.history", { conversation }), { ok: true, text: "No messages in D0123ABC." }, conversation);
  }
  assert.ok(source.seen.every((seen) => seen.path === "/api/slack/conversations/D0123ABC/messages"));
});

test("slack.history refuses a conversation or time Slack would not take, without asking Slack", async () => {
  const source = await slack({ messages: [] });
  const cases: Array<[Record<string, Json>, RegExp]> = [
    [{ conversation: "#dev" }, /conversation must be a Slack conversation id/],
    [{ conversation: "C1/../../people" }, /conversation must be a Slack conversation id/],
    [{ conversation: "C1", before: "yesterday" }, /before must be a date like 2026-12-01 or a time/],
    [{ conversation: "C1", after: "2026-13-45" }, /after must be a date like 2026-12-01 or a time/],
  ];
  for (const [args, error] of cases) {
    const result = await source.run("slack.history", args);
    assert.equal(result.ok, false);
    assert.match(result.text, error);
  }
  assert.deepEqual(source.seen, []);
});

const person = (fields: Record<string, unknown> = {}) => ({ id: "U2", handle: "maya", realName: "Maya Patel", displayName: "Maya", title: "Designer", dm: "D2", ...fields });

test("slack.people shows who you are, each match with your direct message if any, and when the list is cut", async () => {
  const source = await slack({
    me: { id: "U1", handle: "pranav", realName: "Pranav Karthik", displayName: "Pranav", title: "" },
    found: 57,
    complete: false,
    people: [person(), person({ id: "U4", handle: "mchen", realName: "Maya Chen", displayName: "", title: "", dm: null })],
  });
  const result = await source.run("slack.people", { name: "@Maya Patel" });
  assert.deepEqual(source.seen.map((seen) => seen.path), ["/api/slack/people?name=Maya%20Patel"]);
  assert.deepEqual(result, { ok: true, text: [
    "2 Slack people matching Maya Patel:",
    "You are Pranav Karthik, @pranav (user id U1).",
    "These are only the first 2 of 57: give more of the name to narrow it.",
    "The workspace is large, so only its first 2,000 accounts were searched.",
    "U2 | Maya Patel, shown as Maya, @maya | Designer | direct message D2",
    "U4 | Maya Chen, @mchen | no direct message with you yet",
  ].join("\n") });
});

test("slack.people with no one matching says so, and a name it cannot take is never sent", async () => {
  assert.equal((await (await slack({ found: 0, complete: true, people: [] })).run("slack.people", { name: "zed" })).text, "No Slack people matching zed.");
  const source = await slack({ people: [] });
  for (const name of ["@", "x".repeat(101)]) assert.deepEqual(await source.run("slack.people", { name }), { ok: false, text: "name must be a name of 1 to 100 characters." });
  assert.deepEqual(source.seen, []);
});

test("slack.send posts in a conversation, in a message's conversation, or in its thread, and gives the link", async () => {
  const cases: Array<[Record<string, Json>, string, string]> = [
    [{ id: "D2", text: "On it" }, "/api/slack/conversations/D2/message", "Sent the Slack message: https://x.slack.com/archives/C1/p1796000000000900"],
    [{ id: "https://x.slack.com/archives/C1", text: "On it" }, "/api/slack/conversations/C1/message", "Sent the Slack message: https://x.slack.com/archives/C1/p1796000000000900"],
    [{ id: "C1:1796000000.000300", text: "On it" }, "/api/slack/messages/C1%3A1796000000.000300/message", "Sent the Slack message: https://x.slack.com/archives/C1/p1796000000000900"],
    [{ id: "C1:1796000000.000300", text: "On it", thread: true }, "/api/slack/messages/C1%3A1796000000.000300/reply", "Replied in the Slack thread: https://x.slack.com/archives/C1/p1796000000000900"],
    [{ id: "https://x.slack.com/archives/C1/p1796000000000300", text: "On it", thread: true }, "/api/slack/messages/C1%3A1796000000.000300/reply", "Replied in the Slack thread: https://x.slack.com/archives/C1/p1796000000000900"],
  ];
  for (const [args, path, text] of cases) {
    const result = await run("slack.send", args, 200, { ok: true, ts: "1796000000.000900", channel: "C1", url: "https://x.slack.com/archives/C1/p1796000000000900" });
    assert.deepEqual(result.seen.map((seen) => [seen.method, seen.path, seen.body]), [["POST", path, JSON.stringify({ text: "On it" })]]);
    assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text }, JSON.stringify(args));
  }
  assert.equal((await run("slack.send", { id: "D2", text: "hi" }, 200, { ok: true, ts: "1", url: "" })).text, "Sent the Slack message.");
  assert.equal((await run("slack.send", { id: "C1:1796000000.000300", text: "hi" }, 200, { ok: true, ts: "1" })).text, "Sent the Slack message.");
});

test("slack.send refuses a place or message Slack would not take, without sending it", async () => {
  const source = await slack({ ok: true });
  const cases: Array<[Record<string, Json>, string]> = [
    [{ id: "D2", text: "hi", thread: true }, "To reply in a thread, id must be a Slack message id like C0123ABC:1712345678.000100, or the message's Slack link."],
    [{ id: "#dev", text: "hi" }, "conversation must be a Slack conversation id like C0123ABC (or D… for a direct message), or its Slack link."],
    [{ id: "D2", text: "x".repeat(40_001) }, "text must be at most 40,000 characters."],
  ];
  for (const [args, text] of cases) assert.deepEqual(await source.run("slack.send", args), { ok: false, text });
  assert.deepEqual(source.seen, []);
});

test("slack.send passes on Slack's refusal, and says a send with no clear answer may have been made", async () => {
  const refused = await run("slack.send", { id: "C1", text: "hi" }, 403, { error: "You are not a member of that channel, so Slack will not let you post there. Join it in Slack first." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "You are not a member of that channel, so Slack will not let you post there. Join it in Slack first." });
  const unclear = await run("slack.send", { id: "C1:1796000000.000300", text: "hi", thread: true }, 502, { error: "Slack failed (internal_error)." });
  assert.deepEqual({ ok: unclear.ok, text: unclear.text }, { ok: null, text: "Whether the Slack message was sent is unknown: check Slack. Slack failed (internal_error)." });
});

test("slack.api shows who reacted to a message, without the message's rich-text copy", async () => {
  const history = { ok: true, messages: [{ user: "U2", text: "Shipping today", ts: "1712345678.000100", blocks: [{ type: "rich_text", elements: [] }], reactions: [{ name: "tada", users: ["U3", "U4"], count: 2 }] }], has_more: false, response_metadata: { next_cursor: "" } };
  const path = "/conversations.history?channel=C0123ABC&latest=1712345678.000100&inclusive=true&limit=1";
  const result = await run("slack.api", { path }, 200, { answer: history });
  assert.deepEqual(result.seen.map((seen) => seen.path), [`/api/slack/api?${new URLSearchParams({ path })}`]);
  assert.equal(result.text, "ok: true\nmessages:\n  - user: U2\n    text: Shipping today\n    ts: 1712345678.000100\n    reactions:\n      - name: tada\n        users: U3, U4\n        count: 2\nhas_more: false");
});

test("slack.api gives back the refusal of a method that is not a read, in the backend's words", async () => {
  const said = "\"chat.postMessage\" is not one of the Slack reads allowed here. Only these methods can be called: auth.test. A change to Slack goes through slack.send, with the person's approval.";
  const refused = await run("slack.api", { path: "/chat.postMessage?channel=C1&text=hi" }, 400, { error: said });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: said });
  assert.equal((await run("slack.api", { path: "/users.list?limit=5" }, 200, { answer: { ok: true, members: [] } })).text, "ok: true");
  const bad = await run("slack.api", { path: "chat.postMessage" }, 200, {});
  assert.deepEqual({ ok: bad.ok, seen: bad.seen.length }, { ok: false, seen: 0 });
});

// With im:read the only *:read scope granted, Slack answers these for direct messages alone.
test("slack.api's path says which of its methods see only direct messages, and where to find a channel instead", () => {
  assert.match(SLACK_TOOLS.find((tool) => tool.name === "slack.api")!.params.path.description, /conversations\.info, conversations\.list, conversations\.members and users\.conversations see only direct messages; find a channel with slack\.search\.$/);
});
