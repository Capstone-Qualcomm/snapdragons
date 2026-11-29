import { api } from "../../lib/api";
import { postGitHubComment } from "../Today/github";
import { updateJiraIssue } from "../Today/jira";
import type { JiraChanges } from "../Today/jira";

export type JiraTicketDraft = { projectKey: string; summary: string; description: string; issueType: string };

// Provider operations live behind one capability map. Adding a connection adds
// its adapter here; planning and review stay shared across providers.
export const actionAdapters = {
  notion: {
    readDocument: (pageId: string) => api<{ id: string; title: string; url: string; content: string }>(`/api/notion/pages/${encodeURIComponent(pageId)}/content`),
  },
  jira: {
    getProjects: () => api<{ projects: Array<{ key: string; name: string }> }>("/api/jira/projects"),
    updateIssue: (issueKey: string, changes: JiraChanges) => updateJiraIssue(issueKey, changes),
    createTicket: (ticket: JiraTicketDraft) => api<{ key: string; url: string }>("/api/jira/issues/create", ticket),
  },
  github: {
    postComment: (repository: string, issueNumber: number, text: string) => postGitHubComment(repository, issueNumber, text),
  },
  outlook: {
    perform: (messageId: string, action: "reply" | "delete", value: string | null) => api<{ markedRead?: boolean }>(
      `/api/outlook/messages/${encodeURIComponent(messageId)}/${action === "delete" ? "delete" : "reply"}`,
      action === "delete" ? {} : { comment: String(value) },
    ),
  },
  slack: {
    sendMessage: (messageId: string, text: string) => api(`/api/slack/messages/${encodeURIComponent(messageId)}/message`, { text }),
  },
} as const;
