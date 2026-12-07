import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { fakeSource } from "./testing.ts";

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
    "Slack found 240 matches; these are the newest 2. Narrow the search (in:, from:, after:) to reach the others.",
    "2 Slack messages matching from:@maya \"deploy\":",
    "C1:1796000000.000200 | #dev (C1) | Maya | 2026-12-01 09:30 UTC | deploy is done | reply in thread C1:1796000000.000100 | https://x.slack.com/archives/C1/p1796000000000200",
    "D9:1796000000.000100 | direct message with Sam (D9) | Sam | 2026-12-01 09:30 UTC | deploy? | https://x.slack.com/archives/C1/p1796000000000200",
  ].join("\n") });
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
  for (const query of ["  ", "x".repeat(1001)]) assert.deepEqual(await source.run("slack.search", { query }), { ok: false, text: "query must be a Slack search of 1 to 1,000 characters." });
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
    "The thread (https://x.slack.com/archives/C1/p1796000000000100), its first 100 messages:",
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
