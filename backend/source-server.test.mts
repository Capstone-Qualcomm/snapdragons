import assert from "node:assert/strict";
import { test } from "node:test";
import { API_ANSWER_MAX, apiAnswer, apiPath } from "./source-server.mts";
import type { ApiRule } from "./source-server.mts";

// A base with a path, like Jira's, and a rule that allows one prefix, like most apps'.
const BASE = "https://api.example.com/ex/site/abc";
const under: ApiRule = (path) => (path.startsWith("/rest/") ? null : "Only /rest/ may be read.");
const check = (value: unknown, base = BASE, rule = under) => apiPath(value, base, rule);

test("a path under the base and allowed by the rule comes back as it is, query included", () => {
  assert.deepEqual(check("/rest/issue/APP-12/changelog?maxResults=20&startAt=0"), { path: "/rest/issue/APP-12/changelog?maxResults=20&startAt=0" });
  assert.deepEqual(check("/rest/me", "https://api.github.com", under), { path: "/rest/me" });
  // An @ is data: a Teams chat id in a path, an email in a query, written plainly or encoded.
  for (const path of ["/rest/chats/19:abc@thread.v2/messages?$filter=from@x.com&$top=5", "/rest/chats/19%3Aabc%40thread.v2/messages?$filter=from%40x.com"]) assert.deepEqual(check(path), { path });
  // Dots inside a part are not a step up: GitHub's compare, a range in a query.
  assert.deepEqual(check("/rest/repos/o/r/compare/a...b"), { path: "/rest/repos/o/r/compare/a...b" });
  assert.deepEqual(check("/rest/a..b/c.d"), { path: "/rest/a..b/c.d" });
  assert.deepEqual(check("/rest/search?q=created%3A2026-01-01..2026-02-01"), { path: "/rest/search?q=created%3A2026-01-01..2026-02-01" });
});

test("an @ anywhere in the path still reaches only the base's own origin, never a user or another host", () => {
  const anything: ApiRule = () => null;
  for (const value of ["/@evil.example/x", "/rest@evil.example", "/x:pass@evil.example/y", "/rest/x?next=https://u:p@evil.example/"]) {
    const checked = check(value, BASE, anything);
    assert.ok("path" in checked, value);
    const sent = new URL(`${BASE}${checked.path}`);
    assert.deepEqual([sent.origin, sent.username, sent.password, sent.pathname.startsWith("/ex/site/abc/")], ["https://api.example.com", "", "", true], value);
  }
});

test("anything that could leave the base or the origin is refused before it is sent", () => {
  const refused: unknown[] = [
    undefined, "", 42, "rest/issue", "https://evil.example/rest/x", "https://user@evil.example/rest", "//evil.example/rest/x", "//user@evil.example/rest",
    "/\\evil.example/rest", "/rest\\..\\admin",
    "/rest/../admin", "/rest/./admin", "/rest/%2e%2e/admin", "/rest/%2E%2E/admin", "/rest/.%2e/admin", "/rest/%2e/admin", "/rest/..%2fadmin", "/rest/x/..%2F..%2Fadmin",
    "/rest/%252e%252e/admin", "/rest/%25252e%25252e/admin",
    "/rest/%5c..%5cadmin", "/rest/%5cadmin", "/rest/..", "/rest/x/..", "/rest/x/.", "/rest/%2e%2e",
    "/rest/x#frag", "/rest/x y", "/rest/x\ty", "/rest/x\n", "/rest/%0a", "/rest/%00", "/rest/é",
    "/rest/%zz", "/rest/%", `/rest/${"a".repeat(2000)}`, "/admin", "/restx", "/", "/%72est/x",
    "/rest/%2525252e%2525252e",
  ];
  for (const value of refused) assert.ok("error" in check(value), `${JSON.stringify(value)} was let through`);
});

test("each refusal says what to change", () => {
  assert.deepEqual(check("https://evil.example/rest"), { error: "The path must start with a single / and be relative to the API, not a full address." });
  for (const path of ["/rest/%2e%2e/admin", "/rest/..%2fadmin", "/rest/.%2e/admin"]) assert.deepEqual(check(path), { error: "The path must not contain .. or . as a part, a backslash or control characters, in any encoding." }, path);
  assert.deepEqual(check("/admin"), { error: "Only /rest/ may be read." });
  assert.deepEqual(check(`/rest/${"a".repeat(2000)}`), { error: "The path must be at most 2,000 characters." });
});

test("the rule is given the path without the base or query, and the query read as parameters", () => {
  const given: Array<[string, Record<string, string>]> = [];
  const rule: ApiRule = (path, query) => {
    given.push([path, Object.fromEntries(query)]);
    return query.has("token") ? "No token." : null;
  };
  assert.deepEqual(check("/rest/x?a=1&b=%40", BASE, rule), { path: "/rest/x?a=1&b=%40" });
  assert.deepEqual(given, [["/rest/x", { a: "1", b: "@" }]]);
  assert.deepEqual(check("/rest/x?token=t", BASE, rule), { error: "No token." });
});

const answer = (body: BodyInit | null, headers: Record<string, string>) => new Response(body, { headers });

test("an app's JSON answer is passed on whole", async () => {
  assert.deepEqual(await apiAnswer(answer('{"values":[1,2]}', { "content-type": "application/json; charset=utf-8" }), "Jira"), { data: { values: [1, 2] } });
  assert.deepEqual(await apiAnswer(answer('{"a":1}', { "content-type": "application/vnd.github+json" }), "GitHub"), { data: { a: 1 } });
  assert.deepEqual(await apiAnswer(answer("[]", { "content-type": "application/json;odata.metadata=minimal" }), "Outlook"), { data: [] });
});

test("an answer that is not JSON, or is over 1 MB, is refused in words the agent can act on", async () => {
  assert.deepEqual(await apiAnswer(answer("<html>", { "content-type": "text/html" }), "Jira"), { status: 502, error: "Jira answered with something other than JSON (text/html), which cannot be passed on: ask for a JSON resource." });
  assert.equal((await apiAnswer(answer(null, {}), "Jira") as { error: string }).error, "Jira answered with something other than JSON (no type), which cannot be passed on: ask for a JSON resource.");
  assert.deepEqual(await apiAnswer(answer("{bad", { "content-type": "application/json" }), "Jira"), { status: 502, error: "Jira answered with JSON that could not be read." });
  const big = `{"a":"${"x".repeat(API_ANSWER_MAX)}"}`;
  const tooLarge = { status: 502, error: "Jira's answer is over 1 MB, too large to pass on: ask for fewer fields or a smaller page." };
  assert.deepEqual(await apiAnswer(answer(big, { "content-type": "application/json" }), "Jira"), tooLarge);
  // Without a length given, it stops reading at the limit.
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1;
      controller.enqueue(new TextEncoder().encode("x".repeat(64 * 1024)));
    },
  });
  assert.deepEqual(await apiAnswer(answer(stream, { "content-type": "application/json" }), "Jira"), tooLarge);
  assert.ok(sent <= 20, `read ${sent} chunks`);
});
