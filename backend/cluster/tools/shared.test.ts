import assert from "node:assert/strict";
import { test } from "node:test";
import { apiText, apiTool, part } from "./shared.ts";
import { fakeSource } from "./testing.ts";

// Answers shaped like the real ones from each app's API, cut down to a few items.

const JIRA_CHANGELOG = {
  self: "https://api.atlassian.com/ex/jira/abc/rest/api/3/issue/APP-12/changelog?maxResults=2&startAt=0",
  maxResults: 2, startAt: 0, total: 2, isLast: true,
  values: [
    {
      id: "10101",
      author: { self: "https://api.atlassian.com/ex/jira/abc/rest/api/3/user?accountId=acc-dana", accountId: "acc-dana", avatarUrls: { "48x48": "https://avatar/48", "24x24": "https://avatar/24" }, displayName: "Dana Lee", active: true, timeZone: "Europe/London", accountType: "atlassian" },
      created: "2026-11-28T10:12:00.000+0000",
      items: [{ field: "status", fieldtype: "jira", fieldId: "status", from: "10000", fromString: "To Do", to: "10001", toString: "In Progress" }],
    },
    {
      id: "10102",
      author: { accountId: "acc-sam", displayName: "Sam Ortiz", avatarUrls: { "48x48": "https://avatar/s" } },
      created: "2026-11-29T09:00:00.000+0000",
      items: [{ field: "assignee", fieldtype: "jira", fieldId: "assignee", from: null, fromString: null, to: "acc-sam", toString: "Sam Ortiz", tmpFromAccountId: null, tmpToAccountId: "acc-sam" }],
    },
  ],
};

const GITHUB_COMMITS = [
  {
    sha: "6dcb09b5b57875f334f61aebed695e2e4193db5e",
    node_id: "MDY6Q29tbWl0NmRjYjA5YjViNTc4NzVmMzM0ZjYxYWViZWQ2OTVlMmU0MTkzZGI1ZQ==",
    commit: {
      author: { name: "Monalisa Octocat", email: "mona@github.com", date: "2026-11-28T16:00:49Z" },
      committer: { name: "Monalisa Octocat", email: "mona@github.com", date: "2026-11-28T16:00:49Z" },
      message: "Fix all the bugs",
      tree: { url: "https://api.github.com/repos/octocat/Hello-World/tree/6dcb09b", sha: "6dcb09b" },
      url: "https://api.github.com/repos/octocat/Hello-World/git/commits/6dcb09b",
      comment_count: 0,
      verification: { verified: false, reason: "unsigned", signature: null, payload: null, verified_at: null },
    },
    url: "https://api.github.com/repos/octocat/Hello-World/commits/6dcb09b",
    html_url: "https://github.com/octocat/Hello-World/commit/6dcb09b",
    comments_url: "https://api.github.com/repos/octocat/Hello-World/commits/6dcb09b/comments",
    author: { login: "octocat", id: 1, node_id: "MDQ6VXNlcjE=", avatar_url: "https://github.com/images/error/octocat_happy.gif", gravatar_id: "", url: "https://api.github.com/users/octocat", html_url: "https://github.com/octocat", followers_url: "https://api.github.com/users/octocat/followers", type: "User", site_admin: false, user_view_type: "public" },
    parents: [{ url: "https://api.github.com/repos/octocat/Hello-World/commits/6dcb09b", sha: "6dcb09b" }],
  },
];

const SLACK_HISTORY = {
  ok: true,
  messages: [{
    type: "message", user: "U012AB3CD", text: "Shipping the fix today", ts: "1712345678.000100", client_msg_id: "6a7f-11",
    team: "T012AB3CD",
    blocks: [{ type: "rich_text", block_id: "x1", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "Shipping the fix today" }] }] }],
    reactions: [{ name: "tada", users: ["U024BE7LH", "U012AB3CD"], count: 2 }],
  }],
  has_more: false,
  pin_count: 0,
  response_metadata: { next_cursor: "" },
};

