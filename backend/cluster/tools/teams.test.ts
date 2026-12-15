import assert from "node:assert/strict";
import { test } from "node:test";
import { runTool } from "../agentTools.ts";
import type { Json } from "./shared.ts";
import { TEAMS_TOOLS } from "./teams.ts";
import { fakeSource, run } from "./testing.ts";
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

test("teams.chats lists each chat by who it is with", async () => {
  const source = await teams(200, { me: "Sam Tester", chats: [maya, capstone] });

  assert.deepEqual(await source.run("teams.chats", {}), {
    ok: true,
    text: [
      "2 Teams chats:",
      "19:u1_u2@unq.gbl.spaces | chat with Maya Patel | last active 2026-12-06 10:00 UTC | https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0",
      "19:capstone@thread.v2 | group chat \"Capstone team\" with Maya Patel, Jordan Lee | last active 2026-12-05 09:00 UTC | https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0",
      "  last: Maya Patel: Demo at 3?",
    ].join("\n"),
  });
  assert.deepEqual(asked(source.seen), [{ path: "/api/teams/chats" }]);
});

test("teams.chats passes the query on, and says when nothing matched", async () => {
  const source = await teams(200, { me: "Sam Tester", chats: [] });

  assert.deepEqual(await source.run("teams.chats", { query: " maya & co " }), { ok: true, text: "No Teams chats matching \"maya & co\"." });
  assert.deepEqual(asked(source.seen), [{ path: "/api/teams/chats?query=maya%20%26%20co" }]);
});

test("teams.chats gives a long list a part at a time", async () => {
  const chats = Array.from({ length: 100 }, (_, index) => ({ ...capstone, id: `19:chat${index}@thread.v2`, topic: `Project ${index}` }));
  const source = await teams(200, { me: "Sam Tester", chats });

  const first = await source.run("teams.chats", {});
  assert.match(first.text, /^100 Teams chats:\n19:chat0@thread\.v2 \| group chat "Project 0"/);
  const shown = Number(/Call again with "skip": (\d+) to read on\.$/.exec(first.text)?.[1]);
  assert.ok(shown > 0 && shown < 100);
  const next = await source.run("teams.chats", { skip: shown });
  assert.match(next.text, new RegExp(`^100 Teams chats, from item ${shown + 1}:\\n19:chat${shown}@thread\\.v2 `));
});

const chatAnswer = {
  chat: capstone,
  messages: [
    { id: "19:capstone@thread.v2:1765000000002", from: "Maya Patel", sentAt: "2026-12-06T10:00:00Z", text: "Sam, can you\nreview the deck?", mentionsMe: true },
    { id: "19:capstone@thread.v2:1765000000001", from: "Jordan Lee", sentAt: "2026-12-06T09:00:00Z", text: "Deck is up.", mentionsMe: false },
  ],
  olderBefore: "2026-12-06T09:00:00.000Z",
};

test("teams.chat reads a chat's messages whole, and says how to read further back", async () => {
  const source = await teams(200, chatAnswer);

  assert.deepEqual(await source.run("teams.chat", { id: "19:capstone@thread.v2" }), {
    ok: true,
    text: [
      "19:capstone@thread.v2 | group chat \"Capstone team\" with Maya Patel, Jordan Lee | https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0",
      "2 messages, newest first:",
      "19:capstone@thread.v2:1765000000002 | Maya Patel, 2026-12-06 10:00 UTC (mentions you): Sam, can you review the deck?",
      "19:capstone@thread.v2:1765000000001 | Jordan Lee, 2026-12-06 09:00 UTC: Deck is up.",
      "There are older messages: call again with \"before\": \"2026-12-06T09:00:00.000Z\" to read them.",
    ].join("\n"),
  });
  assert.deepEqual(asked(source.seen), [{ path: "/api/teams/chats/19%3Acapstone%40thread.v2/messages" }]);
});

test("teams.chat takes a message id or a Teams link, and a time to read before", async () => {
  const source = await teams(200, { chat: maya, messages: [], olderBefore: null });

  const quiet = await source.run("teams.chat", { id: "19:u1_u2@unq.gbl.spaces:1765000000002", before: "2026-12-01T00:00:00Z" });
  assert.equal(quiet.text, "19:u1_u2@unq.gbl.spaces | chat with Maya Patel | https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0\nNo messages before 2026-12-01 00:00 UTC, newest first.\nThese go back to the start of the chat.");
  await source.run("teams.chat", { id: "https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0?tenantId=t1" });
  await source.run("teams.chat", { id: "https://teams.microsoft.com/l/message/19:u1_u2@unq.gbl.spaces/1765000000002?context=%7B%7D" });
  assert.deepEqual(asked(source.seen).map((call) => call.path), [
    "/api/teams/chats/19%3Au1_u2%40unq.gbl.spaces/messages?before=2026-12-01T00%3A00%3A00Z",
    "/api/teams/chats/19%3Au1_u2%40unq.gbl.spaces/messages",
    "/api/teams/chats/19%3Au1_u2%40unq.gbl.spaces/messages",
  ]);
});

