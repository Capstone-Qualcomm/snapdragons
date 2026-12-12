import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, test } from "node:test";
import { createOutlookServer } from "./server.ts";

// Save connected sessions in a temp folder instead of the repo's .data.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "snapdragons-outlook-"));

// Send the session cookie back like a browser, so one test is one browser.
let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}

const servers = new Set<Server>();
const appOrigin = "http://localhost:5173";

async function startServer(fetchImpl: typeof fetch): Promise<string> {
  const server = createOutlookServer({
    port: 0,
    appUrl: `${appOrigin}/snapdragons`,
    clientId: "test-client",
    clientSecret: "test-secret",
    fetch: fetchImpl,
  });
  servers.add(server);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all([...servers].map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
  servers.clear();
  cookie = "";
});

type GraphCall = { method: string; path: string; params: URLSearchParams; body: string | null };

// Microsoft sign-in and Graph, with the mail routes a test needs. Every call is recorded.
function fakeMicrosoft(mail: (call: GraphCall, url: URL) => Response | undefined = () => undefined) {
  const calls: GraphCall[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const call = { method: init.method ?? "GET", path: url.pathname, params: url.searchParams, body: typeof init.body === "string" ? init.body : null };
    calls.push(call);
    if (url.pathname === "/common/oauth2/v2.0/token") {
      return Response.json({ access_token: "private-token", refresh_token: "refresh", expires_in: 3600 });
    }
    if (url.pathname === "/v1.0/me") return Response.json({ id: "u1", displayName: "Sam Tester", mail: "sam@example.com" });
    const response = mail(call, url);
    if (response) return response;
    throw new Error(`Unexpected Microsoft request: ${call.method} ${url}`);
  };
  return { fetchImpl, calls };
}

