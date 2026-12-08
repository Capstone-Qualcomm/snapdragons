// The words the Assistant page uses for the agent's tools: what each tool does, what each argument of
// a change is, and what a value means. Plain data and small functions with no imports, so Node can
// import them as well as the page: tests/toolWords.test.ts checks them against the backend's tools.

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

// The gateway's tools (backend/cluster/tools/<app>.ts), as a person would say what each does.
export const TOOL_WORDS: Record<string, string> = {
  "jira.my_issues": "Read your open Jira issues",
  "jira.projects": "List your Jira projects",
  "jira.transitions": "Check how a Jira issue can move",
  "jira.search": "Search Jira",
  "jira.issue": "Read a Jira issue",
  "jira.people": "Look up people in Jira",
  "jira.api": "Read something else in Jira",
  "jira.update_issue": "Change a Jira issue",
  "jira.create_issue": "Create a Jira issue",
  "jira.comment": "Comment on a Jira issue",
  "github.my_issues": "Read your GitHub issues and pull requests",
  "github.search": "Search GitHub issues and pull requests",
  "github.item": "Read a GitHub issue or pull request",
  "github.repos": "List the GitHub repositories the app is on",
  "github.api": "Read something else in GitHub",
  "github.comment": "Comment on a GitHub issue or pull request",
  "github.create_issue": "Create a GitHub issue",
  "github.update_issue": "Change a GitHub issue or pull request",
  "slack.messages": "Read your Slack messages",
  "slack.search": "Search Slack",
  "slack.thread": "Read a Slack thread",
  "slack.history": "Read a Slack conversation",
  "slack.people": "Look up people in Slack",
  "slack.api": "Read something else in Slack",
  "slack.send": "Send a Slack message",
  "outlook.messages": "Read your unread Outlook mail",
  "outlook.search": "Search your Outlook mail",
  "outlook.recent": "Read the newest mail in an Outlook folder",
  "outlook.thread": "Read an email conversation",
  "outlook.api": "Read something else in Outlook",
  "outlook.reply": "Reply to an email",
  "outlook.send": "Send a new email",
  "outlook.forward": "Forward an email",
  "outlook.delete": "Delete an email",
  "outlook.mark": "Mark an email read, unread or flagged",
  "outlook.move": "Move an email",
  "teams.messages": "Read your Teams messages",
  "teams.chats": "List your Teams chats",
  "teams.chat": "Read a Teams chat",
  "teams.search": "Search your Teams chats",
  "teams.api": "Read something else in Teams",
  "teams.send": "Send a Teams message",
  "notion.pages": "List your Notion pages",
  "notion.search": "Find Notion pages by title",
  "notion.page": "Read a Notion page",
  "notion.rows": "Read a Notion database",
  "notion.api": "Read something else in Notion",
  "notion.create_page": "Create a Notion page",
  "notion.append": "Add to the end of a Notion page",
  "notion.comment": "Comment on a Notion page",
};

// A tool the page does not know yet still reads as its own name.
export const toolWords = (tool: string) => TOOL_WORDS[tool] ?? tool;

// What each argument of a write is, as the approval card labels it: what the value is to the person
// approving, not the argument's name. Most items can be named by an id or by their link. A Teams write
// given a message goes to that message's chat. An argument the page does not know shows its own name.
const GITHUB_ITEM = { repository: "Repository, or the issue or pull request's link", number: "Issue or pull request number" };
const NOTION_PAGE = "Notion page (id or link)";
export const ARG_WORDS: Record<string, Record<string, string>> = {
  "jira.update_issue": {
    key: "Jira issue",
    transitionId: "Status change (transition id)",
    summary: "New title",
    assignee: "Assign to (Jira account id)",
    priority: "Priority",
    labels: "Labels, replacing the old ones",
    dueDate: "Due date",
    description: "New description as plain text, replacing the old one and its formatting",
    storyPointEstimate: "Story points",
  },
  "jira.create_issue": {
    projectKey: "Jira project",
    summary: "Title",
    description: "Description, as plain text",
    issueType: "Issue type",
    assignee: "Assign to (Jira account id)",
    priority: "Priority",
    dueDate: "Due date",
    labels: "Labels",
    storyPointEstimate: "Story points",
    parentKey: "Under the issue",
  },
  "jira.comment": { key: "Jira issue", body: "Comment" },
  "github.comment": { ...GITHUB_ITEM, body: "Comment" },
  "github.create_issue": { repository: "Repository", title: "Title", body: "Description", labels: "Labels", assignees: "Assign to (GitHub logins)" },
  "github.update_issue": {
    ...GITHUB_ITEM,
    state: "Close or reopen",
    title: "New title",
    body: "New description, replacing the old one",
    labels: "Labels, replacing the old ones",
    assignees: "Assign to (GitHub logins), replacing who is assigned now",
  },
  "slack.send": { id: "Where to post (a Slack conversation or message, by id or link)", text: "Message", thread: "Posted" },
  "outlook.reply": { id: "Email it replies to (id or link)", comment: "Reply", replyAll: "Sent to" },
  "outlook.send": { to: "To", cc: "Copy to", subject: "Subject", body: "Message" },
  "outlook.forward": { id: "Email to forward (id or link)", to: "Forward to", comment: "Note above the forwarded email" },
  "outlook.delete": { id: "Email to move to Deleted Items (id or link)" },
  "outlook.mark": { id: "Email (id or link)", read: "Read or unread", flagged: "Flag" },
  "outlook.move": { id: "Email to move (id or link)", folder: "Move to" },
  "teams.send": { id: "Teams chat (by the id of a message in it)", chat: "Teams chat (id or link)", text: "Message" },
  "notion.create_page": { parent: "Notion page or database it goes in (id or link)", parentKind: "Under a", title: "Title", text: "Text" },
  "notion.append": { id: NOTION_PAGE, text: "Text to add at the end" },
  "notion.comment": { id: NOTION_PAGE, text: "Comment" },
};