const GRAPH_FOLDER = {
  "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#users('x')/mailFolders(unreadItemCount,displayName)/$entity",
  "@odata.etag": "W/\"CQAAABYAAAA\"",
  id: "AAMkAGVmMDEzMTM4LTZmYWUtNDdkNC1hMDZiLTU1OGY5OTZhYmY4OAAuAAAAAAAiQ8W967B7TKBjgx9rVEURAQAiIsqMbYjsT5e-T7KzowPTAAAAAAEMAAA=",
  displayName: "Inbox",
  unreadItemCount: 7,
};

const NOTION_USERS = {
  object: "list",
  results: [
    { object: "user", id: "d40e767c-d7af-4b18-a86d-55c61f1e39a4", type: "person", person: { email: "avo@example.org" }, name: "Avocado Lovelace", avatar_url: "https://secure.notion-static.com/e6a352a8.jpg" },
    { object: "user", id: "9a3b5ae0-c6e6-482d-b0e1-ed315ee6dc57", type: "bot", bot: {}, name: "Doug Engelbot", avatar_url: null },
  ],
  next_cursor: null,
  has_more: false,
  type: "user",
  user: {},
  request_id: "e6a7d1f8-1c2b-4b2e-9c6f-123456789abc",
};

test("a Jira changelog shows who changed what and when, without links back to the API or avatars", () => {
  assert.equal(apiText(JIRA_CHANGELOG), [
    "maxResults: 2", "startAt: 0", "total: 2", "isLast: true", "values:",
    "  - id: 10101", "    author:", "      accountId: acc-dana", "      displayName: Dana Lee", "      active: true", "      timeZone: Europe/London", "      accountType: atlassian",
    "    created: 2026-11-28T10:12:00.000+0000", "    items:", "      - field: status", "        fieldtype: jira", "        fieldId: status", "        from: 10000", "        fromString: To Do", "        to: 10001", "        toString: In Progress",
    "  - id: 10102", "    author:", "      accountId: acc-sam", "      displayName: Sam Ortiz",
    "    created: 2026-11-29T09:00:00.000+0000", "    items:", "      - field: assignee", "        fieldtype: jira", "        fieldId: assignee", "        to: acc-sam", "        toString: Sam Ortiz", "        tmpToAccountId: acc-sam",
  ].join("\n"));
});

test("GitHub commits keep the message, author and html_url, and drop the API's own URLs and node ids", () => {
  const text = apiText(GITHUB_COMMITS);
  assert.equal(text, [
    "- sha: 6dcb09b5b57875f334f61aebed695e2e4193db5e", "  commit:",
    "    author:", "      name: Monalisa Octocat", "      email: mona@github.com", "      date: 2026-11-28T16:00:49Z",
    "    committer:", "      name: Monalisa Octocat", "      email: mona@github.com", "      date: 2026-11-28T16:00:49Z",
    "    message: Fix all the bugs", "    tree:", "      sha: 6dcb09b", "    comment_count: 0", "    verification:", "      verified: false", "      reason: unsigned",
    "  html_url: https://github.com/octocat/Hello-World/commit/6dcb09b",
    "  author:", "    login: octocat", "    id: 1", "    html_url: https://github.com/octocat", "    type: User", "    site_admin: false",
    "  parents:", "    - sha: 6dcb09b",
  ].join("\n"));
});

test("text that starts with a GitHub API link is kept, and so are links to download or open, while a bare API link is dropped", () => {
  const said = "https://api.github.com/repos/acme/api is returning 500 since noon";
  assert.equal(apiText({ messages: [{ user: "U1", text: said }] }), `messages:\n  - user: U1\n    text: ${said}`);
  const file = { name: "README.md", url: "https://api.github.com/repos/acme/api/contents/README.md", git_url: "https://api.github.com/repos/acme/api/git/blobs/3d21ec5", download_url: "https://raw.githubusercontent.com/acme/api/main/README.md" };
  assert.equal(apiText(file), "name: README.md\ndownload_url: https://raw.githubusercontent.com/acme/api/main/README.md");
  const asset = { name: "app.zip", browser_download_url: "https://github.com/acme/api/releases/download/v1/app.zip" };
  assert.equal(apiText(asset), "name: app.zip\nbrowser_download_url: https://github.com/acme/api/releases/download/v1/app.zip");
  assert.equal(apiText({ object: "page", public_url: "https://acme.notion.site/Roadmap-1a2b" }), "object: page\npublic_url: https://acme.notion.site/Roadmap-1a2b");
});

