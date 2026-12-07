import { call, chatLine, entries, listed, listIn, oneLine, paged, part, pathId, send, textWithin, when } from "./shared.ts";
import type { ChatMessage, Tool } from "./shared.ts";

const SLACK_ID = /^[A-Z0-9]{2,20}:\d{1,12}\.\d{1,8}$/;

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
