import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_OBSERVATION } from "../agent.ts";
import type { Json } from "./shared.ts";
import { JIRA_TOOLS } from "./jira.ts";
import { run as runOn, SID } from "./testing.ts";

// Each Jira tool runs against a stand-in Jira backend. asked is what it was sent: each request's
// path, and the body of a POST.
async function run(name: string, args: Record<string, Json>, status: number, answer: unknown) {
  const { seen, ...result } = await runOn(name, args, status, answer);
  for (const request of seen) assert.equal(request.cookie, `sid=${SID}`);
  const asked = seen.map(({ method, path, body }) => (method === "POST" ? { path, body: JSON.parse(body) as Record<string, Json> } : { path }));
  return { ...result, asked };
}

const ISSUE = {
  key: "APP-12", summary: "Fix login redirect", status: "In Progress", issueType: "Bug", updated: "2026-11-29T10:12:00.000+0000", created: "2026-11-20T09:00:00.000+0000",
  url: "https://x.atlassian.net/browse/APP-12", sprints: ["Sprint 14"], labels: ["auth"], storyPointEstimate: 3, reporter: "Dana Lee",
  assignee: { accountId: "acc-sam", displayName: "Sam Ortiz" }, priority: "High", dueDate: "2026-12-20", parent: "APP-1",
};
const LINE = "APP-12 [In Progress, Bug, 3 points, High priority] Fix login redirect | assigned to Sam Ortiz (accountId acc-sam) | reported by Dana Lee | sprint Sprint 14 | labels auth | parent APP-1 | due 2026-12-20 | updated 2026-11-29 10:12 UTC | https://x.atlassian.net/browse/APP-12";
const BARE = { ...ISSUE, key: "APP-9", summary: "Write the runbook", status: "To Do", issueType: "Task", url: "https://x.atlassian.net/browse/APP-9", sprints: [], labels: [], storyPointEstimate: null, assignee: null, priority: null, dueDate: null, parent: null, updated: null };
const BARE_LINE = "APP-9 [To Do, Task] Write the runbook | unassigned | reported by Dana Lee | updated unknown time | https://x.atlassian.net/browse/APP-9";

test("jira.my_issues shows each issue's priority, due date, assignee and link", async () => {
  const result = await run("jira.my_issues", {}, 200, { issues: [{ ...ISSUE, description: "Users land on /home.\n\nThey should go back." }] });
  assert.deepEqual(result.asked, [{ path: "/api/jira/issues" }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: `1 open Jira issues:\n${LINE}\n  Users land on /home. They should go back.` });
});

test("jira.search sends the JQL as it is and shows one line per issue, key first and link last", async () => {
  const jql = 'assignee = "acc-sam" AND text ~ "login" ORDER BY updated DESC';
  const result = await run("jira.search", { jql }, 200, { issues: [ISSUE, BARE], more: false });
  const [path, query] = result.asked[0].path.split("?");
  assert.deepEqual({ calls: result.asked.length, path, jql: new URLSearchParams(query).get("jql") }, { calls: 1, path: "/api/jira/search", jql });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: `2 Jira issues found:\n${LINE}\n${BARE_LINE}` });
});

test("jira.search says when nothing matches, and when Jira has more than the 100 shown", async () => {
  assert.equal((await run("jira.search", { jql: "project = APP" }, 200, { issues: [], more: false })).text, "No Jira issues found.");
  const more = await run("jira.search", { jql: "project = APP" }, 200, { issues: [BARE], more: true });
  assert.equal(more.text, `1 Jira issues found:\nThese are only the first 1; there are more: narrow the search to see the others.\n${BARE_LINE}`);
});

test("jira.search gives Jira's own words for a query it cannot run, so it can be fixed", async () => {
  const said = "Error in the JQL Query: Expecting operator but got 'lgin'. (line 1, character 6)";
  assert.deepEqual(await run("jira.search", { jql: "text lgin" }, 400, { error: said }).then(({ ok, text }) => ({ ok, text })), { ok: false, text: said });
});

