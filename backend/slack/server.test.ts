import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createSlackServer } from "./server.ts";
import { SLACK_READS } from "./slack-api.ts";

// Save connected sessions in a temp folder instead of the repo's .data.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "snapdragons-slack-"));

// Send the session cookie and the app's Origin like a browser, so one test is one browser.
let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { Origin: "http://localhost:5173", ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}

const servers = new Set<Server>();

async function startServer(fetchImpl?: typeof fetch) {
  const server = createSlackServer({
    port: 0,
    clientId: "test-client",
    clientSecret: "test-secret",
    appUrl: "http://localhost:5173/snapdragons",
    fetch: fetchImpl,
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  servers.clear();
  cookie = "";
});

const connectingSlack: typeof fetch = async () => Response.json({ ok: true, authed_user: { id: "U1", access_token: "private-token" } });

async function connectSlack(base: string) {
  const start = await fetch(base + "/auth/slack/start", { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return fetch(base + `/auth/slack/callback?state=${state}&code=test`, { redirect: "manual" });
}

type SlackCall = { method: string; params: Record<string, string>; body: Record<string, unknown> | null };
type SlackReply = Record<string, unknown> | ((params: Record<string, string>) => Record<string, unknown>);

// A connected Slack whose Web API answers each method from replies. Every call is recorded.
async function startSlack(replies: Record<string, SlackReply>) {
  const calls: SlackCall[] = [];
  const base = await startServer(async (input, init) => {
    const url = new URL(String(input));
    const method = url.pathname.replace("/api/", "");
    if (method === "oauth.v2.access") return Response.json({ ok: true, authed_user: { id: "U1", access_token: "private-token" } });
    const params = Object.fromEntries(url.searchParams);
    calls.push({ method, params, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = replies[method];
    if (!reply) throw new Error(`Unexpected Slack request: ${method}`);
    return Response.json(typeof reply === "function" ? reply(params) : reply);
  });
  await connectSlack(base);
  return { base, calls, called: (method: string) => calls.filter((call) => call.method === method) };
}

const people: Record<string, string> = { U1: "Pranav", U2: "Maya", U3: "Sam" };
const usersInfo: SlackReply = ({ user }) => (people[user] ? { ok: true, user: { id: user, profile: { display_name: people[user] } } } : { ok: false, error: "user_not_found" });
const permalinks: SlackReply = ({ channel, message_ts }) => ({ ok: true, permalink: `https://team.slack.com/archives/${channel}/p${message_ts.replace(".", "")}` });

async function post(base: string, path: string, body: unknown) {
  return fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("searches Slack and names each match's author, conversation and thread", async () => {
  const slack = await startSlack({
    "search.messages": { ok: true, messages: { paging: { total: 240 }, matches: [
      { user: "U2", username: "maya", ts: "1796000000.000200", text: "deploy is done <@U1>", channel: { id: "C1", name: "dev" }, permalink: "https://team.slack.com/archives/C1/p1796000000000200?thread_ts=1796000000.000100&cid=C1" },
      { user: "U3", username: "sam", ts: "1796000000.000100", text: "deploy?", channel: { id: "D9", name: "U3" }, permalink: "https://team.slack.com/archives/D9/p1796000000000100" },
      { user: "U7", username: "old.account", ts: "1796000000.000050", text: "hi", channel: { id: "G5", name: "mpdm-maya--sam-1", is_mpim: true }, permalink: "" },
    ] } },
    "users.info": usersInfo,
  });

  const response = await fetch(slack.base + "/api/slack/search?query=" + encodeURIComponent("in:#dev deploy"));
  assert.equal(response.status, 200);
  assert.deepEqual(slack.called("search.messages")[0].params, { query: "in:#dev deploy", sort: "timestamp", sort_dir: "desc", count: "100" });
  const { total, messages } = await response.json();
  assert.equal(total, 240);
  assert.deepEqual(messages[0], {
    id: "C1:1796000000.000200", from: "Maya", sentAt: "2026-11-30T00:53:20.000Z", text: "deploy is done @you", replies: 0,
    channelId: "C1", where: "#dev", url: "https://team.slack.com/archives/C1/p1796000000000200?thread_ts=1796000000.000100&cid=C1", threadId: "C1:1796000000.000100",
  });
  assert.equal(messages[1].where, "direct message with Sam");
  assert.equal(messages[1].threadId, null);
  assert.deepEqual([messages[2].where, messages[2].from], ["group direct message", "old.account"]);
  assert.equal(slack.called("users.info").length, 3, "each person is looked up once");
});

test("refuses a Slack search without a query, before asking Slack", async () => {
  const slack = await startSlack({});
  for (const query of ["", "   ", "x".repeat(1001)]) {
    const response = await fetch(slack.base + "/api/slack/search?query=" + encodeURIComponent(query));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /query must be/);
  }
  assert.equal(slack.calls.length, 0);
});

test("passes on what Slack said, with a status that says whether to reconnect, change the request or retry", async () => {
  const cases: Array<[Record<string, unknown> | "unreachable", number, RegExp]> = [
    [{ ok: false, error: "token_revoked" }, 401, /Reconnect Slack/],
    [{ ok: false, error: "ratelimited" }, 429, /Try again in a minute/],
    [{ ok: false, error: "missing_scope" }, 403, /^Slack has not given this app the permission it needs for this\.$/],
    [{ ok: false, error: "missing_scope", needed: "channels:history" }, 403, /^Slack has not given this app the permission it needs for this\. It needs channels:history\.$/],
    [{ ok: false, error: "not_in_channel" }, 403, /not a member of that channel/],
    [{ ok: false, error: "invalid_arguments" }, 400, /Slack refused the request \(invalid_arguments\)/],
    [{ ok: false, error: "internal_error" }, 502, /Slack failed \(internal_error\)/],
    ["unreachable", 502, /could not be reached/],
  ];
  for (const [answer, status, words] of cases) {
    const slack = await startSlack(answer === "unreachable" ? {} : { "chat.postMessage": answer });
    const response = await post(slack.base, "/api/slack/messages/C1%3A1796000000.000100/message", { text: "hi" });
    assert.equal(response.status, status, JSON.stringify(answer));
    assert.match((await response.json()).error, words);
  }
});

test("reads the whole thread a message is in, oldest first, from a reply in it", async () => {
  const thread = [
    { user: "U2", ts: "1796000000.000100", thread_ts: "1796000000.000100", reply_count: 1, text: "Ship it?" },
    { user: "U1", ts: "1796000000.000200", thread_ts: "1796000000.000100", text: "Yes &amp; today" },
    { bot_profile: { name: "Deploy bot" }, ts: "1796000000.000300", thread_ts: "1796000000.000100", text: "Deployed" },
  ];
  const slack = await startSlack({
    // As real Slack does: asked with a reply's ts, it gives only that reply.
    "conversations.replies": ({ ts }) => ({ ok: true, has_more: false, messages: ts === thread[0].ts ? thread : thread.filter((message) => message.ts === ts) }),
    "users.info": usersInfo,
    "chat.getPermalink": permalinks,
  });

  const response = await fetch(slack.base + "/api/slack/messages/" + encodeURIComponent("C1:1796000000.000200") + "/thread");
  assert.equal(response.status, 200);
  assert.deepEqual(slack.called("conversations.replies").map((call) => call.params.ts), ["1796000000.000200", "1796000000.000100"]);
  const read = await response.json();
  assert.equal(read.threaded, true);
  assert.equal(read.url, "https://team.slack.com/archives/C1/p1796000000000100");
  assert.deepEqual(read.messages.map((message: { id: string; from: string; text: string; replies: number }) => [message.id, message.from, message.text, message.replies]), [
    ["C1:1796000000.000100", "Maya", "Ship it?", 1],
    ["C1:1796000000.000200", "you", "Yes & today", 0],
    ["C1:1796000000.000300", "Deploy bot", "Deployed", 0],
  ]);
});

test("gives a message with no thread with the five messages before it", async () => {
  const slack = await startSlack({
    "conversations.replies": { ok: true, messages: [{ user: "U2", ts: "1796000000.000300", text: "Lunch?" }] },
    "conversations.history": { ok: true, messages: [{ user: "U2", ts: "1796000000.000300", text: "Lunch?" }, { user: "U3", ts: "1796000000.000100", text: "Hungry" }] },
    "users.info": usersInfo,
    "chat.getPermalink": permalinks,
  });

  const thread = await (await fetch(slack.base + "/api/slack/messages/C1%3A1796000000.000300/thread")).json();
  assert.deepEqual(slack.called("conversations.history")[0].params, { channel: "C1", latest: "1796000000.000300", inclusive: "true", limit: "6" });
  assert.equal(thread.threaded, false);
  assert.deepEqual(thread.messages.map((message: { text: string }) => message.text), ["Hungry", "Lunch?"]);
});

test("refuses a message id that is not Slack's channel:timestamp, before asking Slack", async () => {
  const slack = await startSlack({});
  for (const id of ["C1", "C1:abc", "c1:1796000000.000100", "C1:1796000000.000100/../x", "%E0%A4%A"]) {
    assert.equal((await fetch(slack.base + "/api/slack/messages/" + encodeURIComponent(id) + "/thread")).status, 400, id);
  }
  assert.equal(slack.calls.length, 0);
});

test("reads a conversation's history between two times, newest first", async () => {
  const slack = await startSlack({
    "conversations.history": { ok: true, has_more: true, messages: [
      { user: "U3", ts: "1796000000.000200", text: "second", reply_count: 4 },
      { user: "U2", ts: "1796000000.000100", text: "first" },
    ] },
    "users.info": usersInfo,
  });

  const response = await fetch(slack.base + "/api/slack/conversations/C1/messages?before=1796000001&after=1795000000.5");
  assert.equal(response.status, 200);
  assert.deepEqual(slack.called("conversations.history")[0].params, { channel: "C1", limit: "100", latest: "1796000001", oldest: "1795000000.5" });
  const history = await response.json();
  assert.equal(history.more, true);
  assert.deepEqual(history.messages.map((message: { id: string; from: string; replies: number }) => [message.id, message.from, message.replies]), [["C1:1796000000.000200", "Sam", 4], ["C1:1796000000.000100", "Maya", 0]]);
});

test("refuses a conversation id or time that is not Slack's, before asking Slack", async () => {
  const slack = await startSlack({});
  assert.equal((await fetch(slack.base + "/api/slack/conversations/c1/messages")).status, 400);
  assert.equal((await fetch(slack.base + "/api/slack/conversations/C1%2F..%2Fx/messages")).status, 400);
  const badTime = await fetch(slack.base + "/api/slack/conversations/C1/messages?before=yesterday");
  assert.equal(badTime.status, 400);
  assert.match((await badTime.json()).error, /before must be a Slack time/);
  assert.equal(slack.calls.length, 0);
});

test("finds people by any of their names, with the direct message you already have with them", async () => {
  const slack = await startSlack({
    "users.list": ({ cursor }) => cursor === "page2"
      ? { ok: true, members: [{ id: "U4", name: "mchen", profile: { real_name: "Maya Chen", display_name: "", title: "Designer" } }], response_metadata: { next_cursor: "" } }
      : { ok: true, members: [
        { id: "U2", name: "maya", profile: { real_name: "Maya Patel", display_name: "Maya" } },
        { id: "U5", name: "maya-bot", is_bot: true, profile: { real_name: "Maya bot" } },
        { id: "U6", name: "maya.old", deleted: true, profile: { real_name: "Maya Old" } },
        { id: "U3", name: "sam", profile: { real_name: "Sam Lee" } },
      ], response_metadata: { next_cursor: "page2" } },
    "users.info": { ok: true, user: { id: "U1", name: "pranav", profile: { real_name: "Pranav Karthik", display_name: "Pranav" } } },
    "conversations.list": { ok: true, channels: [{ id: "D2", user: "U2" }, { id: "D3", user: "U3" }] },
  });

  const response = await fetch(slack.base + "/api/slack/people?name=%40MAYA");
  assert.equal(response.status, 200);
  assert.deepEqual(slack.called("users.list").map((call) => call.params), [{ limit: "200" }, { limit: "200", cursor: "page2" }]);
  assert.deepEqual(slack.called("conversations.list")[0].params, { types: "im", exclude_archived: "true", limit: "200" });
  const found = await response.json();
  assert.deepEqual(found.me, { id: "U1", handle: "pranav", realName: "Pranav Karthik", displayName: "Pranav", title: "" });
  assert.equal(found.complete, true);
  assert.deepEqual(found.people, [
    { id: "U2", handle: "maya", realName: "Maya Patel", displayName: "Maya", title: "", dm: "D2" },
    { id: "U4", handle: "mchen", realName: "Maya Chen", displayName: "", title: "Designer", dm: null },
  ]);
});

test("refuses a people lookup without a name, before asking Slack", async () => {
  const slack = await startSlack({});
  assert.equal((await fetch(slack.base + "/api/slack/people")).status, 400);
  assert.equal((await fetch(slack.base + "/api/slack/people?name=" + "x".repeat(101))).status, 400);
  assert.equal(slack.calls.length, 0);
});

test("posts in a conversation by its id and answers with the new message's link", async () => {
  const slack = await startSlack({ "chat.postMessage": { ok: true, channel: "C1", ts: "1796000000.000900" }, "chat.getPermalink": permalinks });

  const response = await post(slack.base, "/api/slack/conversations/C1/message", { text: "  Deployed.  " });
  assert.equal(response.status, 200);
  assert.deepEqual(slack.called("chat.postMessage")[0].body, { channel: "C1", text: "Deployed." });
  assert.deepEqual(await response.json(), { ok: true, ts: "1796000000.000900", channel: "C1", url: "https://team.slack.com/archives/C1/p1796000000000900" });
});

test("still posts in a message's conversation, not its thread, for the Today page", async () => {
  const slack = await startSlack({ "chat.postMessage": { ok: true, ts: "1796000000.000900" }, "chat.getPermalink": { ok: false, error: "message_not_found" } });

  const response = await post(slack.base, "/api/slack/messages/" + encodeURIComponent("D2:1796000000.000100") + "/message", { text: "On it" });
  assert.equal(response.status, 200, "a missing link does not fail a message that was sent");
  assert.deepEqual(slack.called("chat.postMessage")[0].body, { channel: "D2", text: "On it" });
  assert.equal((await response.json()).ts, "1796000000.000900");
});

test("replies in the thread of a message, under the thread's first message", async () => {
  const slack = await startSlack({
    "conversations.replies": { ok: true, messages: [{ ts: "1796000000.000100", thread_ts: "1796000000.000100", reply_count: 3 }] },
    "chat.postMessage": { ok: true, ts: "1796000000.000900" },
    "chat.getPermalink": permalinks,
  });

  const response = await post(slack.base, "/api/slack/messages/" + encodeURIComponent("C1:1796000000.000300") + "/reply", { text: "Done" });
  assert.equal(response.status, 200);
  assert.deepEqual(slack.called("conversations.replies")[0].params, { channel: "C1", ts: "1796000000.000300", limit: "1" });
  assert.deepEqual(slack.called("chat.postMessage")[0].body, { channel: "C1", text: "Done", thread_ts: "1796000000.000100" });
});

test("refuses a message that is empty or too long for Slack, or a bad message id, before asking Slack", async () => {
  const slack = await startSlack({});
  for (const body of [{}, { text: "  " }, { text: "x".repeat(40_001) }]) {
    assert.equal((await post(slack.base, "/api/slack/messages/C1%3A1796000000.000100/message", body)).status, 400);
  }
  assert.equal((await post(slack.base, "/api/slack/messages/C1/message", { text: "hi" })).status, 400);
  assert.equal(slack.calls.length, 0);
});

test("turns Slack on when it connects", async () => {
  const base = await startServer(connectingSlack);
  const callback = await connectSlack(base);
  assert.equal(callback.headers.get("location"), "http://localhost:5173/snapdragons/today?slack=connected");
  const { slack } = await (await fetch(base + "/api/slack/connection")).json();
  assert.equal(slack.enabled, true);
});

test("sends a sign-in with an unknown state back as invalid_state", async () => {
  const base = await startServer(connectingSlack);
  const callback = await fetch(base + "/auth/slack/callback?state=unknown&code=test", { redirect: "manual" });
  assert.equal(callback.headers.get("location"), "http://localhost:5173/snapdragons/today?slack=invalid_state");
});

test("records a disconnected Slack fetch as a failed sync", async () => {
  const base = await startServer();
  assert.equal((await fetch(base + "/api/slack/messages")).status, 401);
  const activity = await (await fetch(base + "/api/slack/activity")).json();
  assert.equal(activity.events[0].status, 401);
  assert.equal(activity.events[0].count, null);
});

test("records the count from a successful Slack fetch", async () => {
  const fakeSlack: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/oauth.v2.access") return Response.json({ ok: true, authed_user: { id: "U1", access_token: "private-token" } });
    if (path === "/api/search.messages") return Response.json({ ok: true, messages: { matches: [] } });
    if (path === "/api/conversations.list") return Response.json({ ok: true, channels: [] });
    throw new Error(`Unexpected Slack request: ${path}`);
  };
  const base = await startServer(fakeSlack);
  await connectSlack(base);

  assert.equal((await fetch(base + "/api/slack/messages")).status, 200);
  const activity = await (await fetch(base + "/api/slack/activity")).json();
  assert.equal(activity.events[0].status, 200);
  assert.equal(activity.events[0].count, 0);
  assert.equal(JSON.stringify(activity).includes("private-token"), false);

  await fetch(base + "/api/slack/connection/enabled", { method: "POST", body: JSON.stringify({ enabled: false }) });
  assert.equal((await fetch(base + "/api/slack/messages")).status, 403);
  const disabled = await (await fetch(base + "/api/slack/activity")).json();
  assert.equal(disabled.events[0].status, 403);
  assert.equal(disabled.events[0].count, null);
});

test("records a Slack upstream failure without exposing the error in activity", async () => {
  const fakeSlack: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/oauth.v2.access") return Response.json({ ok: true, authed_user: { id: "U1", access_token: "private-token" } });
    if (path === "/api/search.messages") return Response.json({ ok: false, error: "private upstream detail" });
    throw new Error(`Unexpected Slack request: ${path}`);
  };
  const base = await startServer(fakeSlack);
  await connectSlack(base);

  assert.equal((await fetch(base + "/api/slack/messages")).status, 502);
  const activity = await (await fetch(base + "/api/slack/activity")).json();
  assert.equal(activity.events[0].status, 502);
  assert.equal(activity.events[0].count, null);
  assert.equal(JSON.stringify(activity).includes("private upstream detail"), false);
});

test("rejects a POST from another site", async () => {
  const base = await startServer(connectingSlack);
  await connectSlack(base);
  const response = await fetch(base + "/api/slack/connection/disconnect", { method: "POST", headers: { Origin: "https://attacker.example" } });
  assert.equal(response.status, 403);
  assert.equal((await (await fetch(base + "/api/slack/connection")).json()).slack.connected, true);
});

test("gives each browser its own Slack connection", async () => {
  const base = await startServer(connectingSlack);
  await connectSlack(base);
  const otherBrowser = { headers: { cookie: `sid=${"b".repeat(64)}` } };

  assert.equal((await (await fetch(base + "/api/slack/connection")).json()).slack.connected, true);
  assert.equal((await (await globalThis.fetch(base + "/api/slack/connection", otherBrowser)).json()).slack.connected, false);
  assert.equal((await globalThis.fetch(base + "/api/slack/messages", otherBrowser)).status, 401);
});

test("keeps a Slack connection after the server restarts", async () => {
  await connectSlack(await startServer(connectingSlack));
  const restarted = await startServer(connectingSlack);

  const { slack } = await (await fetch(restarted + "/api/slack/connection")).json();
  assert.equal(slack.connected, true);
  assert.equal(slack.enabled, true);
});

test("accepts a session cookie the server has not seen and only sets one when missing", async () => {
  const base = await startServer();
  const unseen = await globalThis.fetch(base + "/api/slack/connection", { headers: { cookie: `sid=${"a".repeat(64)}` } });
  const fresh = await globalThis.fetch(base + "/api/slack/connection");

  assert.equal(unseen.status, 200);
  assert.equal(unseen.headers.get("set-cookie"), null);
  assert.match(fresh.headers.get("set-cookie") ?? "", /^sid=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);
});

const apiRead = (path: string) => `/api/slack/api?${new URLSearchParams({ path })}`;

test("calls one of Slack's reads with a GET and its parameters, and passes Slack's JSON back", async () => {
  const history = { ok: true, messages: [{ user: "U2", text: "Shipping today", ts: "1712345678.000100", reactions: [{ name: "tada", users: ["U3"], count: 1 }] }], has_more: false };
  const slack = await startSlack({ "conversations.history": history });
  const response = await fetch(slack.base + apiRead("/conversations.history?channel=C0123ABC&latest=1712345678.000100&inclusive=true&limit=1"));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: history });
  assert.deepEqual(slack.calls, [{ method: "conversations.history", params: { channel: "C0123ABC", latest: "1712345678.000100", inclusive: "true", limit: "1" }, body: null }]);
});

test("every allowed Slack read reaches Slack", async () => {
  const slack = await startSlack(Object.fromEntries(SLACK_READS.map((method) => [method, { ok: true }])));
  for (const method of SLACK_READS) assert.equal((await fetch(slack.base + apiRead(`/${method}`))).status, 200, method);
  assert.deepEqual(slack.calls.map((call) => call.method), SLACK_READS);
});

test("refuses every Slack method that is not an allowed read, before asking Slack, and says it is not a read", async () => {
  const slack = await startSlack({});
  const writes = [
    "chat.postMessage", "chat.postEphemeral", "chat.update", "chat.delete", "chat.meMessage", "chat.scheduleMessage", "chat.deleteScheduledMessage", "chat.unfurl",
    "conversations.join", "conversations.leave", "conversations.open", "conversations.close", "conversations.create", "conversations.archive", "conversations.invite",
    "conversations.kick", "conversations.mark", "conversations.rename", "conversations.setTopic", "conversations.setPurpose",
    "reactions.add", "reactions.remove", "pins.add", "pins.remove", "stars.add", "files.delete", "files.upload", "reminders.add",
    "users.setPresence", "users.profile.set", "dnd.setSnooze", "auth.revoke", "rtm.connect", "apps.uninstall",
    // Reads this app's scopes do not cover: left out so the model is not taught to fail.
    "reactions.get", "reactions.list", "pins.list", "users.profile.get", "users.lookupByEmail", "team.info", "files.list",
  ];
  for (const method of writes) {
    const response = await fetch(slack.base + apiRead(`/${method}?channel=C1&text=hi`));
    assert.equal(response.status, 400, method);
    const said = (await response.json()).error;
    assert.ok(said.startsWith(`"${method}" is not one of the Slack reads allowed here. Only these methods can be called: auth.test, `), said);
    assert.ok(said.endsWith("A change to Slack goes through slack.send, with the person's approval."), said);
  }
  const odd: Array<[string, RegExp]> = [
    ["/conversations.history/../chat.postMessage", /must not contain \.\./],
    ["/conversations.history/", /is not one of the Slack reads/],
    ["/CONVERSATIONS.HISTORY", /is not one of the Slack reads/],
    ["/conversations.history?token=xoxp-1", /leave token out/],
    ["https://slack.com/api/chat.postMessage", /not a full address/],
    ["/chat.postMessage%3Fx", /is not one of the Slack reads/],
  ];
  for (const [path, words] of odd) {
    const response = await fetch(slack.base + apiRead(path));
    assert.equal(response.status, 400, path);
    assert.match((await response.json()).error, words, path);
  }
  assert.equal(slack.calls.length, 0);
});

test("a Slack read refused for a missing permission says which one; one that is not JSON is not passed on", async () => {
  const slack = await startSlack({ "conversations.info": { ok: false, error: "missing_scope", needed: "channels:read" } });
  const refused = await fetch(slack.base + apiRead("/conversations.info?channel=C1"));
  assert.deepEqual([refused.status, (await refused.json()).error], [403, "Slack has not given this app the permission it needs for this. It needs channels:read."]);

  const html = await startServer(async (input) => (String(input).includes("oauth.v2.access") ? Response.json({ ok: true, authed_user: { id: "U1", access_token: "t" } }) : new Response("<html>", { headers: { "content-type": "text/html" } })));
  await connectSlack(html);
  const response = await fetch(html + apiRead("/auth.test"));
  assert.deepEqual([response.status, (await response.json()).error], [502, "Slack answered with something other than JSON (text/html), which cannot be passed on: ask for a JSON resource."]);
});
