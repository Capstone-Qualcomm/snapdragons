import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createTeamsServer } from "./server.ts";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "snapdragons-teams-"));

let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { Origin: "http://localhost:5173", ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}

const servers = new Set<Server>();
const appOrigin = "http://localhost:5173";

async function startServer(fetchImpl: typeof fetch) {
  const server = createTeamsServer({
    port: 0,
    appUrl: `${appOrigin}/snapdragons`,
    clientId: "test-client",
    clientSecret: "test-secret",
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

function fakeMicrosoft(graph: (url: URL, init?: RequestInit) => Response | undefined = () => undefined) {
  const tokenRequests: URLSearchParams[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/common/oauth2/v2.0/token") {
      const body = new URLSearchParams(String(init.body ?? ""));
      tokenRequests.push(body);
      const refreshing = body.get("grant_type") === "refresh_token";
      return Response.json({
        access_token: refreshing ? "refreshed-access-token" : "private-access-token",
        refresh_token: refreshing ? "rotated-refresh-token" : "private-refresh-token",
        expires_in: refreshing ? 3600 : 3600,
      });
    }
    if (url.pathname === "/v1.0/me") return Response.json({ id: "u1", displayName: "Sam Tester", mail: "sam@example.com" });
    const response = graph(url, init);
    if (response) return response;
    throw new Error(`Unexpected Microsoft request: ${url}`);
  };
  return { fetchImpl, tokenRequests };
}

async function connectTeams(base: string) {
  const start = await fetch(base + "/auth/teams/start", { redirect: "manual" });
  const authorizeUrl = new URL(start.headers.get("location")!);
  assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
  const callback = await fetch(base + `/auth/teams/callback?state=${authorizeUrl.searchParams.get("state")}&code=test`, { redirect: "manual" });
  return callback;
}

test("signs in with Microsoft and reports the connected user", async () => {
  const { fetchImpl } = fakeMicrosoft();
  const base = await startServer(fetchImpl);

  const callback = await connectTeams(base);
  assert.equal(callback.headers.get("location"), `${appOrigin}/snapdragons/today?teams=connected`);
  const { teams } = await (await fetch(base + "/api/teams/connection")).json() as { teams: Record<string, unknown> };
  assert.equal(teams.connected, true);
  assert.equal(teams.enabled, true);
  assert.equal(teams.user, "Sam Tester");
});

test("refreshes an expired access token before loading messages", async () => {
  const calls: string[] = [];
  const microsoft = fakeMicrosoft((url, init) => {
    if (url.pathname === "/v1.0/me/chats") {
      calls.push(new Headers(init?.headers).get("Authorization") ?? "");
      return Response.json({ value: [] });
    }
    return undefined;
  });
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/common/oauth2/v2.0/token") {
      const body = new URLSearchParams(String(init.body ?? ""));
      microsoft.tokenRequests.push(body);
      const refreshing = body.get("grant_type") === "refresh_token";
      return Response.json({
        access_token: refreshing ? "refreshed-access-token" : "private-access-token",
        refresh_token: "private-refresh-token",
        expires_in: refreshing ? 3600 : 0,
      });
    }
    return microsoft.fetchImpl(input, init);
  };
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  assert.equal((await fetch(base + "/api/teams/messages")).status, 200);
  assert.deepEqual(microsoft.tokenRequests.map((request) => request.get("grant_type")), ["authorization_code", "refresh_token"]);
  assert.equal(calls[0], "Bearer refreshed-access-token");
  assert.equal(microsoft.tokenRequests[1].get("refresh_token"), "private-refresh-token");
});