test("jira.search gives a long result a part at a time", async () => {
  const issues = Array.from({ length: 100 }, (_, index) => ({ ...BARE, key: `APP-${index + 1}`, summary: `Issue ${index + 1} ${"x".repeat(140)}` }));
  const first = await run("jira.search", { jql: "project = APP" }, 200, { issues, more: true });
  assert.ok(first.text.length <= MAX_OBSERVATION);
  const next = first.text.match(/Call again with "skip": (\d+) to read on\.$/);
  assert.ok(next, first.text.slice(-200));
  const second = await run("jira.search", { jql: "project = APP", skip: Number(next[1]) }, 200, { issues, more: true });
  assert.ok(second.text.split("\n")[2].startsWith(`APP-${Number(next[1]) + 1} `));
});

test("jira.search is not sent an empty or overlong query", async () => {
  for (const jql of [" ", "x".repeat(501)]) {
    const result = await run("jira.search", { jql }, 200, { issues: [], more: false });
    assert.deepEqual({ ok: result.ok, text: result.text, asked: result.asked }, { ok: false, text: "jql must be a search of 1 to 500 characters.", asked: [] });
  }
  assert.equal((await run("jira.search", {}, 200, {})).text, "jira.search needs jql.");
});

const DETAIL = {
  ...ISSUE,
  description: "Users land on /home.\nThey should go back.",
  commentCount: 2,
  comments: [
    { id: "201", author: "Riley", created: "2026-12-01T10:00:00.000+0000", text: "Seen it too." },
    { id: "202", author: "Sam Ortiz", created: "2026-12-02T10:00:00.000+0000", text: "Fixing.\nPR soon." },
  ],
  links: [{ relation: "blocks", key: "APP-20", summary: "Release", status: "To Do" }],
  subtasks: [{ key: "APP-13", summary: "Add a test", status: "Done" }],
  attachments: [{ filename: "trace.log", size: 2048 }],
};

test("jira.issue reads one issue whole: fields, description, subtasks, links, attachments and comments", async () => {
  const result = await run("jira.issue", { key: "APP-12" }, 200, { issue: DETAIL });
  assert.deepEqual(result.asked, [{ path: "/api/jira/issues/APP-12" }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: [
    LINE,
    "created 2026-11-20 09:00 UTC",
    "",
    "Description:",
    "Users land on /home.\nThey should go back.",
    "",
    "1 subtasks:\nAPP-13 [Done] Add a test",
    "1 linked issues:\nblocks APP-20 [To Do] Release",
    "1 attachments:\ntrace.log (2 KB)",
    "",
    "2 comments:\nRiley, 2026-12-01 10:00 UTC:\n  Seen it too.\nSam Ortiz, 2026-12-02 10:00 UTC:\n  Fixing.\n  PR soon.",
  ].join("\n") });
});

test("jira.issue says when it shows only the newest comments, and when there is nothing to list", async () => {
  const { text } = await run("jira.issue", { key: "APP-12" }, 200, { issue: { ...DETAIL, description: "", commentCount: 140, links: [], subtasks: [], attachments: [] } });
  assert.match(text, /\nDescription:\n\(none\)\n\nNo subtasks\.\nNo linked issues\.\nNo attachments\.\n\nThe newest 2 of 140 comments, oldest first:\nRiley/);
});

test("jira.issue takes the issue's link as well as its key, and sends the link's site along", async () => {
  for (const link of ["https://x.atlassian.net/browse/APP-12", "https://x.atlassian.net/jira/software/projects/APP/boards/3?selectedIssue=APP-12"]) {
    assert.deepEqual((await run("jira.issue", { key: link }, 200, { issue: DETAIL })).asked, [{ path: "/api/jira/issues/APP-12?site=x.atlassian.net" }], link);
  }
});

