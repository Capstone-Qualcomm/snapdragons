import { call, chatLine, count, entries, listed, listIn, oneLine, paged, part, pathId, send, snip, textWithin, when } from "./shared.ts";
import type { ChatMessage, Tool } from "./shared.ts";

const SLACK_ID = /^[A-Z0-9]{2,20}:\d{1,12}\.\d{1,8}$/;

// A message as the Slack backend's search gives it: threadId is set on a reply, to its thread's first message.
type SlackFound = { id: string; from: string; sentAt: string; text: string; channelId: string; where: string; url: string; threadId: string | null };

export const SLACK_TOOLS: Tool[] = [
  paged("items", {
    name: "slack.messages",
    source: "slack",
    write: false,
    description: "Slack messages from the last three days that may need you: mentions of you and direct messages you have not answered, newest first, each with its link. Each starts with its id (like C0123ABC:1712345678.000100), for slack.thread or slack.send.",
    params: {},
    required: [],
    async run(args, ctx) {
      const messages = listIn<ChatMessage & { url?: string }>(await call(ctx, "slack", "/api/slack/messages"), "messages", "slack");
      return entries(messages, (message) => (message.url ? `${chatLine(message)} | ${message.url}` : chatLine(message)), "Slack messages", args.skip);
    },
  }),
  paged("items", {
    name: "slack.search",
    source: "slack",
    write: false,
    description: "Search the Slack messages you can see, with Slack's own search syntax, newest first, at most 100. Examples: `in:#dev deploy`, `from:@maya after:2026-12-01`, `\"exact phrase\"`, `has:link in:#general`, `during:today`. `in:#name` alone gives a channel's recent messages, and every result names its channel's id, so this is also how to find a channel's id. Each result starts with its message id (for slack.thread or slack.send), then where it was, who wrote it, when, the text, and its link; a reply also names its thread. It sees what Slack's own search box would show you: not private channels or direct messages you are not in.",
    params: { query: { type: "string", description: "A Slack search, like in:#dev deploy or from:@maya after:2026-12-01." } },
    required: ["query"],
    async run(args, ctx) {
      const query = String(args.query).trim();
      if (!query || query.length > 1000) throw new Error("query must be a Slack search of 1 to 1,000 characters.");
      const data = await call(ctx, "slack", `/api/slack/search?query=${encodeURIComponent(query)}`);
      const found = listIn<SlackFound>(data, "messages", "slack");
      const total = Number(data.total ?? found.length);
      const more = total > found.length ? `Slack found ${count(total)} matches; these are the newest ${count(found.length)}. Narrow the search (in:, from:, after:) to reach the others.\n` : "";
      return more + entries(found, (match) => {
        const thread = match.threadId ? ` | reply in thread ${match.threadId}` : "";
        return `${match.id} | ${match.where} (${match.channelId}) | ${match.from} | ${when(match.sentAt)} | ${snip(match.text, 500)}${thread} | ${match.url}`;
      }, `Slack messages matching ${snip(query, 100)}`, args.skip);
    },
  }),
  paged("characters", {
    name: "slack.thread",
    source: "slack",
    write: false,
    description: "The unread messages in the Slack conversation a message is in, oldest first, with who wrote each. id is a message id from slack.messages.",
    params: { id: { type: "string", description: "A message id from slack.messages, like C0123ABC:1712345678.000100." } },
    required: ["id"],
    async run(args, ctx) {
      const id = pathId(args.id, SLACK_ID, "id must be a Slack message id from slack.messages, like C0123ABC:1712345678.000100.");
      const messages = listIn<ChatMessage>(await call(ctx, "slack", `/api/slack/messages/${id}/context`), "messages", "slack");
      return part(listed(messages, (message) => `${message.from}, ${when(message.sentAt)}: ${oneLine(message.text)}`, "unread messages in that conversation"), args.skip);
    },
  }),
  {
    name: "slack.send",
    source: "slack",
    write: true,
    description: "Post a message in the Slack conversation a message is in (in the channel or direct message, not as a thread reply). id is a message id from slack.messages.",
    params: {
      id: { type: "string", description: "A message id from slack.messages; the message goes to its conversation." },
      text: { type: "string", description: "The message to post." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = pathId(args.id, SLACK_ID, "id must be a Slack message id from slack.messages, like C0123ABC:1712345678.000100.");
      await send(ctx, "slack", `/api/slack/messages/${id}/message`, { text: args.text }, "Whether the Slack message was sent is unknown");
      return "Sent the Slack message.";
    },
  },
];