test("teams.chat gives a long chat a part at a time", async () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({ ...chatAnswer.messages[1], id: `19:capstone@thread.v2:${1765000000000 + index}`, text: `Note ${index} ${"word ".repeat(30)}` }));
  const source = await teams(200, { ...chatAnswer, messages });

  const first = await source.run("teams.chat", { id: "19:capstone@thread.v2" });
  const shown = Number(/Call again with "skip": (\d+) to read on\.$/.exec(first.text)?.[1]);
  assert.ok(shown > 0);
  const next = await source.run("teams.chat", { id: "19:capstone@thread.v2", skip: shown });
  assert.match(next.text, /^19:capstone@thread\.v2:\d+ \| Jordan Lee/);
});

test("teams.chat refuses what is not a chat, message or Teams link, and a bad time, without asking Teams", async () => {
  const source = await teams(200, chatAnswer);
  const refused = /^id must be a Teams chat id from teams\.chats/;

  for (const id of ["../../connection/disconnect", "https://evil.example/l/chat/19%3Aa%40thread.v2/0", "https://teams.microsoft.com/l/chat/..%2F..%2Fme/0", "19:a@thread.v2/../x"]) {
    const result = await source.run("teams.chat", { id });
    assert.equal(result.ok, false, id);
    assert.match(result.text, refused, id);
  }
  assert.deepEqual(await source.run("teams.chat", { id: "19:capstone@thread.v2", before: "last week" }), { ok: false, text: "before must be a date like 2026-12-01 or a time like 2026-12-01T09:00:00Z." });
  assert.deepEqual(asked(source.seen), []);
});

test("teams.chat passes on Teams' own reason, and says when the answer has no chat", async () => {
  const source = await teams(404, { error: "Teams refused to load this chat (HTTP 404): Chat not found." });

  assert.deepEqual(await source.run("teams.chat", { id: "19:gone@thread.v2" }), { ok: false, text: "Teams refused to load this chat (HTTP 404): Chat not found." });
  assert.deepEqual(await (await teams(200, { messages: [] })).run("teams.chat", { id: "19:gone@thread.v2" }), { ok: false, text: "Teams answered without its chat." });
});

test("teams.search lists matches by message id, and says when there are more", async () => {
  const source = await teams(200, { messages: [{ id: "19:capstone@thread.v2:1765", chatId: "19:capstone@thread.v2", from: "Maya Patel", sentAt: "2026-12-04T15:00:00Z", text: "...the budget is due Friday" }], more: true });

  assert.deepEqual(await source.run("teams.search", { query: "budget from:maya" }), {
    ok: true,
    text: "1 Teams messages matching budget from:maya:\nThese are only the first 1; there are more: narrow the search to see the others.\n19:capstone@thread.v2:1765 | from Maya Patel | 2026-12-04 15:00 UTC | ...the budget is due Friday",
  });
  assert.deepEqual(asked(source.seen), [{ path: "/api/teams/search?query=budget%20from%3Amaya" }]);
});

test("teams.search says when nothing matched, pages a long result, and refuses an empty query", async () => {
  assert.deepEqual(await (await teams(200, { messages: [], more: false })).run("teams.search", { query: "zebra" }), { ok: true, text: "No Teams messages matching zebra." });

  const hits = Array.from({ length: 25 }, (_, index) => ({ id: `19:c@thread.v2:${index}`, chatId: "19:c@thread.v2", from: "Maya Patel", sentAt: "2026-12-04T15:00:00Z", text: "budget ".repeat(60) }));
  const long = await (await teams(200, { messages: hits, more: false })).run("teams.search", { query: "budget" });
  assert.match(long.text, /Call again with "skip": \d+ to read on\.$/);

  const blank = await teams(200, { messages: [], more: false });
  assert.deepEqual(await blank.run("teams.search", { query: "  " }), { ok: false, text: "query must be a search of 1 to 500 characters." });
  assert.deepEqual(asked(blank.seen), []);
});

test("teams.send posts to a chat by its id or link, and gives the chat's link", async () => {
  const source = await teams(200, { ok: true, id: "19:capstone@thread.v2:1765000000009" });

  const sent = await source.run("teams.send", { chat: "19:capstone@thread.v2", text: "On it." });
  assert.deepEqual(sent, { ok: true, text: "Sent the Teams message: https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0" });
  await source.run("teams.send", { chat: "https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0?tenantId=t1", text: "On it." });
  await source.run("teams.send", { id: "19:capstone@thread.v2:1765000000002", text: "On it." });
  assert.deepEqual(asked(source.seen), [
    { path: "/api/teams/chats/19%3Acapstone%40thread.v2/messages", body: { text: "On it." } },
    { path: "/api/teams/chats/19%3Acapstone%40thread.v2/messages", body: { text: "On it." } },
    { path: "/api/teams/messages/19%3Acapstone%40thread.v2%3A1765000000002/message", body: { text: "On it." } },
  ]);
});