// What the Jira backend answers a link to a site it is not connected to.
const OTHER_SITE = "That link is to an issue on othercompany.atlassian.net, but Jira is connected to x.atlassian.net, so nothing was asked of Jira. Use an issue on x.atlassian.net, by its key or its link.";

test("a link to another Jira site goes with its site, so the backend can refuse it instead of using its key here", async () => {
  const link = "https://othercompany.atlassian.net/browse/APP-12";
  const cases: Array<[string, Record<string, Json>, string, string]> = [
    ["jira.issue", { key: link }, "/api/jira/issues/APP-12?site=othercompany.atlassian.net", OTHER_SITE],
    ["jira.transitions", { key: link }, "/api/jira/issues/APP-12/transitions?site=othercompany.atlassian.net", OTHER_SITE],
    ["jira.update_issue", { key: link, priority: "High" }, "/api/jira/issues/APP-12?site=othercompany.atlassian.net", `Nothing changed on APP-12: ${OTHER_SITE}`],
    ["jira.comment", { key: link, body: "Hi" }, "/api/jira/issues/APP-12/comments?site=othercompany.atlassian.net", OTHER_SITE],
  ];
  for (const [name, args, path, text] of cases) {
    const result = await run(name, args, 400, { error: OTHER_SITE });
    assert.deepEqual({ ok: result.ok, text: result.text, paths: result.asked.map((asked) => asked.path) }, { ok: false, text, paths: [path] }, name);
  }
});

test("jira.issue is not sent anything that is not an issue key", async () => {
  for (const key of ["APP-12/comment", "../myself", "https://x.atlassian.net/browse/APP-12/../../myself", "https://x.atlassian.net/wiki/spaces", "not a url://"]) {
    const result = await run("jira.issue", { key }, 200, { issue: DETAIL });
    assert.deepEqual({ ok: result.ok, text: result.text, asked: result.asked }, { ok: false, text: "key must be a Jira issue key like APP-12, or an issue's link.", asked: [] }, key);
  }
});

test("jira.issue gives a long issue a part at a time, and passes on Jira's 404", async () => {
  const long = await run("jira.issue", { key: "APP-12" }, 200, { issue: { ...DETAIL, description: "word ".repeat(3000) } });
  assert.match(long.text, /Call again with "skip": \d+ to read on\.$/);
  assert.ok(long.text.length <= MAX_OBSERVATION);
  const missing = await run("jira.issue", { key: "APP-404" }, 404, { error: "Issue does not exist or you do not have permission to see it." });
  assert.deepEqual({ ok: missing.ok, text: missing.text }, { ok: false, text: "Issue does not exist or you do not have permission to see it." });
});

const YOU = { accountId: "acc-me", displayName: "Alex Kim" };

test("jira.people gives each match's account id, and email when Jira shows it, and says who you are", async () => {
  const people = [{ accountId: "acc-s", displayName: "Sanyam Garg", email: "sanyam@x.test", active: true }, { accountId: "acc-s2", displayName: "Sanyam Garg", active: true }, { accountId: "acc-o", displayName: "Sanyam O", active: false }];
  const result = await run("jira.people", { name: "Sanyam" }, 200, { you: YOU, people });
  assert.deepEqual(result.asked, [{ path: "/api/jira/people?query=Sanyam" }]);
  assert.equal(result.text, 'You are Alex Kim (accountId acc-me).\n3 Jira people matching "Sanyam":\nacc-s | Sanyam Garg | sanyam@x.test\nacc-s2 | Sanyam Garg\nacc-o | Sanyam O (inactive)');
});