export const argWords = (tool: string, arg: string) => ARG_WORDS[tool]?.[arg] ?? arg;

// A null argument takes a value away, so the card says what goes rather than showing "null".
// These are every argument a tool takes null for.
export const CLEARED: Record<string, Record<string, string>> = {
  "jira.update_issue": { assignee: "Nobody: it will be unassigned", dueDate: "The due date will be removed", storyPointEstimate: "The estimate will be removed" },
};

// Empty text is sent on purpose to empty a field, so the card says what that does rather than showing
// nothing. These are every argument a change lets be blank.
export const EMPTIED: Record<string, Record<string, string>> = {
  "jira.update_issue": { description: "The description will be removed" },
  "github.update_issue": { body: "The description will be removed" },
  "github.create_issue": { body: "None: the issue will have no description" },
  "outlook.forward": { comment: "None: nothing goes above the forwarded email" },
  "notion.create_page": { text: "None: the page will be empty" },
};

// What a value means for an argument where the value alone does not say it: a yes or no, a choice, or
// an empty list. Keyed by the value as text: "true", "closed", "[]".
const ALL_REMOVED = "None: all will be removed";
const MEANS: Record<string, Record<string, Record<string, string>>> = {
  "jira.update_issue": { labels: { "[]": ALL_REMOVED } },
  "github.update_issue": { state: { open: "Reopen it", closed: "Close it" }, labels: { "[]": ALL_REMOVED }, assignees: { "[]": ALL_REMOVED } },
  "slack.send": { thread: { true: "As a reply in the thread", false: "In the conversation, not a thread" } },
  "outlook.reply": { replyAll: { true: "Everyone on the email", false: "The sender only" } },
  "outlook.send": { cc: { "[]": "Nobody" } },
  "outlook.mark": { read: { true: "Mark as read", false: "Mark as unread" }, flagged: { true: "Flag for follow-up", false: "Clear the flag" } },
  "outlook.move": { folder: { archive: "Archive", inbox: "Inbox" } },
  "notion.create_page": { parentKind: { page: "Page", database: "Database, as a new row" } },
};

// An argument as the approval card shows it: text as written, null or empty text as what it removes, a
// value with a meaning above as that meaning, a list one item per line, a yes or no in words, anything else as JSON.
export function valueWords(tool: string, arg: string, value: Json): string {
  if (value === null) return CLEARED[tool]?.[arg] ?? "Nothing: it will be cleared";
  if (typeof value === "string" && !value.trim()) return EMPTIED[tool]?.[arg] ?? "Nothing: it will be left empty";
  const meant = MEANS[tool]?.[arg]?.[typeof value === "string" ? value : JSON.stringify(value)];
  if (meant) return meant;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.length ? value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n") : "None";
  return JSON.stringify(value, null, 2);
}

// The arguments holding what a write says, so a change in the report can show it. A change that only
// moves, marks or sets fields says nothing; its outcome names what changed.
export const SAID: Record<string, string[]> = {
  "jira.create_issue": ["summary"],
  "jira.comment": ["body"],
  "github.comment": ["body"],
  "github.create_issue": ["title"],
  "slack.send": ["text"],
  "outlook.reply": ["comment"],
  "outlook.send": ["subject", "body"],
  "outlook.forward": ["comment"],
  "teams.send": ["text"],
  "notion.create_page": ["title"],
  "notion.append": ["text"],
  "notion.comment": ["text"],
};
