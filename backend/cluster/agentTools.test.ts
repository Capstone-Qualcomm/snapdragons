import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MAX_LIST, MAX_OBSERVATION } from "./agent.ts";
import type { ToolSpec } from "./agent.ts";
import { argsError, fetchAs, runTool, specsFor, TOOLS } from "./agentTools.ts";
import { parseAction } from "./agentProtocol.ts";
import type { Json } from "./plan.ts";
import { apiText } from "./tools/shared.ts";
import { APP, fakeSource, run, servers, SID } from "./tools/testing.ts";

// Each tool runs for real against a stand-in source backend (tools/testing.ts).

// What each read tool asks for and what the model is shown of a realistic answer.
const READS: Array<{ tool: string; args: Record<string, Json>; path: string; answer: unknown; text: string }> = [
  {
    tool: "jira.my_issues",
    args: {},
    path: "/api/jira/issues",
    answer: { issues: [
      { key: "APP-12", summary: "Fix login redirect", status: "In Progress", issueType: "Bug", updated: "2026-11-29T10:12:00.000+0000", url: "https://x.atlassian.net/browse/APP-12", description: "Users land on /home after sign in.\n\nThey should go back.", sprints: ["Sprint 14"], labels: ["auth"], storyPointEstimate: 3, reporter: "Dana Lee" },
      { key: "APP-9", summary: "Write the runbook", status: "To Do", issueType: "Task", updated: null, url: "https://x.atlassian.net/browse/APP-9", description: "", sprints: [], labels: [], storyPointEstimate: null, reporter: "Sam Ortiz" },
    ] },
    text: "2 open Jira issues:\nAPP-12 [In Progress, Bug, 3 points] Fix login redirect | reported by Dana Lee | sprint Sprint 14 | labels auth | updated 2026-11-29 10:12 UTC | https://x.atlassian.net/browse/APP-12\n  Users land on /home after sign in. They should go back.\nAPP-9 [To Do, Task] Write the runbook | reported by Sam Ortiz | updated unknown time | https://x.atlassian.net/browse/APP-9",
  },
  {
    tool: "jira.projects",
    args: {},
    path: "/api/jira/projects",
    answer: { projects: [{ id: "10000", key: "APP", name: "App" }, { id: "10001", key: "OPS", name: "Operations" }] },
    text: "2 Jira projects:\nAPP: App\nOPS: Operations",
  },
  {
    tool: "jira.transitions",
    args: { key: "APP-12" },
    path: "/api/jira/issues/APP-12/transitions",
    answer: { transitions: [{ id: "31", name: "Done", status: "Done" }, { id: "21", name: "Start review", status: "In Review" }] },
    text: "2 status changes for APP-12:\ntransitionId 31: \"Done\" moves it to Done\ntransitionId 21: \"Start review\" moves it to In Review",
  },
  {
    tool: "jira.search",
    args: { jql: "project = APP AND statusCategory != Done" },
    path: "/api/jira/search?jql=project+%3D+APP+AND+statusCategory+%21%3D+Done",
    answer: { issues: [{ key: "APP-12", summary: "Fix login redirect", status: "In Progress", issueType: "Bug", updated: "2026-11-29T10:12:00.000+0000", created: null, url: "https://x.atlassian.net/browse/APP-12", sprints: [], labels: [], storyPointEstimate: null, reporter: "Dana Lee", assignee: { accountId: "acc-sam", displayName: "Sam Ortiz" }, priority: "High", dueDate: null, parent: null }], more: false },
    text: "1 Jira issues found:\nAPP-12 [In Progress, Bug, High priority] Fix login redirect | assigned to Sam Ortiz (accountId acc-sam) | reported by Dana Lee | updated 2026-11-29 10:12 UTC | https://x.atlassian.net/browse/APP-12",
  },
  {
    tool: "jira.issue",
    args: { key: "APP-12" },
    path: "/api/jira/issues/APP-12",
    answer: { issue: { key: "APP-12", summary: "Fix login redirect", status: "In Progress", issueType: "Bug", updated: "2026-11-29T10:12:00.000+0000", created: "2026-11-20T09:00:00.000+0000", url: "https://x.atlassian.net/browse/APP-12", sprints: [], labels: [], storyPointEstimate: null, reporter: "Dana Lee", assignee: null, priority: null, dueDate: null, parent: null, description: "Users go back.", commentCount: 1, comments: [{ id: "201", author: "Riley", created: "2026-12-01T10:00:00.000+0000", text: "Seen it." }], links: [], subtasks: [], attachments: [] } },
    text: "APP-12 [In Progress, Bug] Fix login redirect | unassigned | reported by Dana Lee | updated 2026-11-29 10:12 UTC | https://x.atlassian.net/browse/APP-12\ncreated 2026-11-20 09:00 UTC\n\nDescription:\nUsers go back.\n\nNo subtasks.\nNo linked issues.\nNo attachments.\n\n1 comments:\nRiley, 2026-12-01 10:00 UTC:\n  Seen it.",
  },
  {
    tool: "jira.people",
    args: { name: "Sam" },
    path: "/api/jira/people?query=Sam",
    answer: { you: { accountId: "acc-me", displayName: "Alex Kim" }, people: [{ accountId: "acc-sam", displayName: "Sam Ortiz", active: true }] },
    text: "You are Alex Kim (accountId acc-me).\n1 Jira people matching \"Sam\":\nacc-sam | Sam Ortiz",
  },
  {
    tool: "jira.api",
    args: { path: "/rest/api/3/project/APP/versions" },
    path: "/api/jira/api?path=%2Frest%2Fapi%2F3%2Fproject%2FAPP%2Fversions",
    answer: { answer: [{ self: "https://api.atlassian.com/x", id: "10001", name: "1.2", released: false, releaseDate: "2026-12-20" }] },
    text: "- id: 10001\n  name: 1.2\n  released: false\n  releaseDate: 2026-12-20",
  },
  {
    tool: "github.my_issues",
    args: {},
    path: "/api/github/issues",
    answer: { issues: [{ id: "github:acme/api#7", kind: "pull_request", repository: "acme/api", number: 7, title: "Retry webhooks", state: "open", updatedAt: "2026-11-28T08:00:00Z", url: "https://github.com/acme/api/pull/7" }] },
    text: "1 open GitHub issues and pull requests:\nacme/api#7 [pull request] Retry webhooks | updated 2026-11-28 08:00 UTC | https://github.com/acme/api/pull/7",
  },
  {
    tool: "github.search",
    args: { query: "is:pr author:@me" },
    path: "/api/github/search?q=is%3Apr%20author%3A%40me",
    answer: { total: 1, incomplete: false, results: [{ repository: "acme/api", number: 7, kind: "pull_request", title: "Retry webhooks", state: "merged", draft: false, author: "dana", assignees: ["sam"], labels: ["infra"], comments: 2, updatedAt: "2026-11-28T08:00:00Z", url: "https://github.com/acme/api/pull/7" }] },
    text: "1 GitHub matches:\nacme/api#7 [pull request, merged] Retry webhooks | by dana | assigned sam | labels infra | 2 comments | updated 2026-11-28 08:00 UTC | https://github.com/acme/api/pull/7",
  },
  {
    tool: "github.item",
    args: { repository: "https://github.com/acme/api/issues/12" },
    path: "/api/github/repos/acme/api/issues/12",
    answer: {
      repository: "acme/api", number: 12, kind: "issue", title: "Webhooks drop", state: "closed", stateReason: "not_planned", draft: false, author: "dana", assignees: [], labels: ["bug"], comments: 1,
      milestone: "December", createdAt: "2026-11-27T08:00:00Z", updatedAt: "2026-11-28T08:00:00Z", closedAt: "2026-11-28T08:00:00Z", url: "https://github.com/acme/api/issues/12",
      body: "They drop\nunder load.", thread: [{ author: "sam", createdAt: "2026-11-28T07:00:00Z", body: "Seen it   too." }], pullRequest: null,
    },
    text: "acme/api#12 [issue, closed as not_planned] Webhooks drop\nhttps://github.com/acme/api/issues/12\nBy dana, created 2026-11-27 08:00 UTC, updated 2026-11-28 08:00 UTC, closed 2026-11-28 08:00 UTC\nAssigned to nobody | labels bug | milestone December\n\nDescription:\nThey drop\nunder load.\n\n1 comments:\nsam, 2026-11-28 07:00 UTC: Seen it too.",
  },
  {
    tool: "github.repos",
    args: {},
    path: "/api/github/repositories",
    answer: { login: "dana", total: 1, repositories: [{ fullName: "acme/api", private: true, archived: false, description: "The API", defaultBranch: "main", pushedAt: "2026-11-28T08:00:00Z", url: "https://github.com/acme/api" }] },
    text: "1 GitHub repositories this app can reach:\nacme/api [private] default branch main | pushed 2026-11-28 08:00 UTC | https://github.com/acme/api\n  The API",
  },
  {
    tool: "github.api",
    args: { path: "/repos/acme/api/pulls/42/commits?per_page=30" },
    path: "/api/github/api?path=%2Frepos%2Facme%2Fapi%2Fpulls%2F42%2Fcommits%3Fper_page%3D30",
    answer: { answer: [{ sha: "6dcb09b", node_id: "MDY6", commit: { message: "Fix the redirect", url: "https://api.github.com/repos/acme/api/git/commits/6dcb09b" }, html_url: "https://github.com/acme/api/commit/6dcb09b" }] },
    text: "- sha: 6dcb09b\n  commit:\n    message: Fix the redirect\n  html_url: https://github.com/acme/api/commit/6dcb09b",
  },
  {
    tool: "slack.messages",
    args: {},
    path: "/api/slack/messages",
    answer: { messages: [{ id: "C0123ABC:1712345678.000100", kind: "mention", from: "Priya", where: "#launch", text: "@you can you   check the deck?", sentAt: "2026-11-29T09:30:00.000Z", url: "https://slack.com/x" }] },
    text: "1 Slack messages:\nC0123ABC:1712345678.000100 | mention from Priya in #launch | 2026-11-29 09:30 UTC | @you can you check the deck? | https://slack.com/x",
  },
  {
    tool: "slack.search",
    args: { query: "in:#launch deck" },
    path: "/api/slack/search?query=in%3A%23launch%20deck",
    answer: { total: 1, messages: [{ id: "C0123ABC:1712345678.000100", from: "Priya", sentAt: "2026-11-29T09:30:00.000Z", text: "Deck is in the drive", replies: 0, channelId: "C0123ABC", where: "#launch", url: "https://x.slack.com/archives/C0123ABC/p1712345678000100", threadId: null }] },
    text: "1 Slack messages matching in:#launch deck:\nC0123ABC:1712345678.000100 | #launch (C0123ABC) | Priya | 2026-11-29 09:30 UTC | Deck is in the drive | https://x.slack.com/archives/C0123ABC/p1712345678000100",
  },
  {
    tool: "slack.thread",
    args: { id: "C0123ABC:1712345678.000100" },
    path: "/api/slack/messages/C0123ABC%3A1712345678.000100/thread",
    answer: { threaded: true, more: false, url: "https://x.slack.com/archives/C0123ABC/p1712345678000100", messages: [{ id: "C0123ABC:1712345678.000100", from: "Priya", sentAt: "2026-11-29T09:30:00.000Z", text: "Deck is in the drive", replies: 1 }, { id: "C0123ABC:1712345690.000200", from: "you", sentAt: "2026-11-29T09:31:00.000Z", text: "On it", replies: 0 }] },
    text: "The thread (https://x.slack.com/archives/C0123ABC/p1712345678000100):\n2 messages:\nC0123ABC:1712345678.000100 | Priya | 2026-11-29 09:30 UTC | Deck is in the drive | 1 reply\nC0123ABC:1712345690.000200 | you | 2026-11-29 09:31 UTC | On it",
  },
  {
    tool: "slack.history",
    args: { conversation: "C0123ABC" },
    path: "/api/slack/conversations/C0123ABC/messages",
    answer: { more: false, messages: [{ id: "C0123ABC:1712345690.000200", from: "you", sentAt: "2026-11-29T09:31:00.000Z", text: "On it", replies: 0 }] },
    text: "1 messages in C0123ABC:\nC0123ABC:1712345690.000200 | you | 2026-11-29 09:31 UTC | On it",
  },
  {
    tool: "slack.people",
    args: { name: "priya" },
    path: "/api/slack/people?name=priya",
    answer: { found: 1, complete: true, people: [{ id: "U2", handle: "priya", realName: "Priya Raman", displayName: "Priya", title: "", dm: "D2" }] },
    text: "1 Slack people matching priya:\nU2 | Priya Raman, shown as Priya, @priya | direct message D2",
  },
  {
    tool: "slack.api",
    args: { path: "/users.info?user=U0123ABC" },
    path: "/api/slack/api?path=%2Fusers.info%3Fuser%3DU0123ABC",
    answer: { answer: { ok: true, user: { id: "U0123ABC", real_name: "Priya Raman", tz: "Asia/Kolkata", profile: { title: "", image_48: "https://a/48", avatar_hash: "g1" } } } },
    text: "ok: true\nuser:\n  id: U0123ABC\n  real_name: Priya Raman\n  tz: Asia/Kolkata",
  },
  {
    tool: "outlook.messages",
    args: {},
    path: "/api/outlook/messages",
    answer: { messages: [{ id: "AAMkAGI2=", from: "Lee Chen", subject: "Budget for Q1", receivedAt: "2026-11-29T07:00:00Z", url: "https://outlook.office.com/x" }] },
    text: "1 unread emails:\nAAMkAGI2= | from Lee Chen | 2026-11-29 07:00 UTC | Budget for Q1",
  },
  {
    tool: "outlook.search",
    args: { query: "from:lee budget" },
    path: "/api/outlook/search?q=from%3Alee%20budget",
    answer: { messages: [{ id: "AAMkAGI2=", from: "Lee Chen", fromAddress: "lee@example.com", to: ["you@example.com"], toCount: 1, subject: "Budget for Q1", receivedAt: "2026-11-29T07:00:00Z", isRead: true, hasAttachments: false, preview: "Can you send the numbers?", url: "https://outlook.office.com/x" }], me: { name: "You", email: "you@example.com" } },
    text: "1 emails matching from:lee budget:\nAAMkAGI2= | from Lee Chen <lee@example.com> to you@example.com | 2026-11-29 07:00 UTC | Budget for Q1 | https://outlook.office.com/x\n  Can you send the numbers?",
  },
  {
    tool: "outlook.recent",
    args: { folder: "inbox", since: "2026-11-28" },
    path: "/api/outlook/folders/inbox/messages?since=2026-11-28",
    answer: { messages: [{ id: "AAMkAGI2=", from: "Lee Chen", fromAddress: "lee@example.com", to: [], toCount: 0, subject: "Budget for Q1", receivedAt: "2026-11-29T07:00:00Z", isRead: false, hasAttachments: true, preview: "", url: "" }], me: { name: "You", email: "you@example.com" } },
    text: "1 emails in Inbox since 2026-11-28:\nAAMkAGI2= | from Lee Chen <lee@example.com> | 2026-11-29 07:00 UTC | unread, has attachments | Budget for Q1",
  },
  {
    tool: "outlook.thread",
    args: { id: "AAMk/AGI2=" },
    path: "/api/outlook/messages/AAMk%2FAGI2%3D/thread",
    answer: { messages: [{ id: "AAMk/AGI2=", from: "Lee Chen", subject: "Budget for Q1", receivedAt: "2026-11-29T07:00:00Z", content: "Can you send\nthe numbers by Friday?" }] },
    text: "1 emails in that conversation:\nAAMk/AGI2= | from Lee Chen, 2026-11-29 07:00 UTC, \"Budget for Q1\":\n  Can you send the numbers by Friday?",
  },
  {
    tool: "outlook.api",
    args: { path: "/v1.0/me/mailFolders/inbox?$select=displayName,unreadItemCount" },
    path: "/api/outlook/api?path=%2Fv1.0%2Fme%2FmailFolders%2Finbox%3F%24select%3DdisplayName%2CunreadItemCount",
    answer: { answer: { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#x", "@odata.etag": "W/\"CQ\"", id: "AAMkInbox", displayName: "Inbox", unreadItemCount: 7 } },
    text: "id: AAMkInbox\ndisplayName: Inbox\nunreadItemCount: 7",
  },
  {
    tool: "teams.messages",
    args: {},
    path: "/api/teams/messages",
    answer: { messages: [{ id: "19:abc_def@unq.gbl.spaces:1712345678901", kind: "dm", from: "Ana", where: "Direct chat", text: "Lunch?", sentAt: "2026-11-29T11:00:00Z", url: "https://teams.microsoft.com/x" }] },
    text: "1 Teams messages:\n19:abc_def@unq.gbl.spaces:1712345678901 | direct message from Ana in Direct chat | 2026-11-29 11:00 UTC | Lunch?",
  },
  {
    tool: "teams.chats",
    args: { query: "ana" },
    path: "/api/teams/chats?query=ana",
    answer: { me: "Sam", chats: [{ id: "19:abc_def@unq.gbl.spaces", kind: "oneOnOne", topic: null, members: ["Ana"], lastActivity: "2026-11-29T11:00:00Z", preview: null, url: "https://teams.microsoft.com/x" }] },
    text: "1 Teams chats matching \"ana\":\n19:abc_def@unq.gbl.spaces | chat with Ana | last active 2026-11-29 11:00 UTC | https://teams.microsoft.com/x",
  },
  {
    tool: "teams.chat",
    args: { id: "19:abc_def@unq.gbl.spaces" },
    path: "/api/teams/chats/19%3Aabc_def%40unq.gbl.spaces/messages",
    answer: { chat: { id: "19:abc_def@unq.gbl.spaces", kind: "oneOnOne", topic: null, members: ["Ana"], lastActivity: null, preview: null, url: "https://teams.microsoft.com/x" }, messages: [{ id: "19:abc_def@unq.gbl.spaces:1712345678901", from: "Ana", sentAt: "2026-11-29T11:00:00Z", text: "Lunch?", mentionsMe: false }], olderBefore: null },
    text: "19:abc_def@unq.gbl.spaces | chat with Ana | https://teams.microsoft.com/x\n1 messages, newest first:\n19:abc_def@unq.gbl.spaces:1712345678901 | Ana, 2026-11-29 11:00 UTC: Lunch?\nThese go back to the start of the chat.",
  },
  {
    tool: "teams.search",
    args: { query: "lunch" },
    path: "/api/teams/search?query=lunch",
    answer: { messages: [{ id: "19:abc_def@unq.gbl.spaces:1712345678901", chatId: "19:abc_def@unq.gbl.spaces", from: "Ana", sentAt: "2026-11-29T11:00:00Z", text: "Lunch?" }], more: false },
    text: "1 Teams messages matching lunch:\n19:abc_def@unq.gbl.spaces:1712345678901 | from Ana | 2026-11-29 11:00 UTC | Lunch?",
  },
  {
    tool: "teams.api",
    args: { path: "/v1.0/chats/19:abc@thread.v2/members" },
    path: "/api/teams/api?path=%2Fv1.0%2Fchats%2F19%3Aabc%40thread.v2%2Fmembers",
    answer: { answer: { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#x", "@odata.count": 1, value: [{ "@odata.type": "#microsoft.graph.aadUserConversationMember", displayName: "Ana", roles: ["owner"], email: null }] } },
    text: "value:\n  - displayName: Ana\n    roles: owner",
  },
  {
    tool: "notion.pages",
    args: {},
    path: "/api/notion/pages",
    answer: { pages: [{ id: "1f2e3d4c-5b6a-4789-8abc-def012345678", title: "Roadmap", updatedAt: "2026-11-20T12:00:00.000Z", url: "https://notion.so/x" }] },
    text: "1 Notion pages:\n1f2e3d4c-5b6a-4789-8abc-def012345678 | Roadmap | edited 2026-11-20 12:00 UTC | https://notion.so/x",
  },
  {
    tool: "notion.search",
    args: { query: "roadmap" },
    path: "/api/notion/search?query=roadmap",
    answer: { results: [{ id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", kind: "database", title: "Roadmap", updatedAt: "2026-11-20T12:00:00.000Z", url: "https://notion.so/d", parent: "workspace" }], hasMore: false },
    text: "1 Notion pages and databases with \"roadmap\" in the title:\naaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee | database | Roadmap | edited 2026-11-20 12:00 UTC | in workspace | https://notion.so/d",
  },
  {
    tool: "notion.page",
    args: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678" },
    path: "/api/notion/pages/1f2e3d4c-5b6a-4789-8abc-def012345678/content",
    answer: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678", title: "Roadmap", updatedAt: "2026-11-20T12:00:00.000Z", url: "https://notion.so/x", content: "Q1: ship search\nQ2: offline mode" },
    text: "Roadmap (edited 2026-11-20 12:00 UTC) | https://notion.so/x\nQ1: ship search\nQ2: offline mode",
  },
  {
    tool: "notion.rows",
    args: { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    path: "/api/notion/databases/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/rows",
    answer: { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", title: "Roadmap", url: "https://notion.so/d", rows: [{ id: "1f2e3d4c-5b6a-4789-8abc-def012345678", title: "Search", updatedAt: "2026-11-20T12:00:00.000Z", url: "https://notion.so/r", properties: ["Status: In progress"] }], hasMore: false, otherSources: [] },
    text: "1 rows in Notion database \"Roadmap\":\n1f2e3d4c-5b6a-4789-8abc-def012345678 | Search | edited 2026-11-20 12:00 UTC | https://notion.so/r\n  Status: In progress",
  },
  {
    tool: "notion.api",
    args: { path: "/v1/data_sources/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    path: "/api/notion/api?path=%2Fv1%2Fdata_sources%2Faaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    answer: { answer: { object: "data_source", id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", properties: { Status: { id: "s%3D", name: "Status", type: "status" } }, icon: null, request_id: "r1" } },
    text: "object: data_source\nid: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\nproperties:\n  Status:\n    id: s%3D\n    name: Status\n    type: status",
  },
];

for (const read of READS) {
  test(`${read.tool} GETs ${read.path} as the browser and shows the model a compact answer`, async () => {
    const result = await run(read.tool, read.args, 200, read.answer);
    assert.deepEqual(result.seen, [{ method: "GET", path: read.path, cookie: `sid=${SID}`, origin: undefined, type: undefined, body: "" }]);
    assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: read.text });
  });
}

// What each write sends: the same body the app's own page sends for that action today.
const WRITES: Array<{ tool: string; args: Record<string, Json>; path: string; body: unknown; answer: unknown; text: string }> = [
  {
    tool: "jira.update_issue",
    args: { key: "APP-12", description: "Users go back.", storyPointEstimate: 5 },
    path: "/api/jira/issues/APP-12",
    body: { description: "Users go back.", storyPointEstimate: 5 },
    answer: { ok: true },
    text: "Updated APP-12 (replaced the description, set story points to 5).",
  },
  {
    tool: "jira.create_issue",
    args: { projectKey: "APP", summary: "Add search", description: "From the roadmap." },
    path: "/api/jira/issues/create",
    body: { projectKey: "APP", summary: "Add search", description: "From the roadmap.", issueType: "Task" },
    answer: { key: "APP-13", url: "https://x.atlassian.net/browse/APP-13" },
    text: "Created APP-13: https://x.atlassian.net/browse/APP-13",
  },
  {
    tool: "jira.comment",
    args: { key: "APP-12", body: "Fixed." },
    path: "/api/jira/issues/APP-12/comments",
    body: { body: "Fixed." },
    answer: { id: "10500", url: "https://x.atlassian.net/browse/APP-12?focusedCommentId=10500" },
    text: "Commented on APP-12: https://x.atlassian.net/browse/APP-12?focusedCommentId=10500",
  },
  {
    tool: "github.comment",
    args: { repository: "acme/api.v2", number: 7, body: "Looks good." },
    path: "/api/github/repos/acme/api.v2/issues/7/comments",
    body: { body: "Looks good." },
    answer: { ok: true },
    text: "Commented on acme/api.v2#7.",
  },
  {
    tool: "github.create_issue",
    args: { repository: "acme/api", title: "Webhooks drop", body: "Under load.", labels: ["bug"] },
    path: "/api/github/repos/acme/api/issues",
    body: { title: "Webhooks drop", body: "Under load.", labels: ["bug"] },
    answer: { repository: "acme/api", number: 12, kind: "issue", state: "open", labels: ["bug"], assignees: [], url: "https://github.com/acme/api/issues/12" },
    text: "Created acme/api#12: https://github.com/acme/api/issues/12",
  },
  {
    tool: "github.update_issue",
    args: { repository: "acme/api", number: 12, state: "closed", assignees: [] },
    path: "/api/github/repos/acme/api/issues/12",
    body: { state: "closed", assignees: [] },
    answer: { repository: "acme/api", number: 12, kind: "issue", state: "closed", labels: ["bug"], assignees: [], url: "https://github.com/acme/api/issues/12" },
    text: "Updated acme/api#12 (closed it, assigned to nobody): https://github.com/acme/api/issues/12",
  },
  {
    tool: "slack.send",
    args: { id: "C0123ABC:1712345678.000100", text: "Checked it." },
    path: "/api/slack/messages/C0123ABC%3A1712345678.000100/message",
    body: { text: "Checked it." },
    answer: { ok: true, ts: "1712345699.000300" },
    text: "Sent the Slack message.",
  },
  {
    tool: "outlook.reply",
    args: { id: "AAMkAGI2=", comment: "Friday works." },
    path: "/api/outlook/messages/AAMkAGI2%3D/reply",
    body: { comment: "Friday works." },
    answer: { ok: true, markedRead: true },
    text: "Sent the reply.",
  },
  {
    tool: "outlook.send",
    args: { to: ["lee@example.com"], subject: "Budget", body: "Numbers attached." },
    path: "/api/outlook/send",
    body: { to: ["lee@example.com"], subject: "Budget", body: "Numbers attached." },
    answer: { ok: true },
    text: "Sent the email \"Budget\" to lee@example.com. Outlook gives a new email no id; the copy is in Sent Items.",
  },
  {
    tool: "outlook.forward",
    args: { id: "AAMkAGI2=", to: ["dana@example.com"] },
    path: "/api/outlook/messages/AAMkAGI2%3D/forward",
    body: { to: ["dana@example.com"] },
    answer: { ok: true },
    text: "Forwarded the email to dana@example.com.",
  },
  {
    tool: "outlook.delete",
    args: { id: "AAMkAGI2=" },
    path: "/api/outlook/messages/AAMkAGI2%3D/delete",
    body: {},
    answer: { ok: true },
    text: "Moved the email to Deleted Items.",
  },
  {
    tool: "outlook.mark",
    args: { id: "AAMkAGI2=", read: true },
    path: "/api/outlook/messages/AAMkAGI2%3D/mark",
    body: { read: true },
    answer: { ok: true },
    text: "Marked the email read.",
  },
  {
    tool: "outlook.move",
    args: { id: "AAMkAGI2=", folder: "archive" },
    path: "/api/outlook/messages/AAMkAGI2%3D/move",
    body: { folder: "archive" },
    answer: { ok: true, id: "AAMkAGI3=", url: "" },
    text: "Moved the email to Archive. Its id is now AAMkAGI3=.",
  },
  {
    tool: "teams.send",
    args: { id: "19:abc_def@unq.gbl.spaces:1712345678901", text: "Sure." },
    path: "/api/teams/messages/19%3Aabc_def%40unq.gbl.spaces%3A1712345678901/message",
    body: { text: "Sure." },
    answer: { ok: true },
    text: "Sent the Teams message.",
  },
  {
    tool: "notion.create_page",
    args: { parent: "1f2e3d4c-5b6a-4789-8abc-def012345678", parentKind: "page", title: "Retro", text: "- shipped" },
    path: "/api/notion/pages",
    body: { parentId: "1f2e3d4c-5b6a-4789-8abc-def012345678", parentKind: "page", title: "Retro", text: "- shipped" },
    answer: { id: "9f2e3d4c-5b6a-4789-8abc-def012345678", url: "https://notion.so/retro" },
    text: "Created the Notion page \"Retro\": https://notion.so/retro",
  },
  {
    tool: "notion.append",
    args: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678", text: "More" },
    path: "/api/notion/pages/1f2e3d4c-5b6a-4789-8abc-def012345678/append",
    body: { text: "More" },
    answer: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678", url: "https://notion.so/x", added: 1 },
    text: "Added the text to the end of the Notion page: https://notion.so/x",
  },
  {
    tool: "notion.comment",
    args: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678", text: "Nice." },
    path: "/api/notion/pages/1f2e3d4c-5b6a-4789-8abc-def012345678/comments",
    body: { text: "Nice." },
    answer: { id: "c1", url: "https://notion.so/x" },
    text: "Commented on the Notion page: https://notion.so/x",
  },
];

for (const write of WRITES) {
  test(`${write.tool} POSTs to ${write.path} from the app's origin with the page's own body, and says what it did`, async () => {
    const result = await run(write.tool, write.args, write.tool === "jira.create_issue" ? 201 : 200, write.answer);
    assert.equal(result.seen.length, 1);
    const [seen] = result.seen;
    assert.deepEqual({ ...seen, body: JSON.parse(seen.body) }, { method: "POST", path: write.path, cookie: `sid=${SID}`, origin: APP, type: "application/json", body: write.body });
    assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: write.text });
  });
}

// How a stand-in source fails a write it was sent: it refuses it with its reason (nothing was done), or
// it gives no clear answer, so the write may or may not have been made: a 5xx, the connection closed
// with no response, no answer within the time given, or a 200 whose body is not JSON.
type Failure = "refuse" | "5xx" | "closed" | "silent" | "garbled";
const UNCLEAR: Failure[] = ["5xx", "closed", "silent", "garbled"];

// Runs a write against a source that records each body, answers the calls before the failAt-th as
// done, and fails that one as failure says. It is given 300 ms, so silence is a timeout.
async function failWrite(name: string, args: Record<string, Json>, failure: Failure, failAt = 1) {
  const seen: unknown[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    seen.push(JSON.parse(text));
    const json = { "Content-Type": "application/json" };
    if (seen.length !== failAt) return void res.writeHead(200, json).end(JSON.stringify({ ok: true }));
    if (failure === "refuse") res.writeHead(400, json).end(JSON.stringify({ error: "The app said no." }));
    else if (failure === "5xx") res.writeHead(503, json).end(JSON.stringify({ error: "The app is busy." }));
    else if (failure === "closed") res.destroy();
    else if (failure === "garbled") res.writeHead(200, { "Content-Type": "text/html" }).end("<html>Saved</html>");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const result = await runTool(name, args, { fetchSource: fetchAs(SID, () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, APP, 300) });
  server.closeAllConnections();
  return { ...result, seen };
}

test("jira.update_issue changes the fields, then the status, and says which part was made when one fails", async () => {
  const args = { key: "APP-12", transitionId: "31", storyPointEstimate: 5 };
  assert.deepEqual(await failWrite("jira.update_issue", args, "refuse", 3), { ok: true, text: "Updated APP-12 (set story points to 5, made transition 31).", seen: [{ storyPointEstimate: 5 }, { transitionId: "31" }] });
  assert.deepEqual(await failWrite("jira.update_issue", args, "refuse", 2), { ok: false, text: "Updated APP-12 (set story points to 5). But transition 31 was not made: The app said no.", seen: [{ storyPointEstimate: 5 }, { transitionId: "31" }] });
  assert.deepEqual(await failWrite("jira.update_issue", args, "refuse", 1), { ok: false, text: "Nothing changed on APP-12: The app said no.", seen: [{ storyPointEstimate: 5 }] });
  assert.deepEqual(await failWrite("jira.update_issue", { key: "APP-12", transitionId: "31" }, "refuse", 1), { ok: false, text: "Nothing changed on APP-12: The app said no.", seen: [{ transitionId: "31" }] });
});

test("jira.update_issue with no clear answer stops there, and says exactly which part may have been made", async () => {
  const args = { key: "APP-12", transitionId: "31", storyPointEstimate: 5 };
  // The fields were set; the move was sent and nothing clear came back.
  assert.deepEqual(await failWrite("jira.update_issue", args, "closed", 2), { ok: null, text: "Updated APP-12 (set story points to 5). Whether transition 31 was made is unknown: check Jira. The Jira backend could not be reached.", seen: [{ storyPointEstimate: 5 }, { transitionId: "31" }] });
  // The fields may or may not have changed, so the move is not sent after them.
  assert.deepEqual(await failWrite("jira.update_issue", args, "5xx", 1), { ok: null, text: "Whether APP-12 was changed is unknown: check Jira. The app is busy.", seen: [{ storyPointEstimate: 5 }] });
  assert.deepEqual(await failWrite("jira.update_issue", { key: "APP-12", transitionId: "31" }, "garbled", 1), { ok: null, text: "Whether transition 31 was made on APP-12 is unknown: check Jira. Jira answered with something other than JSON.", seen: [{ transitionId: "31" }] });
});

test("every write the source refuses is failed, and every write sent without a clear answer is unknown, sent once", async () => {
  for (const write of WRITES) {
    const refused = await failWrite(write.tool, write.args, "refuse");
    assert.deepEqual([refused.ok, refused.seen.length], [false, 1], `${write.tool} refused`);
    assert.match(refused.text, /The app said no\.$/, `${write.tool} refused`);
    for (const failure of UNCLEAR) {
      const unclear = await failWrite(write.tool, write.args, failure);
      assert.deepEqual([unclear.ok, unclear.seen.length], [null, 1], `${write.tool} ${failure}`);
      assert.match(unclear.text, /^Whether .+ is unknown: check (Jira|GitHub|Slack|Outlook|Teams|Notion)\. /, `${write.tool} ${failure}`);
    }
  }
});

test("a write that never left, or never reached a source, is failed: nothing was sent", async () => {
  const source = await fakeSource(200, { ok: true });
  for (const [name, args] of [["slack.send", { id: "not-an-id", text: "hi" }], ["outlook.reply", { id: "AAMk?x=1", comment: "hi" }], ["teams.send", { id: "19:abc@thread.v2", text: "hi" }], ["github.comment", { repository: "acme", number: 7, body: "x" }], ["jira.update_issue", { key: "app-12", description: "x" }], ["jira.create_issue", { projectKey: "1APP", summary: "s", description: "d" }]] as const) {
    assert.equal((await runTool(name, args, source.ctx)).ok, false, name);
  }
  assert.deepEqual(source.seen, []);
  // The connection was refused, so the request never went out: a port that was just closed.
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
  assert.deepEqual(await runTool("slack.send", { id: "C0123ABC:1712345678.000100", text: "hi" }, { fetchSource: fetchAs(SID, () => url, APP) }), { ok: false, text: "The Slack backend could not be reached." });
});

test("a read with no clear answer is just a failed read", async () => {
  for (const [status, body] of [[503, { error: "Busy." }], [200, "<html>"]] as const) assert.equal((await run("slack.messages", {}, status, body)).ok, false);
});

test("a source slower than the time it is given is not waited on", async () => {
  const silent = createServer(() => {});
  servers.push(silent);
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const started = Date.now();
  const result = await runTool("slack.messages", {}, { fetchSource: fetchAs(SID, () => `http://127.0.0.1:${(silent.address() as AddressInfo).port}`, APP, 200) });
  assert.deepEqual(result, { ok: false, text: "The Slack backend could not be reached." });
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  silent.closeAllConnections();
});

test("every tool is declared once, and the writes are exactly the ones a person approves", () => {
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, TOOLS.length);
  assert.deepEqual(TOOLS.filter((tool) => tool.write).map((tool) => tool.name), WRITES.map((write) => write.tool));
  assert.deepEqual(TOOLS.filter((tool) => !tool.write).map((tool) => tool.name), READS.map((read) => read.tool));
  for (const tool of TOOLS) assert.ok(tool.required.every((name) => Object.hasOwn(tool.params, name)), tool.name);
});

test("specsFor gives the named tools' specs and nothing that runs them", () => {
  const specs = specsFor(["slack.thread", "slack.send", "no.such"]);
  assert.deepEqual(specs.map((spec) => spec.name), ["slack.thread", "slack.send"]);
  assert.ok(specs.every((spec) => !("run" in spec)));
  assert.deepEqual(specs[0].params.id.type, "string");
});

test("a source's refusal comes back in its own words, and a source that is down says so", async () => {
  assert.deepEqual((await run("slack.messages", {}, 401, { error: "Slack is not connected. Connect Slack." })).text, "Slack is not connected. Connect Slack.");
  const failed = await run("jira.update_issue", { key: "APP-12", description: "New" }, 400, { error: "Jira refused the description." });
  assert.deepEqual({ ok: failed.ok, text: failed.text }, { ok: false, text: "Nothing changed on APP-12: Jira refused the description." });
  const html = await run("github.my_issues", {}, 500, "<html>Bad gateway</html>");
  assert.deepEqual({ ok: html.ok, text: html.text }, { ok: false, text: "GitHub answered with HTTP 500." });
  const nowhere = await runTool("outlook.messages", {}, { fetchSource: fetchAs(SID, () => "http://127.0.0.1:1", APP) });
  assert.deepEqual(nowhere, { ok: false, text: "The Outlook backend could not be reached." });
});

// Paging. A long result is given a part at a time, and the model reads on with skip.

const READ_ON = /\nShowing (items|characters) ([\d,]+)–([\d,]+) of ([\d,]+)\. Call again with "skip": (\d+) to read on\.$/;
const AT_END = /\nShowing (items|characters) ([\d,]+)–([\d,]+) of ([\d,]+): the end\.$/;
const TOO_LONG = /^([^]*)…\n\(Item (\d+) is too long to show whole: only its start is shown\.\)$/;
const number = (text: string) => Number(text.replaceAll(",", ""));

// Calls a tool from the start, then with each skip its last line gives, until the last line stops
// saying how to read on. Every part must fit in what the model is shown and move forward.
async function readOn(tool: string, args: Record<string, Json>, ctx: Parameters<typeof runTool>[2]) {
  const parts: Array<{ skip: number; text: string }> = [];
  for (let skip = 0; ;) {
    const result = await runTool(tool, skip ? { ...args, skip } : args, ctx);
    assert.equal(result.ok, true, result.text);
    assert.ok(result.text.length <= MAX_OBSERVATION, `${tool} at skip ${skip}: ${result.text.length} characters`);
    parts.push({ skip, text: result.text });
    const next = result.text.match(READ_ON);
    if (!next) return parts;
    assert.equal(number(next[2]), skip + 1, `${tool}: a part starts where the last one stopped`);
    assert.equal(Number(next[5]), number(next[3]), `${tool}: the skip offered is the last one shown`);
    assert.ok(Number(next[5]) > skip, `${tool}: reading on moves forward`);
    assert.ok(parts.length < 100, `${tool}: reading on ends`);
    skip = Number(next[5]);
  }
}

// Items of varied length, the eighth longer than everything the model can be shown at once.
const pad = (index: number) => (index === 7 ? "y".repeat(5000) : "x".repeat((index * 37) % 150));
const SENT = "2026-11-29T09:30:00.000Z";
const LISTS: Array<{ tool: string; args: Record<string, Json>; key: string; item: (index: number) => unknown }> = [
  { tool: "jira.my_issues", args: {}, key: "issues", item: (index) => ({ key: `APP-${index + 1}`, summary: `Issue ${index + 1}`, status: "To Do", issueType: "Task", updated: SENT, description: "Some words. ".repeat(index % 20), sprints: [], labels: [pad(index)], storyPointEstimate: null, reporter: "Dana" }) },
  { tool: "jira.projects", args: {}, key: "projects", item: (index) => ({ key: `P${index}${pad(index)}`, name: `Project ${index}` }) },
  { tool: "jira.transitions", args: { key: "APP-12" }, key: "transitions", item: (index) => ({ id: `${index}${pad(index)}`, name: `Step ${index}`, status: "Done" }) },
  { tool: "jira.search", args: { jql: "project = APP" }, key: "issues", item: (index) => ({ key: `APP-${index + 1}`, summary: `Issue ${index + 1}`, status: "To Do", issueType: "Task", updated: SENT, url: `https://x.atlassian.net/browse/APP-${index + 1}`, sprints: [], labels: [pad(index)], storyPointEstimate: null, reporter: "Dana", assignee: null }) },
  { tool: "github.my_issues", args: {}, key: "issues", item: (index) => ({ kind: "issue", repository: `acme/r${index}`, number: index + 1, title: `Title ${index}`, updatedAt: SENT, url: `https://github.com/acme/r${index}/issues/${index + 1}${pad(index)}` }) },
  { tool: "github.search", args: { query: "is:issue" }, key: "results", item: (index) => ({ repository: `acme/r${index}`, number: index + 1, kind: "issue", title: `Title ${index}`, state: "open", draft: false, author: "dana", assignees: [], labels: [], comments: index, updatedAt: SENT, url: `https://github.com/acme/r${index}/issues/${index + 1}${pad(index)}` }) },
  { tool: "github.repos", args: {}, key: "repositories", item: (index) => ({ fullName: `acme/r${index}`, private: false, archived: false, description: `Repository ${index}`, defaultBranch: "main", pushedAt: SENT, url: `https://github.com/acme/r${index}${pad(index)}` }) },
  { tool: "slack.messages", args: {}, key: "messages", item: (index) => ({ id: `C1:${index}.1`, kind: "mention", from: `Person ${index}`, where: `#c${pad(index)}`, text: `hello ${index}`, sentAt: SENT }) },
  { tool: "slack.search", args: { query: "hello" }, key: "messages", item: (index) => ({ id: `C1:${index}.1`, from: `Person ${index}`, sentAt: SENT, text: `hello ${index}`, replies: 0, channelId: "C1", where: `#c${pad(index)}`, url: `https://x.slack.com/archives/C1/p${index}`, threadId: null }) },
  { tool: "slack.history", args: { conversation: "C1" }, key: "messages", item: (index) => ({ id: `C1:${index}.1`, from: `Person ${index}`, sentAt: SENT, text: `hello ${pad(index)}`, replies: index % 3 }) },
  { tool: "slack.people", args: { name: "person" }, key: "people", item: (index) => ({ id: `U${index}`, handle: `person${index}`, realName: `Person ${pad(index)}`, displayName: "", title: "", dm: null }) },
  { tool: "outlook.messages", args: {}, key: "messages", item: (index) => ({ id: `M${index}`, from: `Sender ${index}${pad(index)}`, subject: `Subject ${index}`, receivedAt: SENT }) },
  { tool: "outlook.search", args: { query: "budget" }, key: "messages", item: (index) => ({ id: `M${index}`, from: `Sender ${index}${pad(index)}`, subject: `Subject ${index}`, receivedAt: SENT, preview: `Text ${index}` }) },
  { tool: "outlook.recent", args: { folder: "sentitems" }, key: "messages", item: (index) => ({ id: `M${index}`, from: `You${pad(index)}`, to: [`person${index}@example.com`], subject: `Subject ${index}`, receivedAt: SENT }) },
  { tool: "teams.messages", args: {}, key: "messages", item: (index) => ({ id: `19:a@b:${index}`, kind: "dm", from: `Person ${index}`, where: `Chat ${pad(index)}`, text: `hi ${index}`, sentAt: SENT }) },
  { tool: "teams.chats", args: {}, key: "chats", item: (index) => ({ id: `19:c${index}@thread.v2`, kind: "group", topic: `Topic ${index}`, members: [`Person ${index}`], lastActivity: SENT, preview: null, url: `https://teams.microsoft.com/c${index}${pad(index)}` }) },
  { tool: "teams.search", args: { query: "hi" }, key: "messages", item: (index) => ({ id: `19:a@b:${index}${pad(index)}`, chatId: "19:a@b", from: `Person ${index}`, sentAt: SENT, text: `hi ${index}` }) },
  { tool: "notion.pages", args: {}, key: "pages", item: (index) => ({ id: `page-${index}${pad(index)}`, title: `Page ${index}`, updatedAt: SENT }) },
  { tool: "notion.search", args: {}, key: "results", item: (index) => ({ id: `${index}`, kind: "page", title: `Page ${index}`, updatedAt: SENT, url: `https://notion.so/${pad(index)}`, parent: "workspace" }) },
  { tool: "notion.rows", args: { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }, key: "rows", item: (index) => ({ id: `${index}`, title: `Row ${index}`, updatedAt: SENT, url: `https://notion.so/${pad(index)}`, properties: [`Status: Step ${index}`] }) },
];

// Lines of varied length, one longer than everything the model can be shown at once.
const words = (index: number) => (index === 30 ? "long ".repeat(1500).trim() : `word${index} `.repeat((index * 7) % 60).trim());
// A last-resort read's long answer: a list of items, each shown as its lines, the long one cut.
const apiLong = (tool: string, path: string) => {
  const items = Array.from({ length: 150 }, (_, index) => ({ id: `${index}`, text: words(index) }));
  return { tool, args: { path }, answer: { answer: items }, full: apiText(items) };
};
const TEXTS: Array<{ tool: string; args: Record<string, Json>; answer: unknown; full: string }> = [
  (() => {
    // An issue's description keeps its own line breaks, and has a run with no break or space to cut at.
    const description = Array.from({ length: 120 }, (_, index) => (index === 60 ? "z".repeat(5000) : words(index))).join("\n");
    const issue = { key: "APP-12", summary: "Plan", status: "To Do", issueType: "Task", updated: SENT, created: SENT, url: "https://x.atlassian.net/browse/APP-12", sprints: [], labels: [], storyPointEstimate: null, reporter: "Dana", assignee: null, priority: null, dueDate: null, parent: null, description, commentCount: 0, comments: [], links: [], subtasks: [], attachments: [] };
    const fields = "APP-12 [To Do, Task] Plan | unassigned | reported by Dana | updated 2026-11-29 09:30 UTC | https://x.atlassian.net/browse/APP-12\ncreated 2026-11-29 09:30 UTC";
    return { tool: "jira.issue", args: { key: "APP-12" }, answer: { issue }, full: `${fields}\n\nDescription:\n${description}\n\nNo subtasks.\nNo linked issues.\nNo attachments.\n\nNo comments.` };
  })(),
  (() => {
    // A page keeps its own line breaks, and has a run with no break or space to cut at.
    const content = Array.from({ length: 120 }, (_, index) => (index === 60 ? "z".repeat(5000) : words(index))).join("\n");
    return { tool: "notion.page", args: { id: "1f2e3d4c-5b6a-4789-8abc-def012345678" }, answer: { id: "x", title: "Plan", updatedAt: SENT, content }, full: `Plan (edited 2026-11-29 09:30 UTC)\n${content}` };
  })(),
  (() => {
    const thread = Array.from({ length: 80 }, (_, index) => ({ author: `P${index}`, createdAt: SENT, body: words(index) }));
    const answer = { repository: "acme/api", number: 12, kind: "issue", title: "Long talk", state: "open", stateReason: null, draft: false, author: "dana", assignees: [], labels: [], comments: 80, milestone: null, createdAt: SENT, updatedAt: SENT, closedAt: null, url: "https://github.com/acme/api/issues/12", body: "", thread, pullRequest: null };
    const head = ["acme/api#12 [issue, open] Long talk", "https://github.com/acme/api/issues/12", "By dana, created 2026-11-29 09:30 UTC, updated 2026-11-29 09:30 UTC", "Assigned to nobody | labels none | milestone none", "", "Description:", "(none)", "", "80 comments:"];
    return { tool: "github.item", args: { repository: "acme/api", number: 12 }, answer, full: [...head, ...thread.map((comment) => `${comment.author}, 2026-11-29 09:30 UTC: ${comment.body}`)].join("\n") };
  })(),
  (() => {
    const messages = Array.from({ length: 80 }, (_, index) => ({ id: `C1:${index}.1`, from: `P${index}`, sentAt: SENT, text: words(index), replies: 0 }));
    return { tool: "slack.thread", args: { id: "C0123ABC:1712345678.000100" }, answer: { threaded: true, messages }, full: ["The thread:", "80 messages:", ...messages.map((message) => `${message.id} | ${message.from} | 2026-11-29 09:30 UTC | ${message.text}`)].join("\n") };
  })(),
  (() => {
    const messages = Array.from({ length: 80 }, (_, index) => ({ id: `M${index}`, from: `P${index}`, subject: `S${index}`, receivedAt: SENT, content: words(index) }));
    return { tool: "outlook.thread", args: { id: "AAMkAGI2=" }, answer: { messages }, full: ["80 emails in that conversation:", ...messages.map((message) => `${message.id} | from ${message.from}, 2026-11-29 09:30 UTC, "${message.subject}":\n  ${message.content}`)].join("\n") };
  })(),
  (() => {
    const chat = { id: "19:c@thread.v2", kind: "group", topic: "Plan", members: ["Ana"], lastActivity: null, preview: null, url: "https://teams.microsoft.com/c" };
    const messages = Array.from({ length: 50 }, (_, index) => ({ id: `19:c@thread.v2:${index}`, from: `P${index}`, sentAt: SENT, text: words(index), mentionsMe: false }));
    return { tool: "teams.chat", args: { id: "19:c@thread.v2" }, answer: { chat, messages, olderBefore: null }, full: ["19:c@thread.v2 | group chat \"Plan\" with Ana | https://teams.microsoft.com/c", "50 messages, newest first:", ...messages.map((message) => `${message.id} | ${message.from}, 2026-11-29 09:30 UTC: ${message.text}`), "These go back to the start of the chat."].join("\n") };
  })(),
  apiLong("jira.api", "/rest/api/3/issue/APP-12/changelog"),
  apiLong("github.api", "/repos/acme/api/pulls/42/commits"),
  apiLong("slack.api", "/conversations.history?channel=C0123ABC&limit=200"),
  apiLong("outlook.api", "/v1.0/me/messages?$select=subject&$top=100"),
  apiLong("teams.api", "/v1.0/me/chats?$top=50"),
  apiLong("notion.api", "/v1/blocks/1f2e3d4c-5b6a-4789-8abc-def012345678/children?page_size=100"),
];

test("every read whose result can be long takes skip, and is in a paging test below", () => {
  const paged = TOOLS.filter((tool) => Object.hasOwn(tool.params, "skip"));
  assert.deepEqual(paged.map((tool) => tool.name).sort(), [...LISTS, ...TEXTS].map((entry) => entry.tool).sort());
  for (const tool of paged) {
    assert.equal(tool.write, false);
    assert.equal(tool.params.skip.type, "number");
    assert.ok(!tool.required.includes("skip"), tool.name);
    assert.ok(tool.description.endsWith("Long results come in parts: the last line says how to read on."), tool.name);
  }
  assert.match(TOOLS.find((tool) => tool.name === "notion.page")!.params.skip.description, /^How many characters to skip/);
  assert.match(TOOLS.find((tool) => tool.name === "notion.pages")!.params.skip.description, /^How many items to skip/);
});

for (const list of LISTS) {
  test(`${list.tool} read on with skip gives every item once, in order, from the same request`, async () => {
    const items = Array.from({ length: 70 }, (_, index) => list.item(index));
    const answer: Record<string, unknown> = { [list.key]: items };
    const source = await fakeSource(200, answer);
    const parts = await readOn(list.tool, list.args, source.ctx);
    assert.ok(parts.length >= 3, `${parts.length} parts`);
    const total = parts[0].text.split("\n")[0].match(/^(\d+) /)![1];
    assert.equal(total, "70");
    // Each part: its count, from where it starts, its items, then which items those were.
    const shown: string[] = [];
    for (const { skip, text } of parts) {
      const lines = text.split("\n");
      assert.ok(skip ? lines[0].endsWith(`, from item ${skip + 1}:`) : lines[0].endsWith(":"), lines[0]);
      assert.match(text, parts.at(-1)!.text === text ? AT_END : READ_ON);
      shown.push(lines.slice(1, -1).join("\n"));
    }
    assert.ok(parts.at(-1)!.text.endsWith("Showing items " + `${parts.at(-1)!.skip + 1}–70 of 70: the end.`));
    // The same list, one item at a time, is what each item looks like whole.
    const alone: string[] = [];
    for (const item of items) {
      answer[list.key] = [item];
      const { text } = await runTool(list.tool, list.args, source.ctx);
      alone.push(text.slice(text.indexOf("\n") + 1).replace(AT_END, ""));
    }
    // The item too long to show is shown alone and cut, with a note, and the next part goes past it.
    const cut = shown.findIndex((part) => TOO_LONG.test(part));
    assert.ok(cut > 0, "the long item is shown cut");
    const [, start, position] = shown[cut].match(TOO_LONG)!;
    assert.equal(position, "8");
    assert.ok(start.length > 1000 && alone[7].startsWith(start.slice(0, 1000)), "what is shown of it is its start");
    shown[cut] = alone[7];
    assert.equal(shown.join("\n"), alone.join("\n"));
    assert.ok(source.seen.every((seen) => seen.path === source.seen[0].path && seen.method === "GET" && seen.body === ""), "the source is asked the same thing every time");
  });
}

for (const text of TEXTS) {
  test(`${text.tool} read on with skip gives every character once, in order, cut between lines or words`, async () => {
    const source = await fakeSource(200, text.answer);
    const parts = await readOn(text.tool, text.args, source.ctx);
    assert.ok(parts.length >= 3, `${parts.length} parts`);
    const bodies = parts.map((part) => part.text.slice(0, part.text.lastIndexOf("\n")));
    assert.equal(bodies.join(""), text.full);
    parts.forEach((part, index) => {
      const [, unit, first, last, total] = part.text.match(index === parts.length - 1 ? AT_END : READ_ON)!;
      assert.deepEqual([unit, number(first), number(last), number(total)], ["characters", part.skip + 1, part.skip + bodies[index].length, text.full.length]);
      // A cut ends at a line break if there is one in the last 300 characters, else at a space if there is one.
      const near = bodies[index].slice(-300);
      if (index < parts.length - 1 && /[\n ]/.test(near)) assert.match(bodies[index], near.includes("\n") ? /\n$/ : / $/, `${text.tool} part ${index + 1}`);
    });
    assert.ok(source.seen.every((seen) => seen.path === source.seen[0].path && seen.method === "GET" && seen.body === ""), "the source is asked the same thing every time");
  });
}

test("a text exactly as long as the model is shown is given whole; one character more is given in parts", async () => {
  const header = "Plan (edited 2026-11-29 09:30 UTC)\n";
  const page = (length: number) => ({ id: "x", title: "Plan", updatedAt: SENT, content: "a\n".repeat(length).slice(0, length - header.length) });
  const exact = await run("notion.page", { id: "1f2e3d4c5b6a47898abcdef012345678" }, 200, page(MAX_OBSERVATION));
  assert.equal(exact.text, header + page(MAX_OBSERVATION).content);
  const over = await run("notion.page", { id: "1f2e3d4c5b6a47898abcdef012345678" }, 200, page(MAX_OBSERVATION + 1));
  assert.ok(over.text.length <= MAX_OBSERVATION, `${over.text.length} characters`);
  assert.match(over.text, /\nShowing characters 1–[\d,]+ of 4,001\. Call again with "skip": \d+ to read on\.$/);
});

test("the last line keeps its room when the numbers in it are long", async () => {
  // 12,345 items, each as long as fits beside it, read from the furthest skip allowed.
  const pages = Array.from({ length: 12_345 }, (_, index) => ({ id: `${index}`.padStart(5, "0") + "p".repeat(index % 400), title: "T", updatedAt: SENT }));
  const source = await fakeSource(200, { pages });
  for (const skip of [0, 9_000, 10_000]) {
    const { ok, text } = await runTool("notion.pages", { skip }, source.ctx);
    assert.ok(ok);
    assert.ok(text.length <= MAX_OBSERVATION && text.length > MAX_OBSERVATION - 500, `${text.length} characters at skip ${skip}`);
    assert.match(text, new RegExp(`\\nShowing items ${(skip + 1).toLocaleString("en-US")}–[\\d,]+ of 12,345\\. Call again with "skip": \\d+ to read on\\.$`));
  }
  const long = await run("notion.pages", {}, 200, { pages: [{ id: "q".repeat(10_000), title: "T", updatedAt: SENT }, ...pages.slice(0, 20_000)] });
  assert.ok(long.text.length <= MAX_OBSERVATION, `${long.text.length} characters`);
  assert.match(long.text, /\n\(Item 1 is too long to show whole: only its start is shown\.\)\nShowing items 1–1 of 12,346\. Call again with "skip": 1 to read on\.$/);
});

test("a result that fits is given as it is, with no way to read on, even when skip is 0", async () => {
  const read = READS.find((entry) => entry.tool === "jira.my_issues")!;
  for (const args of [{}, { skip: 0 }] as Array<Record<string, Json>>) assert.deepEqual(await run(read.tool, args, 200, read.answer).then(({ ok, text }) => ({ ok, text })), { ok: true, text: read.text });
  const page = READS.find((entry) => entry.tool === "notion.page")!;
  assert.equal((await run(page.tool, { ...page.args, skip: 0 }, 200, page.answer)).text, page.text);
});

test("skip from the middle of a short list says where it starts and that it is the end", async () => {
  const read = READS.find((entry) => entry.tool === "jira.transitions")!;
  assert.equal((await run(read.tool, { ...read.args, skip: 1 }, 200, read.answer)).text, "2 status changes for APP-12, from item 2:\ntransitionId 21: \"Start review\" moves it to In Review\nShowing items 2–2 of 2: the end.");
  const page = READS.find((entry) => entry.tool === "notion.page")!;
  assert.equal((await run(page.tool, { ...page.args, skip: 60 }, 200, page.answer)).text, "Q1: ship search\nQ2: offline mode\nShowing characters 61–92 of 92: the end.");
});

test("skip past the end says how many there are, and is not a failure", async () => {
  const issues = READS.find((entry) => entry.tool === "jira.my_issues")!;
  assert.deepEqual(await run("jira.my_issues", { skip: 2 }, 200, issues.answer).then(({ ok, text }) => ({ ok, text })), { ok: true, text: "There are only 2 open Jira issues." });
  const page = READS.find((entry) => entry.tool === "notion.page")!;
  assert.deepEqual(await run(page.tool, { ...page.args, skip: 500 }, 200, page.answer).then(({ ok, text }) => ({ ok, text })), { ok: true, text: "There are only 92 characters." });
  assert.equal((await run("teams.messages", { skip: 3 }, 200, { messages: [] })).text, "No Teams messages.");
});

test("a skip that is not a whole number in range fails with what it must be, and never reaches the source", async () => {
  const cases: Array<[string, Record<string, Json>, string]> = [
    ["slack.messages", { skip: -1 }, "skip must be a whole number from 0 to 10,000."],
    ["slack.messages", { skip: 1.5 }, "skip must be a whole number from 0 to 10,000."],
    ["outlook.messages", { skip: 10_001 }, "skip must be a whole number from 0 to 10,000."],
    ["jira.my_issues", { skip: "18" }, "skip must be a number."],
    ["notion.page", { id: "1f2e3d4c5b6a47898abcdef012345678", skip: 1_000_001 }, "skip must be a whole number from 0 to 1,000,000."],
    ["outlook.thread", { id: "AAMkAGI2=", skip: -3900 }, "skip must be a whole number from 0 to 1,000,000."],
    ["jira.update_issue", { key: "APP-12", description: "x", skip: 1 }, "jira.update_issue takes no argument skip."],
  ];
  const source = await fakeSource(200, { messages: [] });
  for (const [name, args, text] of cases) assert.deepEqual(await runTool(name, args, source.ctx), { ok: false, text }, `${name} ${JSON.stringify(args)}`);
  assert.deepEqual(source.seen, []);
});

test("an empty list says so", async () => {
  assert.equal((await run("teams.messages", {}, 200, { messages: [] })).text, "No Teams messages.");
});

test("arguments outside a tool's declaration, or ids not shaped like the source's, never reach the source", async () => {
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["slack.thread", {}, /needs id/],
    ["slack.thread", { id: "C0123ABC:1712345678.000100", channel: "C999" }, /no argument channel/],
    ["github.comment", { repository: "acme/api", number: "7", body: "x" }, /number must be a number/],
    ["slack.thread", { id: "../../connection/disconnect" }, /Slack message id/],
    ["outlook.thread", { id: "AAMk?x=1" }, /email id/],
    ["teams.send", { id: "19:abc@thread.v2", text: "hi" }, /Teams message id/],
    ["notion.page", { id: "../pages" }, /Notion page id/],
    ["jira.transitions", { key: "APP-12/../../create" }, /Jira issue key/],
    ["jira.update_issue", { key: "APP-12" }, /at least one change/],
    ["jira.update_issue", { key: "APP-12", transitionId: "31&x" }, /transitionId/],
    ["github.comment", { repository: "acme/..", number: 7, body: "x" }, /owner\/name/],
    ["github.comment", { repository: "acme/api/issues", number: 7, body: "x" }, /owner\/name/],
    ["github.comment", { repository: "acme/api", number: 7.5, body: "x" }, /number must be/],
    ["no.such", {}, /no tool called no\.such/],
  ];
  const source = await fakeSource(200, { messages: [] });
  for (const [name, args, error] of cases) {
    const result = await runTool(name, args, source.ctx);
    assert.equal(result.ok, false, name);
    assert.match(result.text, error);
  }
  assert.deepEqual(source.seen, []);
});

test("a write whose values Jira or the source would refuse, as the Assistant's prepare route judges them, is never sent", async () => {
  const long = (n: number) => "x".repeat(n);
  const ticket = { projectKey: "APP", summary: "Ship it", description: "Details" };
  const cases: Array<[string, Record<string, Json>, RegExp]> = [
    ["jira.update_issue", { key: "APP-12", storyPointEstimate: 4 }, /storyPointEstimate must be one of: 1, 2, 3, 5, 8, 13, 21/],
    ["jira.update_issue", { key: "APP-12", storyPointEstimate: 0 }, /storyPointEstimate must be one of/],
    ["jira.update_issue", { key: "APP-12", description: long(32_768) }, /description must be at most 32,767 characters/],
    ["jira.comment", { key: "APP-12", body: long(32_768) }, /body must be at most 32,767 characters/],
    ["jira.create_issue", { ...ticket, projectKey: "1APP" }, /projectKey must be a Jira project key/],
    ["jira.create_issue", { ...ticket, projectKey: "A" }, /projectKey must be a Jira project key/],
    ["jira.create_issue", { ...ticket, summary: "   " }, /summary must be 1 to 255 characters/],
    ["jira.create_issue", { ...ticket, summary: long(256) }, /summary must be 1 to 255 characters/],
    ["jira.create_issue", { ...ticket, description: long(20_001) }, /description must be at most 20,000 characters/],
    ["jira.create_issue", { ...ticket, issueType: long(51) }, /issueType must be at most 50 characters/],
    ["github.comment", { repository: "acme/api", number: 7, body: long(65_537) }, /body must be at most 65,536 characters/],
    ["slack.send", { id: "C0123ABC:1712345678.000100", text: long(65_537) }, /text must be at most/],
    ["teams.send", { id: "19:abc@thread.v2:1712345678901", text: long(65_537) }, /text must be at most/],
    ["outlook.reply", { id: "AAMkAD", comment: long(65_537) }, /comment must be at most/],
  ];
  const source = await fakeSource(200, { key: "APP-13", url: "https://x.atlassian.net/browse/APP-13" });
  for (const [name, args, error] of cases) {
    const result = await runTool(name, args, source.ctx);
    assert.equal(result.ok, false, `${name} ${JSON.stringify(args).slice(0, 80)}`);
    assert.match(result.text, error);
  }
  assert.deepEqual(source.seen, []);
  // At the limits, each is sent.
  for (const [name, args] of [["jira.update_issue", { key: "APP-12", storyPointEstimate: 21 }], ["jira.create_issue", { ...ticket, summary: long(255), description: long(20_000), issueType: long(50) }], ["jira.update_issue", { key: "APP-12", description: long(32_767) }], ["jira.comment", { key: "APP-12", body: long(32_767) }]] as const) {
    assert.equal((await runTool(name, args, source.ctx)).ok, true, name);
  }
  assert.equal(source.seen.length, 4);
});

test("a board refuses story points off Jira's scale before proposing them, from the tool's own declaration", () => {
  const options = { manifest: specsFor(["jira.update_issue"]), child: false, toolsAllowed: ["jira.update_issue"], open: ["jira"], stepsLeft: 7, turnsSpare: 40 };
  const propose = (storyPointEstimate: number) => parseAction(JSON.stringify({ thought: "t", action: { type: "propose", tool: "jira.update_issue", args: { key: "APP-12", storyPointEstimate }, why: "Asked to." } }), options);
  const refused = propose(4);
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.error, /"storyPointEstimate" must be one of: 1, 2, 3, 5, 8, 13, 21/);
  assert.equal(propose(8).ok, true);
});

test("jira.update_issue removes an estimate with null, as the Today page's editor does, and still refuses other values", async () => {
  const result = await run("jira.update_issue", { key: "APP-12", storyPointEstimate: null }, 200, { ok: true });
  assert.deepEqual({ ok: result.ok, text: result.text }, { ok: true, text: "Updated APP-12 (removed the story points)." });
  assert.equal(result.seen.length, 1);
  assert.equal(result.seen[0].path, "/api/jira/issues/APP-12");
  assert.deepEqual(JSON.parse(result.seen[0].body), { storyPointEstimate: null });

  // The model is told how to remove one.
  const [spec] = specsFor(["jira.update_issue"]);
  assert.match(spec.params.storyPointEstimate.description, /null to remove the estimate/);

  // A board lets the proposal through; other values off the scale or of the wrong type are still refused.
  const options = { manifest: specsFor(["jira.update_issue"]), child: false, toolsAllowed: ["jira.update_issue"], open: ["jira"], stepsLeft: 7, turnsSpare: 40 };
  const propose = (storyPointEstimate: Json) => parseAction(JSON.stringify({ thought: "t", action: { type: "propose", tool: "jira.update_issue", args: { key: "APP-12", storyPointEstimate }, why: "Asked to." } }), options);
  const allowed = propose(null);
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.ok && allowed.action.type === "propose" ? allowed.action.args : null, { key: "APP-12", storyPointEstimate: null });
  for (const bad of [4, "", "null", false]) assert.equal(propose(bad).ok, false, JSON.stringify(bad));

  const source = await fakeSource(200, { ok: true });
  for (const bad of [4, "", "null", false]) assert.equal((await runTool("jira.update_issue", { key: "APP-12", storyPointEstimate: bad }, source.ctx)).ok, false, JSON.stringify(bad));
  // Only story points may be cleared this way.
  assert.match((await runTool("jira.update_issue", { key: "APP-12", description: null }, source.ctx)).text, /description must be a string/);
  assert.deepEqual(source.seen, []);
});

test("the gateway takes a list of non-empty strings, and refuses anything else, as the board does", () => {
  const tool: ToolSpec = {
    name: "mail.send",
    source: "outlook",
    write: true,
    description: "Send an email.",
    params: {
      to: { type: "strings", description: "Who it goes to." },
      labels: { type: "strings", description: "Labels, or null to clear them.", nullable: true },
      flags: { type: "strings", description: "Flags.", enum: ["urgent", "private"] },
    },
    required: ["to"],
  };
  assert.equal(argsError(tool, { to: ["ana@x.test", "lee@x.test"], labels: null, flags: ["private"] }), null);
  assert.equal(argsError(tool, { to: [] }), null);
  assert.equal(argsError(tool, { to: Array.from({ length: MAX_LIST }, (_, index) => `p${index}`) }), null);
  const cases: Array<[Record<string, Json>, string]> = [
    [{ to: "ana@x.test" }, "to must be a list of strings."],
    [{ to: null }, "to must be a list of strings."],
    [{ to: { 0: "ana@x.test" } }, "to must be a list of strings."],
    [{ to: ["ana@x.test", 7] }, "to must hold only non-empty strings."],
    [{ to: ["ana@x.test", ""] }, "to must hold only non-empty strings."],
    [{ to: [" "] }, "to must hold only non-empty strings."],
    [{ to: Array.from({ length: MAX_LIST + 1 }, (_, index) => `p${index}`) }, "to must hold at most 50 items."],
    [{ to: ["a"], flags: ["urgent", "loud"] }, "each item of flags must be one of: urgent, private."],
    [{ labels: ["x"] }, "mail.send needs to."],
  ];
  for (const [args, text] of cases) assert.equal(argsError(tool, args), text, JSON.stringify(args));
});

test("a write that sends text never sends it empty, and one that clears a field may", async () => {
  const blank = "  \n ";
  const cases: Array<[string, Record<string, Json>, string]> = [
    ["jira.comment", { key: "APP-12", body: blank }, "body must not be empty."],
    ["github.comment", { repository: "acme/api", number: 7, body: blank }, "body must not be empty."],
    ["slack.send", { id: "C0123ABC", text: blank }, "text must not be empty."],
    ["outlook.reply", { id: "AAMk=", comment: blank }, "comment must not be empty."],
    ["outlook.send", { to: ["lee@example.com"], subject: "Q3", body: blank }, "body must not be empty."],
    ["teams.send", { chat: "19:abc@thread.v2", text: blank }, "text must not be empty."],
    ["notion.append", { id: "1f2e3d4c5b6a47898abcdef012345678", text: blank }, "text must not be empty."],
    ["notion.comment", { id: "1f2e3d4c5b6a47898abcdef012345678", text: blank }, "text must not be empty."],
  ];
  for (const [tool, args, text] of cases) {
    const result = await run(tool, args, 200, {});
    assert.deepEqual({ tool, ok: result.ok, text: result.text, sent: result.seen.length }, { tool, ok: false, text, sent: 0 });
  }
  const cleared = await run("jira.update_issue", { key: "APP-12", description: "" }, 200, {});
  assert.deepEqual([cleared.ok, cleared.seen.length], [true, 1]);
});

test("a tool reads an item's link only when it is https and on the app's own hosts", async () => {
  const opened: Array<[string, Record<string, Json>, string]> = [
    ["jira.issue", { key: "https://acme.atlassian.net/browse/APP-12" }, "/api/jira/issues/APP-12?site=acme.atlassian.net"],
    ["slack.thread", { id: "https://acme.slack.com/archives/C0123ABC/p1712345678000100" }, "/api/slack/messages/C0123ABC%3A1712345678.000100/thread"],
    ["outlook.thread", { id: "https://outlook.office.com/owa/?ItemID=AAMk%2Bx%2F%3D" }, "/api/outlook/messages/AAMk_x-%3D/thread"],
    ["teams.chat", { id: "https://teams.microsoft.com/l/chat/19%3Aabc%40thread.v2/0" }, "/api/teams/chats/19%3Aabc%40thread.v2/messages"],
    ["notion.page", { id: "https://www.notion.so/acme/Roadmap-1f2e3d4c5b6a47898abcdef012345678" }, "/api/notion/pages/1f2e3d4c5b6a47898abcdef012345678/content"],
    ["github.item", { repository: "https://github.com/acme/api/issues/12" }, "/api/github/repos/acme/api/issues/12"],
  ];
  for (const [tool, args, path] of opened) assert.equal((await run(tool, args, 500, {})).seen[0]?.path, path, tool);
  const refused: Array<[string, Record<string, Json>]> = [
    ["jira.issue", { key: "http://acme.atlassian.net/browse/APP-12" }],
    ["jira.issue", { key: "https://evil.example/browse/APP-12" }],
    ["slack.thread", { id: "https://slack.com.evil.example/archives/C0123ABC/p1712345678000100" }],
    ["outlook.thread", { id: "http://outlook.office.com/owa/?ItemID=AAMk" }],
    ["teams.chat", { id: "https://evil.example/l/chat/19%3Aabc%40thread.v2/0" }],
    ["notion.page", { id: "http://www.notion.so/Roadmap-1f2e3d4c5b6a47898abcdef012345678" }],
  ];
  for (const [tool, args] of refused) {
    const result = await run(tool, args, 200, {});
    assert.deepEqual({ tool, ok: result.ok, sent: result.seen.length }, { tool, ok: false, sent: 0 });
  }
});