test("jira.people without a name says only who you are, and says when no one matches", async () => {
  const you = await run("jira.people", {}, 200, { you: YOU, people: [] });
  assert.deepEqual({ asked: you.asked, text: you.text }, { asked: [{ path: "/api/jira/people" }], text: "You are Alex Kim (accountId acc-me)." });
  assert.equal((await run("jira.people", { name: "Zed" }, 200, { you: YOU, people: [] })).text, 'You are Alex Kim (accountId acc-me).\nNo Jira people matching "Zed".');
  assert.equal((await run("jira.people", { name: "x".repeat(101) }, 200, {})).text, "name must be at most 100 characters.");
});

test("jira.update_issue sends each new field as the issue route takes it, and names every change", async () => {
  const args = { key: "https://x.atlassian.net/browse/APP-12", summary: "Fix the login redirect", assignee: "712020:abc", priority: "High", labels: ["auth", "urgent"], dueDate: "2026-12-20" };
  const result = await run("jira.update_issue", args, 200, { ok: true });
  assert.deepEqual(result.asked, [{ path: "/api/jira/issues/APP-12?site=x.atlassian.net", body: { summary: "Fix the login redirect", assignee: "712020:abc", priority: "High", labels: ["auth", "urgent"], dueDate: "2026-12-20" } }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: 'Updated APP-12 (renamed it to "Fix the login redirect", assigned it to accountId 712020:abc, set the priority to High, set the labels to auth, urgent, set the due date to 2026-12-20).' });
});

test("jira.update_issue clears the assignee, due date and labels", async () => {
  const result = await run("jira.update_issue", { key: "APP-12", assignee: null, dueDate: null, labels: [] }, 200, { ok: true });
  assert.deepEqual(result.asked[0].body, { assignee: null, dueDate: null, labels: [] });
  assert.equal(result.text, "Updated APP-12 (unassigned it, removed all labels, removed the due date).");
});

test("jira.update_issue is not sent a field Jira would not take", async () => {
  const cases: Array<[Record<string, Json>, string]> = [
    [{ summary: " " }, "summary must be 1 to 255 characters."],
    [{ assignee: "Sanyam Garg" }, "assignee must be an accountId from jira.people."],
    [{ priority: "" }, "priority must be a priority's name, like High."],
    [{ labels: ["two words"] }, "each label must be one word with no spaces, up to 255 characters."],
    [{ labels: "auth" }, "labels must be a list of strings."],
    [{ dueDate: "next Friday" }, "dueDate must be a date written YYYY-MM-DD."],
    [{}, "Give at least one change: transitionId, summary, assignee, priority, labels, dueDate, description, storyPointEstimate."],
  ];
  for (const [change, text] of cases) {
    const result = await run("jira.update_issue", { key: "APP-12", ...change }, 200, { ok: true });
    assert.deepEqual({ ok: result.ok, text: result.text, asked: result.asked }, { ok: false, text, asked: [] }, JSON.stringify(change));
  }
});

test("the Jira writes find every argument problem in their check, the same as when run", () => {
  const check = (name: string, args: Record<string, Json>) => JIRA_TOOLS.find((tool) => tool.name === name)?.check?.(args);
  assert.equal(check("jira.update_issue", { key: "APP-12" }), "Give at least one change: transitionId, summary, assignee, priority, labels, dueDate, description, storyPointEstimate.");
  assert.equal(check("jira.update_issue", { key: "APP-12", transitionId: "Done" }), "transitionId must be a transition id from jira.transitions.");
  assert.equal(check("jira.update_issue", { key: "../myself", priority: "High" }), "key must be a Jira issue key like APP-12, or an issue's link.");
  assert.equal(check("jira.comment", { key: "APP-12/comment", body: "Hi" }), "key must be a Jira issue key like APP-12, or an issue's link.");
  assert.equal(check("jira.update_issue", { key: "APP-12", transitionId: "31" }), null);
});