test("a Slack message shows its text and who reacted, without its rich-text copy", () => {
  assert.equal(apiText(SLACK_HISTORY), [
    "ok: true", "messages:",
    "  - type: message", "    user: U012AB3CD", "    text: Shipping the fix today", "    ts: 1712345678.000100", "    team: T012AB3CD",
    "    reactions:", "      - name: tada", "        users: U024BE7LH, U012AB3CD", "        count: 2",
    "has_more: false", "pin_count: 0",
  ].join("\n"));
});

test("a Graph folder shows its name and unread count, without OData metadata", () => {
  assert.equal(apiText(GRAPH_FOLDER), `id: ${GRAPH_FOLDER.id}\ndisplayName: Inbox\nunreadItemCount: 7`);
});

test("a Notion users list shows each person's name and email, without avatars or the request id", () => {
  assert.equal(apiText(NOTION_USERS), [
    "object: list", "results:",
    "  - object: user", "    id: d40e767c-d7af-4b18-a86d-55c61f1e39a4", "    type: person", "    person:", "      email: avo@example.org", "    name: Avocado Lovelace",
    "  - object: user", "    id: 9a3b5ae0-c6e6-482d-b0e1-ed315ee6dc57", "    type: bot", "    name: Doug Engelbot",
    "has_more: false", "type: user",
  ].join("\n"));
});

test("long text is kept whole to read on with skip, a long value with no spaces is cut with a mark, text is kept on one line, and an empty answer says so", () => {
  const paragraph = `${"word ".repeat(2000)}end`;
  assert.equal(apiText({ body: paragraph }), `body: ${paragraph}`);
  assert.match(part(apiText({ body: paragraph }), 9000), /end\n.*the end\.$/);
  assert.equal(apiText({ content: "QUJD".repeat(100) }), `content: ${"QUJD".repeat(75)}… (cut from 400 characters)`);
  assert.equal(apiText({ a: "line one\n\nline two" }), "a: line one line two");
  for (const empty of [{}, [], null, { a: null, b: "", c: [], d: { e: {} } }]) assert.equal(apiText(empty), "The answer is empty.");
  assert.equal(apiText("just text"), "just text");
  assert.equal(apiText([[1, 2], [3]]), "- - 1\n  - 2\n- - 3");
});

test("the same answer always gives the same text, and a long list of values is one per line", () => {
  assert.equal(apiText(JIRA_CHANGELOG), apiText(structuredClone(JIRA_CHANGELOG)));
  const labels = Array.from({ length: 40 }, (_, index) => `label-${index}`);
  assert.equal(apiText({ labels }), ["labels:", ...labels.map((label) => `  - ${label}`)].join("\n"));
  assert.equal(apiText({ labels: ["a", "b"] }), "labels: a, b");
});

// A last-resort read for an app whose answers link to their next page by full address, like Graph's.
const graphRead = apiTool({ source: "outlook", api: "Graph", small: "$top=", examples: ["/v1.0/me/a", "/v1.0/me/b"], base: /^https:\/\/graph\.microsoft\.com(?=\/)/ });

test("a next-page link on the app's own API is sent as its path; any other address is not sent", async () => {
  const next = "https://graph.microsoft.com/v1.0/me/mailFolders?$top=10&$skiptoken=abc";
  assert.equal(graphRead.check!({ path: next }), null);
  const source = await fakeSource(200, { answer: { value: [{ displayName: "Inbox" }] } });
  assert.equal(await graphRead.run({ path: next }, source.ctx), "value:\n  - displayName: Inbox");
  assert.deepEqual(source.seen.map((seen) => seen.path), [`/api/outlook/api?${new URLSearchParams({ path: "/v1.0/me/mailFolders?$top=10&$skiptoken=abc" })}`]);
  for (const path of ["https://evil.example/v1.0/me", "https://graph.microsoft.com.evil.example/v1.0/me", "https://graph.microsoft.com@evil.example/v1.0/me", "http://graph.microsoft.com/v1.0/me", "https://graph.microsoft.com"]) {
    assert.equal(graphRead.check!({ path }), "path must start with / and be at most 2,000 characters, or be a next-page link from an answer.", path);
  }
  assert.match(graphRead.description, /A next-page link from an answer can be given as it is\./);
});