async function connectOutlook(base: string) {
  const start = await fetch(base + "/auth/outlook/start", { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  return fetch(base + `/auth/outlook/callback?state=${state}&code=test`, { redirect: "manual" });
}

function post(base: string, path: string, body?: unknown, origin = appOrigin) {
  return fetch(base + path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const unread = (id: string, isRead = false) => ({
  id, isRead, subject: `Subject ${id}`, receivedDateTime: "2026-10-30T15:00:00Z", from: { emailAddress: { name: `Sender ${id}` } },
});

test("turns Outlook on when it connects and shows who signed in", async () => {
  const base = await startServer(fakeMicrosoft().fetchImpl);
  const callback = await connectOutlook(base);
  assert.equal(callback.headers.get("location"), `${appOrigin}/snapdragons/today?outlook=connected`);

  const { outlook } = await (await fetch(base + "/api/outlook/connection")).json() as { outlook: Record<string, unknown> };
  assert.equal(outlook.connected, true);
  assert.equal(outlook.enabled, true);
  assert.equal(outlook.user, "Sam Tester");
});

test("lists unread messages from every page and leaves out read ones", async () => {
  const { fetchImpl } = fakeMicrosoft((call, url) => {
    if (call.path !== "/v1.0/me/mailFolders/inbox/messages") return undefined;
    if (url.searchParams.get("page") === "2") return Response.json({ value: [unread("m3")] });
    return Response.json({
      value: [unread("m1"), unread("m2", true)],
      "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?page=2",
    });
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const { messages } = await (await fetch(base + "/api/outlook/messages")).json() as { messages: Array<{ id: string; from: string }> };
  assert.deepEqual(messages.map(({ id, from }) => [id, from]), [["m1", "Sender m1"], ["m3", "Sender m3"]]);
});

test("refuses a next page outside Microsoft Graph", async () => {
  const { fetchImpl } = fakeMicrosoft((call) => call.path === "/v1.0/me/mailFolders/inbox/messages"
    ? Response.json({ value: [unread("m1")], "@odata.nextLink": "https://attacker.example/steal" })
    : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  assert.equal((await fetch(base + "/api/outlook/messages")).status, 502);
});

test("sends a reply as escaped HTML and marks the message read", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => {
    if (call.path === "/v1.0/me/messages/m1/reply") return new Response(null, { status: 202 });
    if (call.path === "/v1.0/me/messages/m1" && call.method === "PATCH") return Response.json({});
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const response = await post(base, "/api/outlook/messages/m1/reply", { comment: "Sounds good <b>Tuesday</b>\n\nThanks" });
  assert.deepEqual(await response.json(), { ok: true, markedRead: true });
  const reply = JSON.parse(calls.find((call) => call.path.endsWith("/reply"))!.body!);
  assert.equal(reply.message.body.content, "<p>Sounds good &lt;b&gt;Tuesday&lt;/b&gt;</p><p>Thanks</p>");
  assert.equal(calls.find((call) => call.method === "PATCH")!.body, JSON.stringify({ isRead: true }));
});

test("a reply that was sent is not reported as failed when marking it read fails", async () => {
  const { fetchImpl } = fakeMicrosoft((call) => {
    if (call.path === "/v1.0/me/messages/m1/reply") return new Response(null, { status: 202 });
    if (call.method === "PATCH") return new Response(null, { status: 503 });
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const response = await post(base, "/api/outlook/messages/m1/reply", { comment: "On it" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, markedRead: false });
});

test("rejects a blank reply without sending anything", async () => {
  const { fetchImpl, calls } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  assert.equal((await post(base, "/api/outlook/messages/m1/reply", { comment: "   " })).status, 400);
  assert.equal(calls.length, before);
});

test("deletes a message, but not while Outlook is turned off", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.method === "DELETE" && call.path === "/v1.0/me/messages/m1"
    ? new Response(null, { status: 204 })
    : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  assert.equal((await post(base, "/api/outlook/messages/m1/delete")).status, 200);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);

  await post(base, "/api/outlook/connection/enabled", { enabled: false });
  assert.equal((await post(base, "/api/outlook/messages/m1/delete")).status, 403);
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
});

test("rejects mail changes from other sites", async () => {
  const { fetchImpl, calls } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  for (const path of ["/api/outlook/messages/m1/delete", "/api/outlook/messages/m1/reply", "/api/outlook/send", "/api/outlook/messages/m1/forward", "/api/outlook/messages/m1/mark", "/api/outlook/messages/m1/move"]) {
    assert.equal((await post(base, path, { comment: "hi" }, "https://attacker.example")).status, 403, path);
  }
  assert.equal(calls.length, before);
});

test("takes a mail change only as a POST and a thread only as a GET", async () => {
  // Outlook would accept anything here, so a request that got through would show up in the calls.
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path.startsWith("/v1.0/me/messages/") ? Response.json({ value: [] }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  for (const action of ["delete", "reply", "forward", "mark", "move"]) {
    for (const method of ["HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "GET"]) {
      const response = await fetch(base + `/api/outlook/messages/m1/${action}`, { method, headers: { Origin: "https://attacker.example" } });
      assert.equal(response.status, 404, `${method} ${action}`);
    }
  }
  assert.equal((await post(base, "/api/outlook/messages/m1/thread")).status, 404);
  assert.equal(calls.length, before);
});

test("answers with Outlook's own words and status when it refuses, and 502 when it fails", async () => {
  const { fetchImpl } = fakeMicrosoft((call) => {
    if (call.path === "/v1.0/me/messages/gone/reply") return new Response(null, { status: 404 });
    if (call.path === "/v1.0/me/messages/busy/reply") return Response.json({ error: { message: "Too many requests" } }, { status: 429 });
    if (call.path === "/v1.0/me/messages/down/reply") return new Response(null, { status: 503 });
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const gone = await post(base, "/api/outlook/messages/gone/reply", { comment: "hi" });
  assert.equal(gone.status, 404);
  const busy = await post(base, "/api/outlook/messages/busy/reply", { comment: "hi" });
  assert.equal(busy.status, 429);
  assert.match((await busy.json()).error, /Too many requests/);
  assert.equal((await post(base, "/api/outlook/messages/down/reply", { comment: "hi" })).status, 502);
});

test("a sign-in that cannot be refreshed sends nothing and says so with a 4xx", async () => {
  const graph = fakeMicrosoft();
  // The first token runs out at once; Microsoft's token endpoint then fails the refresh.
  const fetchImpl: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname !== "/common/oauth2/v2.0/token") return graph.fetchImpl(input, init);
    return new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token"
      ? Response.json({ error: "server_error" }, { status: 500 })
      : Response.json({ access_token: "expiring", refresh_token: "refresh", expires_in: 0 });
  };
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = graph.calls.length;

  for (const [path, body] of [["/api/outlook/send", { to: ["lee@example.com"], subject: "Q3", body: "Hi" }], ["/api/outlook/messages/m1/forward", { to: ["lee@example.com"] }]] as const) {
    const response = await post(base, path, body);
    assert.deepEqual([response.status, (await response.json()).error], [424, "Outlook could not refresh the sign-in. Try again."], path);
  }
  assert.equal(graph.calls.length, before);
});

test("refuses a message id that is not shaped like Outlook's before asking Outlook", async () => {
  const { fetchImpl, calls } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  assert.equal((await fetch(base + "/api/outlook/messages/a..b/thread")).status, 400);
  assert.equal((await post(base, "/api/outlook/messages/a%3Fx%3D1/delete")).status, 400);
  assert.equal(calls.length, before);
});

const found = {
  id: "s1", isRead: true, hasAttachments: true, subject: "Q3 plan", receivedDateTime: "2026-12-01T09:00:00Z", bodyPreview: "Here is the plan",
  webLink: "https://outlook.office365.com/owa/?ItemID=s1", from: { emailAddress: { name: "Lee Chen", address: "lee@example.com" } },
  toRecipients: [{ emailAddress: { name: "Sam Tester", address: "sam@example.com" } }, { emailAddress: { address: "ops@example.com" } }],
};

test("searches the whole mailbox with Outlook's search and says who the mailbox belongs to", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path === "/v1.0/me/messages" ? Response.json({ value: [found] }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const response = await fetch(base + `/api/outlook/search?q=${encodeURIComponent('from:lee subject:"q3 plan"')}`);
  assert.deepEqual(await response.json(), {
    messages: [{
      id: "s1", from: "Lee Chen", fromAddress: "lee@example.com", to: ["Sam Tester <sam@example.com>", "ops@example.com"], toCount: 2, subject: "Q3 plan",
      receivedAt: "2026-12-01T09:00:00Z", isRead: true, hasAttachments: true, preview: "Here is the plan", url: "https://outlook.office365.com/owa/?ItemID=s1",
    }],
    more: false,
    me: { name: "Sam Tester", email: "sam@example.com" },
  });
  const { params } = calls.find((call) => call.path === "/v1.0/me/messages")!;
  assert.equal(params.get("$search"), '"from:lee subject:\\"q3 plan\\""');
  assert.equal(params.get("$top"), "50");
  assert.equal(params.has("$filter") || params.has("$orderby"), false);
});

test("refuses an empty, long or multi-line search without asking Outlook", async () => {
  const { fetchImpl, calls } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  for (const query of ["", "q=%20%20", `q=${"a".repeat(501)}`, "q=from%3Alee%0Asubject%3Ax"]) {
    assert.equal((await fetch(base + `/api/outlook/search?${query}`)).status, 400, query);
  }
  assert.equal(calls.length, before);
});

test("passes on a search Outlook refuses as a 400 in its words", async () => {
  const { fetchImpl } = fakeMicrosoft((call) => call.path === "/v1.0/me/messages"
    ? Response.json({ error: { code: "BadRequest", message: "Syntax error at position 4" } }, { status: 400 })
    : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const response = await fetch(base + "/api/outlook/search?q=from%3A");
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Outlook refused to search mail: Syntax error at position 4");
});

test("says when a search or a folder has more than its first 50, without reading on", async () => {
  const next = { "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=2" };
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path === "/v1.0/me/messages" || call.path === "/v1.0/me/mailFolders/inbox/messages" ? Response.json({ value: [found], ...next }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  for (const path of ["/api/outlook/search?q=plan", "/api/outlook/folders/inbox/messages"]) {
    const { messages, more } = await (await fetch(base + path)).json() as { messages: unknown[]; more: boolean };
    assert.deepEqual([messages.length, more], [1, true], path);
  }
  assert.equal(calls.length - before, 2);
});

test("lists one folder newest first, since a date when one is given", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path === "/v1.0/me/mailFolders/sentitems/messages" ? Response.json({ value: [found] }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const { messages } = await (await fetch(base + "/api/outlook/folders/sentitems/messages?since=2026-12-01")).json() as { messages: Array<{ id: string }> };
  assert.deepEqual(messages.map(({ id }) => id), ["s1"]);
  await fetch(base + "/api/outlook/folders/sentitems/messages");
  const [since, newest] = calls.filter((call) => call.path === "/v1.0/me/mailFolders/sentitems/messages").map((call) => call.params);
  assert.equal(since.get("$filter"), "receivedDateTime ge 2026-12-01T00:00:00.000Z");
  assert.equal(since.get("$orderby"), "receivedDateTime desc");
  assert.equal(newest.has("$filter"), false);
});

test("refuses a folder it does not list and a date it cannot read", async () => {
  const { fetchImpl, calls } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;

  for (const path of ["drafts/messages", "inbox%27/messages", "inbox/messages?since=yesterday", "inbox/messages?since=2026-12-01%20or%20true", "inbox/messages?since=2026-02-31"]) {
    assert.equal((await fetch(base + `/api/outlook/folders/${path}`)).status, 400, path);
  }
  assert.equal(calls.length, before);
});

test("says a missing folder is missing, not the message", async () => {
  const { fetchImpl } = fakeMicrosoft((call) => call.path === "/v1.0/me/mailFolders/archive/messages" || call.path === "/v1.0/me/messages/m1/move" ? new Response(null, { status: 404 }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const list = await fetch(base + "/api/outlook/folders/archive/messages");
  assert.deepEqual([list.status, (await list.json()).error], [404, "This Outlook folder could not be found in this mailbox."]);
  const move = await post(base, "/api/outlook/messages/m1/move", { folder: "archive" });
  assert.deepEqual([move.status, (await move.json()).error], [404, "This Outlook message, or the folder to move it to, could not be found. Refresh the list and try again."]);
});

test("reads a conversation with its recipients and attachment names, oldest first", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => {
    if (call.path === "/v1.0/me/messages/m2") return Response.json({ conversationId: "c'1" });
    if (call.path !== "/v1.0/me/messages") return undefined;
    return Response.json({ value: [
      { id: "m2", subject: "Re: Q3", receivedDateTime: "2026-12-02T09:00:00Z", from: { emailAddress: { name: "Sam Tester", address: "sam@example.com" } }, uniqueBody: { content: "Thanks" }, toRecipients: [{ emailAddress: { name: "Lee Chen", address: "lee@example.com" } }], attachments: [] },
      { id: "m1", subject: "Q3", receivedDateTime: "2026-12-01T09:00:00Z", from: { emailAddress: { name: "Lee Chen", address: "lee@example.com" } }, uniqueBody: { content: "Plan attached" },
        ccRecipients: [{ emailAddress: { name: "Ops", address: "ops@example.com" } }], attachments: [{ name: "plan.pdf", isInline: false }, { name: "logo.png", isInline: true }] },
    ] });
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const { messages, me } = await (await fetch(base + "/api/outlook/messages/m2/thread")).json() as { messages: Array<Record<string, unknown>>; me: unknown };
  assert.deepEqual(messages.map(({ id, to, cc, attachments }) => ({ id, to, cc, attachments })), [
    { id: "m1", to: [], cc: ["Ops <ops@example.com>"], attachments: ["plan.pdf"] },
    { id: "m2", to: ["Lee Chen <lee@example.com>"], cc: [], attachments: [] },
  ]);
  assert.deepEqual(me, { name: "Sam Tester", email: "sam@example.com" });
  const { params } = calls.find((call) => call.path === "/v1.0/me/messages")!;
  assert.equal(params.get("$filter"), "conversationId eq 'c''1'");
  assert.equal(params.get("$expand"), "attachments($select=name,isInline)");
});

test("sends a new email as escaped HTML to and cc the addresses given", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path === "/v1.0/me/sendMail" ? new Response(null, { status: 202 }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const response = await post(base, "/api/outlook/send", { to: ["lee@example.com"], cc: ["ops@example.com"], subject: "Q3", body: "Plan <v2>\n\nSam" });
  assert.deepEqual(await response.json(), { ok: true });
  const sent = calls.find((call) => call.path === "/v1.0/me/sendMail")!;
  assert.equal(sent.method, "POST");
  assert.deepEqual(JSON.parse(sent.body!), {
    message: {
      subject: "Q3",
      body: { contentType: "HTML", content: "<p>Plan &lt;v2&gt;</p><p>Sam</p>" },
      toRecipients: [{ emailAddress: { address: "lee@example.com" } }],
      ccRecipients: [{ emailAddress: { address: "ops@example.com" } }],
    },
    saveToSentItems: true,
  });
});

test("refuses an email with a bad address, no subject or no text, without sending", async () => {
  const { fetchImpl, calls } = fakeMicrosoft();
  const base = await startServer(fetchImpl);
  await connectOutlook(base);
  const before = calls.length;
  const email = { to: ["lee@example.com"], subject: "Q3", body: "Hi" };

  for (const bad of [
    { ...email, to: undefined }, { ...email, to: [] }, { ...email, to: "lee@example.com" }, { ...email, to: ["Lee <lee@example.com>"] },
    { ...email, to: ["lee@example.com, ops@example.com"] }, { ...email, to: Array(51).fill("lee@example.com") }, { ...email, cc: ["ops"] },
    { ...email, subject: " " }, { ...email, subject: "s".repeat(256) }, { ...email, body: "" },
  ]) {
    assert.equal((await post(base, "/api/outlook/send", bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(calls.length, before);
});

test("replies to everyone on an email when asked", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => {
    if (call.path === "/v1.0/me/messages/m1/replyAll") return new Response(null, { status: 202 });
    if (call.method === "PATCH") return Response.json({});
    return undefined;
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  assert.deepEqual(await (await post(base, "/api/outlook/messages/m1/reply", { comment: "All set", replyAll: true })).json(), { ok: true, markedRead: true });
  assert.equal(calls.filter((call) => call.path.endsWith("/replyAll")).length, 1);
  assert.equal((await post(base, "/api/outlook/messages/m1/reply", { comment: "All set", replyAll: "yes" })).status, 400);
});

test("forwards an email with an optional comment", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path === "/v1.0/me/messages/m1/forward" ? new Response(null, { status: 202 }) : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  assert.equal((await post(base, "/api/outlook/messages/m1/forward", { to: ["lee@example.com"], comment: "FYI <b>Q3</b>\nSam" })).status, 200);
  assert.equal((await post(base, "/api/outlook/messages/m1/forward", { to: ["lee@example.com"] })).status, 200);
  const [withComment, without] = calls.filter((call) => call.path.endsWith("/forward")).map((call) => JSON.parse(call.body!));
  // A comment, not a message body: a body would replace the forwarded email.
  assert.deepEqual(withComment, { comment: "<p>FYI &lt;b&gt;Q3&lt;/b&gt;<br>Sam</p>", toRecipients: [{ emailAddress: { address: "lee@example.com" } }] });
  assert.deepEqual(without, { toRecipients: [{ emailAddress: { address: "lee@example.com" } }] });

  assert.equal((await post(base, "/api/outlook/messages/m1/forward", { to: [] })).status, 400);
  assert.equal((await post(base, "/api/outlook/messages/m1/forward", { to: ["lee@example.com"], comment: 3 })).status, 400);
  assert.equal(calls.filter((call) => call.path.endsWith("/forward")).length, 2);
});

test("marks an email read or unread and flagged or not", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => {
    if (call.method !== "PATCH") return undefined;
    return call.path === "/v1.0/me/messages/m1" ? Response.json({ id: "m1", subject: "Q3 plan" }) : new Response(null, { status: 404 });
  });
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  assert.deepEqual(await (await post(base, "/api/outlook/messages/m1/mark", { read: false, flagged: true })).json(), { ok: true, subject: "Q3 plan" });
  assert.equal((await post(base, "/api/outlook/messages/m1/mark", { flagged: false })).status, 200);
  assert.deepEqual(calls.filter((call) => call.method === "PATCH").map((call) => JSON.parse(call.body!)), [
    { isRead: false, flag: { flagStatus: "flagged" } },
    { flag: { flagStatus: "notFlagged" } },
  ]);
  assert.equal((await post(base, "/api/outlook/messages/gone/mark", { read: true })).status, 404);

  for (const bad of [{}, { read: "no" }, { flagged: null }]) {
    assert.equal((await post(base, "/api/outlook/messages/m1/mark", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(calls.filter((call) => call.method === "PATCH").length, 3);
});

test("moves an email to Archive and gives its new id, link and subject", async () => {
  const { fetchImpl, calls } = fakeMicrosoft((call) => call.path === "/v1.0/me/messages/m1/move"
    ? Response.json({ id: "m1-archived", subject: "Q3 plan", webLink: "https://outlook.office365.com/owa/?ItemID=m1-archived" }, { status: 201 })
    : undefined);
  const base = await startServer(fetchImpl);
  await connectOutlook(base);

  const response = await post(base, "/api/outlook/messages/m1/move", { folder: "archive" });
  assert.deepEqual(await response.json(), { ok: true, id: "m1-archived", url: "https://outlook.office365.com/owa/?ItemID=m1-archived", subject: "Q3 plan" });
  assert.deepEqual(JSON.parse(calls.find((call) => call.path.endsWith("/move"))!.body!), { destinationId: "archive" });

  assert.equal((await post(base, "/api/outlook/messages/m1/move", { folder: "deleteditems" })).status, 400);
  assert.equal(calls.filter((call) => call.path.endsWith("/move")).length, 1);
});

test("keeps an Outlook connection after the server restarts", async () => {
  const { fetchImpl } = fakeMicrosoft((call) => call.path === "/v1.0/me/mailFolders/inbox/messages" ? Response.json({ value: [] }) : undefined);
  await connectOutlook(await startServer(fetchImpl));
  const restarted = await startServer(fetchImpl);

  const { outlook } = await (await fetch(restarted + "/api/outlook/connection")).json() as { outlook: { user: string | null } };
  assert.equal(outlook.user, "Sam Tester");
  assert.equal((await fetch(restarted + "/api/outlook/messages")).status, 200);
});

const apiRead = (path: string) => `/api/outlook/api?${new URLSearchParams({ path })}`;

test("reads a path under /v1.0/me in Graph with a GET and passes Graph's JSON back", async () => {
  const folder = { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#x", id: "AAMk", displayName: "Inbox", unreadItemCount: 7 };
  const graph = fakeMicrosoft((call) => (call.path === "/v1.0/me/mailFolders/inbox" ? Response.json(folder) : undefined));
  const base = await startServer(graph.fetchImpl);
  await connectOutlook(base);
  const response = await fetch(base + apiRead("/v1.0/me/mailFolders/inbox?$select=displayName,unreadItemCount"));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: folder });
  const asked = graph.calls.filter((call) => call.path === "/v1.0/me/mailFolders/inbox");
  assert.deepEqual(asked.map((call) => [call.method, call.params.get("$select"), call.body]), [["GET", "displayName,unreadItemCount", null]]);
});

test("refuses a Graph path outside /v1.0/me, or one that could leave Graph, without asking Graph", async () => {
  const graph = fakeMicrosoft();
  const base = await startServer(graph.fetchImpl);
  await connectOutlook(base);
  const before = graph.calls.length;
  const refused: Array<[string, RegExp]> = [
    ["/v1.0/users/someone%40example.com/messages", /Only paths under \/v1\.0\/me\//],
    ["/beta/me/messages", /Only paths under/],
    ["/v1.0/meeting", /Only paths under/],
    ["/v1.0/me/../users", /must not contain \.\./],
    ["/v1.0/me/%2E%2E/users", /must not contain \.\./],
    ["https://graph.microsoft.com/v1.0/me", /not a full address/],
    ["/v1.0/me/messages?$filter=from/emailAddress/address eq 'a@b.com'", /must not contain spaces/],
  ];
  for (const [path, words] of refused) {
    const response = await fetch(base + apiRead(path));
    assert.equal(response.status, 400, path);
    assert.match((await response.json()).error, words, path);
  }
  assert.equal(graph.calls.length, before);
});

test("an email address in a Graph filter goes to Graph as written", async () => {
  const graph = fakeMicrosoft((call) => (call.path === "/v1.0/me/messages" ? Response.json({ value: [] }) : undefined));
  const base = await startServer(graph.fetchImpl);
  await connectOutlook(base);
  const response = await fetch(base + apiRead("/v1.0/me/messages?$filter=from/emailAddress/address%20eq%20'a@b.com'&$top=5"));

  assert.equal(response.status, 200);
  assert.deepEqual(graph.calls.filter((call) => call.path === "/v1.0/me/messages").map((call) => call.params.get("$filter")), ["from/emailAddress/address eq 'a@b.com'"]);
});

test("Graph's refusal of a read comes back in its own words; a failure is 502; a non-JSON answer is not passed on", async () => {
  let answer = Response.json({ error: { code: "ErrorAccessDenied", message: "Access is denied. Check credentials and try again." } }, { status: 403 });
  const graph = fakeMicrosoft((call) => (call.path.startsWith("/v1.0/me/events") || call.path.endsWith("/$value") ? answer : undefined));
  const base = await startServer(graph.fetchImpl);
  await connectOutlook(base);
  const read = async (path = "/v1.0/me/events") => {
    const response = await fetch(base + apiRead(path));
    return [response.status, (await response.json()).error];
  };

  assert.deepEqual(await read(), [403, "Outlook refused to read that: Access is denied. Check credentials and try again."]);
  answer = Response.json({ error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } }, { status: 404 });
  assert.deepEqual(await read(), [404, "Outlook refused to read that: The specified object was not found in the store."]);
  answer = new Response("busy", { status: 503 });
  assert.equal((await read())[0], 502);
  answer = new Response("MIME-Version: 1.0", { headers: { "content-type": "text/plain" } });
  assert.deepEqual(await read("/v1.0/me/messages/AAMk/$value"), [502, "Outlook answered with something other than JSON (text/plain), which cannot be passed on: ask for a JSON resource."]);
});