test("jira.update_issue says nothing changed when Jira refuses, and may have changed when unsure", async () => {
  const refused = await run("jira.update_issue", { key: "APP-12", priority: "Urgent" }, 400, { error: "The priority selected is invalid." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "Nothing changed on APP-12: The priority selected is invalid." });
  const unsure = await run("jira.update_issue", { key: "APP-12", priority: "High" }, 502, { error: "Jira could not be reached or gave an answer that could not be read." });
  assert.deepEqual({ ok: unsure.ok, text: unsure.text }, { ok: null, text: "Whether APP-12 was changed is unknown: check Jira. Jira could not be reached or gave an answer that could not be read." });
});

test("jira.create_issue sends the optional fields only when given", async () => {
  const ticket = { projectKey: "APP", summary: "Add search", description: "From the roadmap." };
  const plain = await run("jira.create_issue", ticket, 201, { key: "APP-13", url: "https://x.atlassian.net/browse/APP-13" });
  assert.deepEqual(plain.asked[0].body, { ...ticket, issueType: "Task" });
  const optional = { issueType: "Story", assignee: "acc-sam", priority: "High", dueDate: "2026-12-11", labels: ["search"], storyPointEstimate: 5, parentKey: "APP-3" };
  const full = await run("jira.create_issue", { ...ticket, ...optional }, 201, { key: "APP-14", url: "https://x.atlassian.net/browse/APP-14" });
  assert.deepEqual(full.asked[0].body, { ...ticket, ...optional });
  assert.deepEqual({ ok: full.ok, text: full.text }, { ok: true, text: "Created APP-14: https://x.atlassian.net/browse/APP-14" });
});

test("jira.create_issue is not sent an optional field Jira would not take", async () => {
  const ticket = { projectKey: "APP", summary: "Add search", description: "" };
  const cases: Array<[Record<string, Json>, string]> = [
    [{ parentKey: "../APP-3" }, "parentKey must be an issue key like APP-3."],
    [{ assignee: "sam@x.test" }, "assignee must be an accountId from jira.people."],
    [{ priority: " " }, "priority must be a priority's name, like High."],
    [{ dueDate: "Friday" }, "dueDate must be a date written YYYY-MM-DD."],
    [{ dueDate: null }, "dueDate must be a string."],
    [{ labels: ["a b"] }, "each label must be one word with no spaces, up to 255 characters."],
    [{ storyPointEstimate: 4 }, "storyPointEstimate must be one of: 1, 2, 3, 5, 8, 13, 21."],
  ];
  for (const [extra, text] of cases) {
    const result = await run("jira.create_issue", { ...ticket, ...extra }, 201, {});
    assert.deepEqual({ ok: result.ok, text: result.text, asked: result.asked }, { ok: false, text, asked: [] }, JSON.stringify(extra));
  }
});

test("a description is said to be sent as plain text, and an update to lose the old one's mentions and formatting", () => {
  const described = (name: string) => JIRA_TOOLS.find((tool) => tool.name === name)?.params.description.description ?? "";
  assert.match(described("jira.create_issue"), /plain text.*URLs/);
  assert.match(described("jira.update_issue"), /plain text.*mentions and formatting are lost.*URLs/);
});

test("jira.comment posts the text on the issue and gives the comment's link", async () => {
  const result = await run("jira.comment", { key: "https://x.atlassian.net/browse/APP-12", body: "Fixed in #41." }, 201, { id: "10500", url: "https://x.atlassian.net/browse/APP-12?focusedCommentId=10500" });
  assert.deepEqual(result.asked, [{ path: "/api/jira/issues/APP-12/comments?site=x.atlassian.net", body: { body: "Fixed in #41." } }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "Commented on APP-12: https://x.atlassian.net/browse/APP-12?focusedCommentId=10500" });
});