test("selects recent group mentions across pages and the latest inbound direct message", async () => {
  const now = Date.now();
  const date = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const chats = [
    { id: "old-chat", chatType: "group", topic: "Old", lastMessagePreview: { createdDateTime: new Date(now - 8 * 24 * 60 * 60_000).toISOString() } },
    { id: "group1", chatType: "group", topic: "Project", lastMessagePreview: { createdDateTime: date(2) } },
    { id: "direct1", chatType: "oneOnOne", topic: null, lastMessagePreview: { createdDateTime: date(1) } },
  ];
  let directPageRequests = 0;
  const graph = (url: URL) => {
    if (url.pathname === "/v1.0/me/chats") {
      assert.equal(url.searchParams.get("$top"), "50");
      assert.equal(url.searchParams.get("$expand"), "lastMessagePreview");
      assert.equal(url.searchParams.get("$orderby"), "lastMessagePreview/createdDateTime desc");
      return Response.json({ value: chats });
    }
    if (url.pathname.endsWith("/group1/messages")) {
      if (url.searchParams.get("page") === "2") return Response.json({ value: [
        { id: "mention1", createdDateTime: date(30), from: { user: { id: "u2", displayName: "Jordan" } }, body: { content: "Hi <b>Sam</b>" }, mentions: [{ mentioned: { user: { id: "u1" } } }] },
        { id: "too-old", createdDateTime: date(8 * 24 * 60), from: { user: { id: "u2" } }, mentions: [{ mentioned: { user: { id: "u1" } } }] },
      ] });
      return Response.json({
        value: [{ id: "not-mention", createdDateTime: date(5), from: { user: { id: "u2" } }, body: { content: "Hello" }, mentions: [] }],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/chats/group1/messages?page=2",
      });
    }
    if (url.pathname.endsWith("/direct1/messages")) {
      directPageRequests++;
      if (url.searchParams.get("page") === "2") return Response.json({ value: [
        { id: "older-inbound", createdDateTime: date(15), from: { user: { id: "u3", displayName: "Morgan" } }, body: { content: "Older message" } },
      ] });
      return Response.json({
        value: [
          { id: "latest-inbound", createdDateTime: date(1), from: { user: { id: "u2", displayName: "Taylor" } }, body: { content: "Thanks &amp; welcome" } },
          { id: "older-self", createdDateTime: date(10), from: { user: { id: "u1" } } },
        ],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/chats/direct1/messages?page=2",
      });
    }
    return undefined;
  };
  const { fetchImpl } = fakeMicrosoft(graph);
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const { messages } = await (await fetch(base + "/api/teams/messages")).json() as { messages: Array<{ id: string; kind: string; from: string; text: string; where: string }> };
  assert.deepEqual(messages.map(({ id, kind, from, text, where }) => [id, kind, from, text, where]), [
    ["direct1:latest-inbound", "dm", "Taylor", "Thanks & welcome", "Direct chat"],
    ["group1:mention1", "mention", "Jordan", "Hi Sam", "Project"],
  ]);
  assert.equal(directPageRequests, 1, "should not request older pages for a direct chat");
});

