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
