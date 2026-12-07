import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { fakeSource } from "./testing.ts";
import type { Seen } from "./testing.ts";

// Each tool runs against a stand-in Teams backend that answers every request with status and answer.
async function teams(status: number, answer: unknown) {
  const source = await fakeSource(status, answer);
  return { seen: source.seen, run: (name: string, args: Record<string, Json>) => runTool(name, args, source.ctx) };
}

// What the backend was asked: each path, and the body of a POST.
const asked = (seen: Seen[]) => seen.map((request) => (request.body ? { path: request.path, body: JSON.parse(request.body) } : { path: request.path }));

const capstone = { id: "19:capstone@thread.v2", kind: "group", topic: "Capstone team", members: ["Maya Patel", "Jordan Lee"], lastActivity: "2026-12-05T09:00:00Z", preview: { from: "Maya Patel", text: "Demo   at 3?" }, url: "https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0" };
const maya = { id: "19:u1_u2@unq.gbl.spaces", kind: "oneOnOne", topic: null, members: ["Maya Patel"], lastActivity: "2026-12-06T10:00:00Z", preview: null, url: "https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0" };

test("teams.chats lists each chat by who it is with, and says who the person is", async () => {
  const source = await teams(200, { me: "Sam Tester", chats: [maya, capstone] });

  assert.deepEqual(await source.run("teams.chats", {}), {
    ok: true,
    text: [
      "2 Teams chats (you are Sam Tester):",
      "19:u1_u2@unq.gbl.spaces | chat with Maya Patel | last active 2026-12-06 10:00 UTC | https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0",
      "19:capstone@thread.v2 | group chat \"Capstone team\" with Maya Patel, Jordan Lee | last active 2026-12-05 09:00 UTC | https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0",
      "  last: Maya Patel: Demo at 3?",
    ].join("\n"),
  });
  assert.deepEqual(asked(source.seen), [{ path: "/api/teams/chats" }]);
});

test("teams.chats passes the query on, and says when nothing matched", async () => {
  const source = await teams(200, { me: "Sam Tester", chats: [] });

  assert.deepEqual(await source.run("teams.chats", { query: " maya & co " }), { ok: true, text: "No Teams chats matching \"maya & co\" (you are Sam Tester)." });
  assert.deepEqual(asked(source.seen), [{ path: "/api/teams/chats?query=maya%20%26%20co" }]);
});

test("teams.chats gives a long list a part at a time", async () => {
  const chats = Array.from({ length: 100 }, (_, index) => ({ ...capstone, id: `19:chat${index}@thread.v2`, topic: `Project ${index}` }));
  const source = await teams(200, { me: "Sam Tester", chats });

  const first = await source.run("teams.chats", {});
  assert.match(first.text, /^100 Teams chats \(you are Sam Tester\):\n19:chat0@thread\.v2 \| group chat "Project 0"/);
  const shown = Number(/Call again with "skip": (\d+) to read on\.$/.exec(first.text)?.[1]);
  assert.ok(shown > 0 && shown < 100);
  const next = await source.run("teams.chats", { skip: shown });
  assert.match(next.text, new RegExp(`^100 Teams chats \\(you are Sam Tester\\), from item ${shown + 1}:\\n19:chat${shown}@thread\\.v2 `));
});
