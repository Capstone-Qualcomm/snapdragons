import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiraApi } from "./jira-api.ts";

const connection = { connected: true, enabled: true, connectedAt: null, cloudId: "cloud/id", sites: [{ id: "cloud/id", url: "https://example.atlassian.net" }], token: null };

test("maps assigned Jira issues and paginates with nextPageToken", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const api = createJiraApi({ jiraConnection: connection, getAccessToken: async () => "token", fetchImpl: async (input, init) => {
    const url = String(input);
    if (url.endsWith("/field")) return Response.json([{ id: "custom_sprint", name: "Sprint" }, { id: "custom_points", name: "Story Points" }]);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body });
    return requests.length === 1
      ? Response.json({ issues: [{ key: "APP-1", fields: { summary: "A task", status: { name: "To Do" }, issuetype: { name: "Task" }, description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Details" }] }] }, custom_sprint: [{ name: "Sprint 4" }], custom_points: 5 } }], nextPageToken: "next" })
      : Response.json({ issues: [{ key: "APP-2", fields: { summary: "Another" } }], isLast: true });
  } });
  const issues = await api.getAssignedIssues();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.nextPageToken, "next");
  assert.deepEqual(issues.map(({ key, url, description, sprints, storyPointEstimate }) => ({ key, url, description, sprints, storyPointEstimate })), [
    { key: "APP-1", url: "https://example.atlassian.net/browse/APP-1", description: "Details", sprints: ["Sprint 4"], storyPointEstimate: 5 },
    { key: "APP-2", url: "https://example.atlassian.net/browse/APP-2", description: "", sprints: [], storyPointEstimate: null },
  ]);
});

const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const words = (text: string, href?: string) => ({ type: "text", text, ...(href ? { marks: [{ type: "link", attrs: { href } }] } : {}) });
const item = (...content: unknown[]) => ({ type: "listItem", content });

test("reads a description's mentions, links, cards, dates, statuses and lists as plain text", async () => {
  const description = { type: "doc", version: 1, content: [
    { type: "heading", attrs: { level: 2 }, content: [words("Steps")] },
    paragraph(
      { type: "mention", attrs: { id: "acc-sam", text: "@Sam Ortiz" } }, words(" please check the "), words("runbook", "https://wiki.example/runbook"),
      words(", or "), words("https://x.example", "https://x.example"), words(" by "), { type: "date", attrs: { timestamp: "1766102400000" } },
      words(". It is "), { type: "status", attrs: { text: "BLOCKED", color: "red" } }, words(" "), { type: "emoji", attrs: { shortName: ":fire:", text: "🔥" } },
    ),
    { type: "bulletList", content: [item(paragraph(words("Sign in")), { type: "orderedList", attrs: { order: 3 }, content: [item(paragraph(words("Open settings"))), item(paragraph(words("Save")))] }), item(paragraph(words("Sign out")))] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [words("Write it")] }, { type: "taskItem", attrs: { state: "TODO" }, content: [words("Ship it")] }] },
    paragraph({ type: "inlineCard", attrs: { url: "https://example.atlassian.net/browse/APP-3" } }),
    { type: "blockCard", attrs: { url: "https://github.com/acme/api/pull/7" } },
    { type: "blockquote", content: [paragraph(words("Quoted"))] },
    { type: "table", content: [{ type: "tableRow", content: [{ type: "tableHeader", content: [paragraph(words("Env"))] }, { type: "tableCell", content: [paragraph(words("prod"))] }] }] },
  ] };
  const api = createJiraApi({ jiraConnection: connection, getAccessToken: async () => "token", fetchImpl: async (input) => String(input).endsWith("/field")
    ? Response.json([])
    : Response.json({ issues: [{ key: "APP-1", fields: { summary: "A task", description } }], isLast: true }) });
  const [issue] = await api.getAssignedIssues();
  assert.equal(issue.description, [
    "Steps",
    "@Sam Ortiz please check the runbook (https://wiki.example/runbook), or https://x.example by 2025-12-19. It is [BLOCKED] 🔥",
    "- Sign in",
    "  3. Open settings",
    "  4. Save",
    "- Sign out",
    "[x] Write it",
    "[ ] Ship it",
    "https://example.atlassian.net/browse/APP-3",
    "https://github.com/acme/api/pull/7",
    "> Quoted",
    "Env | prod",
  ].join("\n"));
});

test("requires a connected Jira site", async () => {
  const api = createJiraApi({ jiraConnection: { ...connection, connected: false }, getAccessToken: async () => "token", fetchImpl: fetch });
  await assert.rejects(api.getAssignedIssues(), /not connected/i);
});