test("teams.send needs exactly one of chat or id, and a chat shaped like one", async () => {
  const source = await teams(200, { ok: true });
  const either = "Give exactly one of chat (a chat id from teams.chats) or id (a message id).";

  assert.deepEqual(await source.run("teams.send", { text: "Hi" }), { ok: false, text: either });
  assert.deepEqual(await source.run("teams.send", { chat: "19:a@thread.v2", id: "19:a@thread.v2:1", text: "Hi" }), { ok: false, text: either });
  assert.match((await source.run("teams.send", { chat: "C0123ABC", text: "Hi" })).text, /^chat must be a Teams chat id/);
  assert.deepEqual(asked(source.seen), []);
});

test("teams.send's target is checked before the person is asked to approve it", () => {
  const check = (args: Record<string, Json>) => TEAMS_TOOLS.find((tool) => tool.name === "teams.send")?.check?.(args);
  const either = "Give exactly one of chat (a chat id from teams.chats) or id (a message id).";
  assert.equal(check({ text: "Hi" }), either);
  assert.equal(check({ chat: "19:a@thread.v2", id: "19:a@thread.v2:1", text: "Hi" }), either);
  assert.match(check({ chat: "C0123ABC", text: "Hi" }) ?? "", /^chat must be a Teams chat id/);
  assert.match(check({ id: "not-an-id", text: "Hi" }) ?? "", /^id must be a Teams message id/);
  assert.equal(check({ chat: "19:a@thread.v2", text: " " }), "text must not be empty.");
  assert.equal(check({ chat: "19:a@thread.v2", text: "Hi" }), null);
});

test("teams.send says plainly when Teams refused, and when the message may or may not have been sent", async () => {
  assert.deepEqual(await (await teams(403, { error: "Teams refused to send this message (HTTP 403): Not a member." })).run("teams.send", { chat: "19:a@thread.v2", text: "Hi" }), { ok: false, text: "Teams refused to send this message (HTTP 403): Not a member." });
  assert.deepEqual(await (await teams(502, { error: "Teams could not send this message (HTTP 500). Please try again." })).run("teams.send", { chat: "19:a@thread.v2", text: "Hi" }), {
    ok: null,
    text: "Whether the Teams message was sent is unknown: check Teams. Teams could not send this message (HTTP 500). Please try again.",
  });
});

test("teams.chats is not sent words longer than 200 characters", async () => {
  const source = await teams(200, { chats: [] });
  assert.deepEqual(await source.run("teams.chats", { query: "x".repeat(201) }), { ok: false, text: "query must be at most 200 characters." });
  assert.deepEqual(source.seen, []);
});

test("teams.api shows a message's reactions without Graph's metadata, and Graph's refusal in its words", async () => {
  const path = "/v1.0/chats/19:abc@thread.v2/messages/1712345678901";
  const message = { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#x", id: "1712345678901", etag: "1712345678901", from: { user: { "@odata.type": "#microsoft.graph.teamworkUserIdentity", id: "u2", displayName: "Ana" } }, body: { contentType: "text", content: "Lunch?" }, reactions: [{ reactionType: "like", user: { user: { displayName: null, id: "u3" } } }], attachments: [], mentions: [] };
  const result = await run("teams.api", { path }, 200, { answer: message });
  assert.deepEqual(result.seen.map((seen) => seen.path), [`/api/teams/api?${new URLSearchParams({ path })}`]);
  assert.equal(result.text, "id: 1712345678901\netag: 1712345678901\nfrom:\n  user:\n    id: u2\n    displayName: Ana\nbody:\n  contentType: text\n  content: Lunch?\nreactions:\n  - reactionType: like\n    user:\n      user:\n        id: u3");
  const refused = await run("teams.api", { path: "/v1.0/me/joinedTeams" }, 403, { error: "Teams refused to read that (HTTP 403): Missing scope permissions on the request." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "Teams refused to read that (HTTP 403): Missing scope permissions on the request." });
});

test("teams.api takes Graph's next-page link as it is, and no address on another host", async () => {
  const next = "https://graph.microsoft.com/v1.0/chats/19:abc@thread.v2/messages?$top=50&$skiptoken=x1";
  const result = await run("teams.api", { path: next }, 200, { answer: { value: [] } });
  assert.deepEqual(result.seen.map((seen) => seen.path), [`/api/teams/api?${new URLSearchParams({ path: "/v1.0/chats/19:abc@thread.v2/messages?$top=50&$skiptoken=x1" })}`]);
  for (const path of ["https://evil.example/v1.0/me/chats", "https://graph.microsoft.com@evil.example/v1.0/me/chats"]) {
    const refused = await run("teams.api", { path }, 200, { answer: {} });
    assert.deepEqual({ ok: refused.ok, seen: refused.seen.length }, { ok: false, seen: 0 }, path);
  }
});
