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

test("requires a connected Jira site", async () => {
  const api = createJiraApi({ jiraConnection: { ...connection, connected: false }, getAccessToken: async () => "token", fetchImpl: fetch });
  await assert.rejects(api.getAssignedIssues(), /not connected/i);
});