test("jira.comment tells a refused comment from one that may have been posted", async () => {
  const refused = await run("jira.comment", { key: "APP-12", body: "Hi" }, 403, { error: "You do not have permission to add comments." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "You do not have permission to add comments." });
  const unsure = await run("jira.comment", { key: "APP-12", body: "Hi" }, 502, { error: "Jira could not be reached or gave an answer that could not be read." });
  assert.deepEqual({ ok: unsure.ok, text: unsure.text }, { ok: null, text: "Whether the comment was posted on APP-12 is unknown: check Jira. Jira could not be reached or gave an answer that could not be read." });
  const empty = await run("jira.comment", { key: "APP-12", body: "  " }, 201, {});
  assert.deepEqual({ ok: empty.ok, text: empty.text, asked: empty.asked }, { ok: false, text: "body must not be empty.", asked: [] });
});

test("jira.api reads a path in Jira's API and shows the facts, not the plumbing", async () => {
  const changelog = { self: "https://api.atlassian.com/ex/jira/c/rest/api/3/issue/APP-12/changelog", total: 1, values: [{ id: "10101", author: { displayName: "Dana Lee", avatarUrls: { "48x48": "https://a/48" } }, created: "2026-11-28T10:12:00.000+0000", items: [{ field: "status", fromString: "To Do", toString: "In Progress", from: null }] }] };
  const result = await run("jira.api", { path: "/rest/api/3/issue/APP-12/changelog?maxResults=50" }, 200, { answer: changelog });
  assert.deepEqual(result.asked, [{ path: "/api/jira/api?path=%2Frest%2Fapi%2F3%2Fissue%2FAPP-12%2Fchangelog%3FmaxResults%3D50" }]);
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "total: 1\nvalues:\n  - id: 10101\n    author:\n      displayName: Dana Lee\n    created: 2026-11-28T10:12:00.000+0000\n    items:\n      - field: status\n        fromString: To Do\n        toString: In Progress" });
});

test("jira.api says when the answer is empty, and gives Jira's refusal in its own words", async () => {
  assert.equal((await run("jira.api", { path: "/rest/api/3/issue/APP-12/watchers" }, 200, { answer: { watchers: [] } })).text, "The answer is empty.");
  const refused = await run("jira.api", { path: "/rest/agile/1.0/board" }, 403, { error: "OAuth 2.0 is not enabled for this method." });
  assert.deepEqual({ ok: refused.ok, text: refused.text }, { ok: false, text: "OAuth 2.0 is not enabled for this method." });
  const outside = await run("jira.api", { path: "/wiki/api" }, 400, { error: "Only paths under /rest/api/3/ or /rest/agile/1.0/ can be read." });
  assert.equal(outside.text, "Only paths under /rest/api/3/ or /rest/agile/1.0/ can be read.");
});

test("jira.api is not sent a path that is missing, not starting with /, or too long", async () => {
  for (const args of [{}, { path: "rest/api/3/myself" }, { path: "https://evil.example/x" }, { path: `/${"a".repeat(2000)}` }, { path: 12 }] as Array<Record<string, Json>>) {
    const result = await run("jira.api", args, 200, { answer: {} });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.deepEqual(result.asked, []);
  }
});

test("jira.api takes the next-page link a Jira answer gives, and no address on another host", async () => {
  const next = "https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/APP-12/changelog?startAt=50&maxResults=50";
  const result = await run("jira.api", { path: next }, 200, { answer: { values: [] } });
  assert.deepEqual(result.asked, [{ path: `/api/jira/api?${new URLSearchParams({ path: "/rest/api/3/issue/APP-12/changelog?startAt=50&maxResults=50" })}` }]);
  for (const path of ["https://evil.example/ex/jira/cloud-1/rest/api/3/myself", "https://api.atlassian.com.evil.example/ex/jira/c/rest/api/3/myself", "https://x.atlassian.net/rest/api/3/myself"]) {
    const refused = await run("jira.api", { path }, 200, { answer: {} });
    assert.deepEqual({ ok: refused.ok, text: refused.text, asked: refused.asked }, { ok: false, text: "path must start with / and be at most 2,000 characters, or be a next-page link from an answer.", asked: [] }, path);
  }
});