test("loads the 40 most recent chats by last-message preview and skips previews older than a week", async () => {
  const now = Date.now();
  const date = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const chats = [
    ...Array.from({ length: 44 }, (_, index) => ({
      id: `recent-${index}`,
      chatType: index % 2 ? "group" : "oneOnOne",
      topic: null,
      lastMessagePreview: { createdDateTime: date(index) },
    })),
    { id: "old-chat", chatType: "group", topic: "Old", lastMessagePreview: { createdDateTime: new Date(now - 8 * 24 * 60 * 60_000).toISOString() } },
  ];
  const requested: string[] = [];
  const { fetchImpl } = fakeMicrosoft((url) => {
    if (url.pathname === "/v1.0/me/chats") return Response.json({ value: chats });
    const messagePath = url.pathname.match(/\/me\/chats\/([^/]+)\/messages$/);
    if (messagePath) {
      requested.push(messagePath[1]);
      return Response.json({ value: [] });
    }
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  assert.equal((await fetch(base + "/api/teams/messages")).status, 200);
  assert.deepEqual(requested, Array.from({ length: 40 }, (_, index) => `recent-${index}`));
  assert.equal(requested.includes("old-chat"), false);
});

test("posts a message to the Teams chat that owns the selected message", async () => {
  let graphCall: { url: URL; init?: RequestInit } | undefined;
  const { fetchImpl } = fakeMicrosoft((url, init) => {
    if (url.pathname === "/v1.0/chats/19%3Achat%40thread.v2/messages" && init?.method === "POST") {
      graphCall = { url, init };
      return Response.json({ id: "sent1" }, { status: 201 });
    }
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const response = await fetch(base + "/api/teams/messages/19%3Achat%40thread.v2%3Am1/message", {
    method: "POST",
    body: JSON.stringify({ text: "  I’ll review the release note.  " }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, id: "19:chat@thread.v2:sent1" });
  assert.ok(graphCall);
  assert.equal(graphCall.url.pathname, "/v1.0/chats/19%3Achat%40thread.v2/messages");
  assert.equal(new Headers(graphCall.init?.headers).get("Authorization"), "Bearer private-access-token");
  assert.deepEqual(JSON.parse(String(graphCall.init?.body)), { body: { contentType: "text", content: "I’ll review the release note." } });
});

test("rejects a blank Teams message without calling Microsoft Graph", async () => {
  let sendCalls = 0;
  const { fetchImpl } = fakeMicrosoft((url, init) => {
    if (url.pathname.endsWith("/messages") && init?.method === "POST") {
      sendCalls++;
      return Response.json({ id: "sent1" }, { status: 201 });
    }
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const response = await fetch(base + "/api/teams/messages/chat%3Am1/message", {
    method: "POST",
    body: JSON.stringify({ text: "   " }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Message must be text." });
  assert.equal(sendCalls, 0);
});

test("passes on a send Teams refused, and reports a failed send as a failure", async () => {
  const answers: Record<string, Response> = {
    "m403": Response.json({ error: { code: "Forbidden", message: "Missing scope permissions on the request." } }, { status: 403 }),
    "m401": new Response(null, { status: 401 }),
    "m500": new Response("busy", { status: 500 }),
  };
  let current = "";
  const { fetchImpl } = fakeMicrosoft((url, init) => (url.pathname === "/v1.0/chats/19%3Achat%40thread.v2/messages" && init?.method === "POST" ? answers[current] : undefined));
  const base = await startServer(fetchImpl);
  await connectTeams(base);
  const sendAs = async (messageId: string) => {
    current = messageId;
    const response = await fetch(base + `/api/teams/messages/${encodeURIComponent(`19:chat@thread.v2:${messageId}`)}/message`, { method: "POST", body: JSON.stringify({ text: "Hi" }) });
    return [response.status, ((await response.json()) as { error: string }).error];
  };

  assert.deepEqual(await sendAs("m403"), [403, "Teams refused to send this message (HTTP 403): Missing scope permissions on the request."]);
  assert.deepEqual(await sendAs("m401"), [401, "Teams authorization expired. Reconnect Teams."]);
  assert.deepEqual(await sendAs("m500"), [502, "Teams could not send this message (HTTP 500). Please try again."]);
});

test("refuses a send to something that is not a Teams chat id without calling Microsoft Graph", async () => {
  const { fetchImpl } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const response = await fetch(base + `/api/teams/messages/${encodeURIComponent("../../me:1")}/message`, { method: "POST", body: JSON.stringify({ text: "Hi" }) });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Teams chat could not be identified." });
});

const sam = { userId: "u1", displayName: "Sam Tester" };
const graphChats = [
  {
    id: "19:u1_u2@unq.gbl.spaces",
    chatType: "oneOnOne",
    topic: null,
    webUrl: "https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0?tenantId=t1",
    members: [sam, { userId: "u2", displayName: "Maya Patel" }],
    lastMessagePreview: { createdDateTime: "2026-12-06T10:00:00Z", messageType: "message", from: { user: { id: "u2", displayName: "Maya Patel" } }, body: { content: "<p>See you at&nbsp;3</p>" } },
  },
  {
    id: "19:capstone@thread.v2",
    chatType: "group",
    topic: "Capstone team",
    members: [sam, { userId: "u2", displayName: "Maya Patel" }, { userId: "u3", displayName: "Jordan Lee" }],
    lastUpdatedDateTime: "2026-12-01T09:00:00Z",
    lastMessagePreview: { createdDateTime: "2026-12-05T09:00:00Z", messageType: "systemEventMessage", body: { content: "<systemEventMessage/>" } },
  },
];

async function getJson(path: string) {
  const response = await fetch(path);
  return [response.status, await response.json()] as const;
}

test("lists the person's chats with the other members' names and the last message", async () => {
  let request: URL | undefined;
  const { fetchImpl } = fakeMicrosoft((url) => {
    if (url.pathname !== "/v1.0/me/chats") return undefined;
    request = url;
    return Response.json({ value: graphChats });
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const [status, body] = await getJson(base + "/api/teams/chats");

  assert.equal(status, 200);
  assert.equal(request?.searchParams.get("$top"), "50");
  assert.equal(request?.searchParams.get("$expand"), "members,lastMessagePreview");
  assert.equal(request?.searchParams.get("$orderby"), "lastMessagePreview/createdDateTime desc");
  assert.deepEqual(body, {
    me: "Sam Tester",
    chats: [
      {
        id: "19:u1_u2@unq.gbl.spaces", kind: "oneOnOne", topic: null, members: ["Maya Patel"], lastActivity: "2026-12-06T10:00:00Z",
        preview: { from: "Maya Patel", text: "See you at 3" }, url: "https://teams.microsoft.com/l/chat/19%3Au1_u2%40unq.gbl.spaces/0?tenantId=t1",
      },
      {
        id: "19:capstone@thread.v2", kind: "group", topic: "Capstone team", members: ["Maya Patel", "Jordan Lee"], lastActivity: "2026-12-05T09:00:00Z",
        preview: null, url: "https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0",
      },
    ],
  });
});

test("finds chats by every word of the query in the topic or a member's name", async () => {
  const { fetchImpl } = fakeMicrosoft((url) => (url.pathname === "/v1.0/me/chats" ? Response.json({ value: graphChats }) : undefined));
  const base = await startServer(fetchImpl);
  await connectTeams(base);
  const ids = async (query: string) => ((await getJson(base + `/api/teams/chats?query=${encodeURIComponent(query)}`))[1] as { chats: Array<{ id: string }> }).chats.map((chat) => chat.id);

  assert.deepEqual(await ids("maya"), ["19:u1_u2@unq.gbl.spaces", "19:capstone@thread.v2"]);
  assert.deepEqual(await ids("CAPSTONE jordan"), ["19:capstone@thread.v2"]);
  assert.deepEqual(await ids("sam"), [], "the person's own name matches no chat");
});

test("reads at most two pages of chats, only from Microsoft Graph", async () => {
  const pages: string[] = [];
  const page = (n: number, next?: string) => Response.json({
    value: Array.from({ length: 50 }, (_, index) => ({ id: `19:p${n}c${index}@thread.v2`, chatType: "group", members: [] })),
    "@odata.nextLink": next,
  });
  const { fetchImpl } = fakeMicrosoft((url) => {
    if (url.pathname !== "/v1.0/me/chats") return undefined;
    const n = url.searchParams.get("page") ?? "1";
    pages.push(n);
    return n === "1" ? page(1, "https://graph.microsoft.com/v1.0/me/chats?page=2") : page(2, "https://graph.microsoft.com/v1.0/me/chats?page=3");
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const [, body] = await getJson(base + "/api/teams/chats");
  assert.equal((body as { chats: unknown[] }).chats.length, 100);
  assert.deepEqual(pages, ["1", "2"]);

  const elsewhere = fakeMicrosoft((url) => (url.pathname === "/v1.0/me/chats" ? Response.json({ value: [], "@odata.nextLink": "https://example.com/steal" }) : undefined));
  const otherBase = await startServer(elsewhere.fetchImpl);
  await connectTeams(otherBase);
  assert.deepEqual(await getJson(otherBase + "/api/teams/chats"), [502, { error: "Microsoft Graph returned an unexpected page URL." }]);
});

test("stops asking for more chats when Graph keeps sending empty pages that point to more", async () => {
  let pages = 0;
  const { fetchImpl } = fakeMicrosoft((url) => {
    if (url.pathname !== "/v1.0/me/chats") return undefined;
    pages += 1;
    return Response.json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/chats?page=2" });
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  assert.deepEqual(await getJson(base + "/api/teams/chats"), [200, { me: "Sam Tester", chats: [] }]);
  assert.ok(pages <= 5, `asked Graph for ${pages} pages`);
});

test("passes on a chat list Teams refused, and a failure as 502", async () => {
  let answer = new Response(null, { status: 500 });
  const { fetchImpl } = fakeMicrosoft((url) => (url.pathname === "/v1.0/me/chats" ? answer : undefined));
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  assert.deepEqual(await getJson(base + "/api/teams/chats"), [502, { error: "Teams could not load your chats (HTTP 500). Please try again." }]);
  answer = Response.json({ error: { message: "Insufficient privileges." } }, { status: 403 });
  assert.deepEqual(await getJson(base + "/api/teams/chats"), [403, { error: "Teams refused to load your chats (HTTP 403): Insufficient privileges." }]);
  assert.deepEqual(await getJson(base + `/api/teams/chats?query=${"a".repeat(201)}`), [400, { error: "query must be at most 200 characters." }]);
});

test("reads one chat's messages newest first, skipping system events and deleted messages", async () => {
  const requests: URL[] = [];
  const { fetchImpl } = fakeMicrosoft((url) => {
    if (url.pathname === "/v1.0/chats/19%3Acapstone%40thread.v2") { requests.push(url); return Response.json(graphChats[1]); }
    if (url.pathname === "/v1.0/chats/19%3Acapstone%40thread.v2/messages") {
      requests.push(url);
      return Response.json({
        value: [
          { id: "3", messageType: "message", createdDateTime: "2026-12-06T10:00:00Z", from: { user: { id: "u2", displayName: "Maya Patel" } }, body: { content: "<div>@Sam can you <b>review</b>?</div>" }, mentions: [{ mentioned: { user: { id: "u1" } } }] },
          { id: "2", messageType: "systemEventMessage", createdDateTime: "2026-12-06T09:00:00Z", body: { content: "<systemEventMessage/>" } },
          { id: "1", messageType: "message", createdDateTime: "2026-12-06T08:00:00Z", deletedDateTime: "2026-12-06T08:30:00Z", from: { user: { id: "u3" } } },
          { id: "0", messageType: "message", createdDateTime: "2026-12-06T07:00:00.5Z", from: { application: { displayName: "Planner" } }, body: { content: "Task due" } },
        ],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/chats/19:capstone@thread.v2/messages?$skiptoken=x",
      });
    }
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const [status, body] = await getJson(base + `/api/teams/chats/${encodeURIComponent("19:capstone@thread.v2")}/messages?before=2026-12-07T00:00:00Z`);

  assert.equal(status, 200);
  const messagesRequest = requests.find((url) => url.pathname.endsWith("/messages"))!;
  assert.equal(messagesRequest.searchParams.get("$top"), "50");
  assert.equal(messagesRequest.searchParams.get("$orderby"), "createdDateTime desc");
  assert.equal(messagesRequest.searchParams.get("$filter"), "createdDateTime lt 2026-12-07T00:00:00.000Z");
  assert.equal(requests.find((url) => !url.pathname.endsWith("/messages"))?.searchParams.get("$expand"), "members");
  assert.deepEqual(body, {
    chat: { id: "19:capstone@thread.v2", kind: "group", topic: "Capstone team", members: ["Maya Patel", "Jordan Lee"], lastActivity: "2026-12-05T09:00:00Z", preview: null, url: "https://teams.microsoft.com/l/chat/19%3Acapstone%40thread.v2/0" },
    messages: [
      { id: "19:capstone@thread.v2:3", from: "Maya Patel", sentAt: "2026-12-06T10:00:00Z", text: "@Sam can you review ?", mentionsMe: true },
      { id: "19:capstone@thread.v2:0", from: "Planner", sentAt: "2026-12-06T07:00:00.5Z", text: "Task due", mentionsMe: false },
    ],
    olderBefore: "2026-12-06T07:00:00.500Z",
  });
});

test("reading a chat refuses a bad id or time, passes on Teams' refusal, and says when there is nothing older", async () => {
  let messages: Response = Response.json({ value: [] });
  const { fetchImpl } = fakeMicrosoft((url) => {
    if (url.pathname === "/v1.0/chats/19%3Agone%40thread.v2") return Response.json({ error: { message: "Chat not found." } }, { status: 404 });
    if (url.pathname === "/v1.0/chats/19%3Aquiet%40thread.v2") return Response.json({ id: "19:quiet@thread.v2", chatType: "group", members: [] });
    if (url.pathname.endsWith("/messages")) return messages;
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);
  const read = (id: string, query = "") => getJson(base + `/api/teams/chats/${encodeURIComponent(id)}/messages${query}`);

  assert.deepEqual(await read("19:quiet@thread.v2"), [200, {
    chat: { id: "19:quiet@thread.v2", kind: "group", topic: null, members: [], lastActivity: null, preview: null, url: "https://teams.microsoft.com/l/chat/19%3Aquiet%40thread.v2/0" },
    messages: [],
    olderBefore: null,
  }]);
  messages = Response.json({ value: [] });
  assert.deepEqual(await read("19:gone@thread.v2"), [404, { error: "Teams refused to load this chat (HTTP 404): Chat not found." }]);
  assert.deepEqual(await read("../me"), [400, { error: "Teams chat could not be identified." }]);
  assert.deepEqual(await read("19:quiet@thread.v2", "?before=yesterday"), [400, { error: "before must be a date and time, like 2026-12-01T09:00:00Z." }]);
});

test("posts a message to a chat by its id", async () => {
  let sent: unknown;
  const { fetchImpl } = fakeMicrosoft((url, init) => {
    if (url.pathname === "/v1.0/chats/19%3Au1_u2%40unq.gbl.spaces/messages" && init?.method === "POST") {
      sent = JSON.parse(String(init.body));
      return Response.json({ id: "1765000000000" }, { status: 201 });
    }
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);
  const post = (id: string, body: unknown) => fetch(base + `/api/teams/chats/${encodeURIComponent(id)}/messages`, { method: "POST", body: JSON.stringify(body) });

  const response = await post("19:u1_u2@unq.gbl.spaces", { text: " On my way " });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, id: "19:u1_u2@unq.gbl.spaces:1765000000000" });
  assert.deepEqual(sent, { body: { contentType: "text", content: "On my way" } });

  sent = undefined;
  const blank = await post("19:u1_u2@unq.gbl.spaces", { text: "" });
  assert.deepEqual([blank.status, await blank.json()], [400, { error: "Message must be text." }]);
  const elsewhere = await post("19:u1_u2@unq.gbl.spaces/../../me", { text: "Hi" });
  assert.deepEqual([elsewhere.status, await elsewhere.json()], [400, { error: "Teams chat could not be identified." }]);
  assert.equal(sent, undefined);
});

test("searches the person's chat messages with Microsoft Search", async () => {
  let request: { url: URL; init?: RequestInit } | undefined;
  let answer = () => Response.json({
    value: [{
      searchTerms: ["budget"],
      hitsContainers: [{
        hits: [
          { hitId: "a", summary: "...the <c0>budget</c0> is due Friday", resource: { id: "1765", chatId: "19:capstone@thread.v2", createdDateTime: "2026-12-04T15:00:00Z", from: { emailAddress: { name: "Maya Patel" } } } },
          { hitId: "b", summary: "channel <c0>budget</c0>", resource: { id: "1766", channelIdentity: { teamId: "t", channelId: "c" } } },
        ],
        total: 2,
        moreResultsAvailable: true,
      }],
    }],
  });
  const { fetchImpl } = fakeMicrosoft((url, init) => {
    if (url.pathname !== "/v1.0/search/query") return undefined;
    request = { url, init };
    return answer();
  });
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const [status, body] = await getJson(base + `/api/teams/search?query=${encodeURIComponent(" budget from:maya ")}`);

  assert.equal(status, 200);
  assert.equal(request?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(request?.init?.body)), { requests: [{ entityTypes: ["chatMessage"], query: { queryString: "budget from:maya" }, from: 0, size: 25 }] });
  assert.deepEqual(body, {
    messages: [{ id: "19:capstone@thread.v2:1765", chatId: "19:capstone@thread.v2", from: "Maya Patel", sentAt: "2026-12-04T15:00:00Z", text: "...the budget is due Friday" }],
    more: true,
  });

  answer = () => Response.json({ value: [{ searchTerms: [], hitsContainers: [{ total: 0, moreResultsAvailable: false }] }] });
  assert.deepEqual(await getJson(base + "/api/teams/search?query=nothing"), [200, { messages: [], more: false }]);
  answer = () => Response.json({ error: { message: "Access denied." } }, { status: 403 });
  assert.deepEqual(await getJson(base + "/api/teams/search?query=budget"), [403, { error: "Teams refused to search your chats (HTTP 403): Access denied." }]);
  answer = () => new Response("", { status: 503 });
  assert.deepEqual(await getJson(base + "/api/teams/search?query=budget"), [502, { error: "Teams could not search your chats (HTTP 503). Please try again." }]);
  assert.deepEqual(await getJson(base + "/api/teams/search?query=%20"), [400, { error: "query must be 1 to 500 characters." }]);
});

test("answers 401 with the reconnect words when Microsoft refuses to refresh the sign-in, for a read and a change", async () => {
  const sentToTeams: string[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/common/oauth2/v2.0/token") {
      // The sign-in gives a token that has already run out; refreshing it is refused.
      if (new URLSearchParams(String(init.body ?? "")).get("grant_type") === "refresh_token") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: "old", refresh_token: "r", expires_in: 0 });
    }
    if (url.pathname === "/v1.0/me") return Response.json({ id: "u1", displayName: "Sam Tester", mail: "sam@example.com" });
    sentToTeams.push(url.pathname);
    throw new Error(`Unexpected Microsoft request: ${url}`);
  };
  const base = await startServer(fetchImpl);

  await connectTeams(base);
  const read = await fetch(base + "/api/teams/chats");
  assert.deepEqual([read.status, (await read.json()).error], [401, "Teams authorization expired. Reconnect Teams."]);
  await connectTeams(base);
  const write = await fetch(base + `/api/teams/chats/${encodeURIComponent("19:chat@thread.v2")}/messages`, { method: "POST", body: JSON.stringify({ text: "Hi" }) });
  assert.deepEqual([write.status, (await write.json()).error], [401, "Teams authorization expired. Reconnect Teams."]);
  assert.deepEqual(sentToTeams, []);
});

test("a send whose sign-in could not be refreshed is refused, not reported as maybe sent", async () => {
  const sentToTeams: string[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/common/oauth2/v2.0/token") {
      // Microsoft fails to refresh for a reason that does not mean signing in again.
      if (new URLSearchParams(String(init.body ?? "")).get("grant_type") === "refresh_token") return Response.json({ error: "temporarily_unavailable" }, { status: 500 });
      return Response.json({ access_token: "old", refresh_token: "r", expires_in: 0 });
    }
    if (url.pathname === "/v1.0/me") return Response.json({ id: "u1", displayName: "Sam Tester", mail: "sam@example.com" });
    sentToTeams.push(url.pathname);
    throw new Error(`Unexpected Microsoft request: ${url}`);
  };
  const base = await startServer(fetchImpl);
  await connectTeams(base);

  const write = await fetch(base + `/api/teams/chats/${encodeURIComponent("19:chat@thread.v2")}/messages`, { method: "POST", body: JSON.stringify({ text: "Hi" }) });
  assert.deepEqual([write.status, (await write.json()).error], [424, "Teams could not refresh the sign-in. Try again."]);
  assert.deepEqual(sentToTeams, []);
});

const apiRead = (path: string) => `/api/teams/api?${new URLSearchParams({ path })}`;

test("reads a chat's members from Graph with a GET and passes Graph's JSON back", async () => {
  const members = { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#x", "@odata.count": 2, value: [{ displayName: "Ana" }, { displayName: "Sam Tester" }] };
  const asked: Array<[string, string]> = [];
  const graph = fakeMicrosoft((url, init) => {
    if (!url.pathname.endsWith("/members")) return undefined;
    asked.push([init?.method ?? "GET", url.href]);
    return Response.json(members);
  });
  const base = await startServer(graph.fetchImpl);
  await connectTeams(base);
  // A chat id as Graph gives it, @ and all, and the same id encoded.
  const response = await fetch(base + apiRead("/v1.0/chats/19:abc@thread.v2/members?$select=displayName"));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: members });
  assert.equal((await fetch(base + apiRead("/v1.0/chats/19%3Aabc%40thread.v2/members"))).status, 200);
  assert.deepEqual(asked, [["GET", "https://graph.microsoft.com/v1.0/chats/19:abc@thread.v2/members?$select=displayName"], ["GET", "https://graph.microsoft.com/v1.0/chats/19%3Aabc%40thread.v2/members"]]);
});

test("refuses a Graph path outside /v1.0/me and /v1.0/chats, the billed export, or one that could leave Graph, without asking Graph", async () => {
  let asked = 0;
  const graph = fakeMicrosoft((url) => {
    if (url.pathname !== "/v1.0/me") asked += 1;
    return Response.json({});
  });
  const base = await startServer(graph.fetchImpl);
  await connectTeams(base);
  asked = 0;
  const refused: Array<[string, RegExp]> = [
    ["/v1.0/teams/t1/channels", /Only paths under \/v1\.0\/me\/ or \/v1\.0\/chats\//],
    ["/v1.0/chats", /Only paths under/],
    ["/v1.0/me/chats/getAllMessages", /billed export/],
    ["/v1.0/chats/getAllMessages", /billed export/],
    ["/v1.0/chats/getAllMessag%65s", /billed export/],
    ["/v1.0/chats/getAllMessag%2565s", /billed export/],
    ["//user@graph.microsoft.com/v1.0/me", /not a full address/],
    ["/v1.0/chats/x/../../users", /must not contain \.\./],
    ["//graph.microsoft.com.evil.example/v1.0/me", /not a full address/],
  ];
  for (const [path, words] of refused) {
    const response = await fetch(base + apiRead(path));
    assert.equal(response.status, 400, path);
    assert.match((await response.json()).error, words, path);
  }
  assert.equal(asked, 0);
});

test("Graph's refusal of a Teams read comes back in its words; a failure is 502; a huge answer is not passed on", async () => {
  let answer = Response.json({ error: { message: "Missing scope permissions on the request." } }, { status: 403 });
  const graph = fakeMicrosoft((url) => (url.pathname.startsWith("/v1.0/me/joinedTeams") ? answer : undefined));
  const base = await startServer(graph.fetchImpl);
  await connectTeams(base);
  const read = async () => {
    const response = await fetch(base + apiRead("/v1.0/me/joinedTeams"));
    return [response.status, (await response.json()).error];
  };

  assert.deepEqual(await read(), [403, "Teams refused to read that (HTTP 403): Missing scope permissions on the request."]);
  answer = new Response("busy", { status: 503 });
  assert.equal((await read())[0], 502);
  answer = Response.json({ value: "x".repeat(1024 * 1024) });
  assert.deepEqual(await read(), [502, "Teams' answer is over 1 MB, too large to pass on: ask for fewer fields or a smaller page."]);
});
