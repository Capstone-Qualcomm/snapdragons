import { call, entries, listed, listIn, oneLine, paged, part, pathId, send, snip, textWithin, when } from "./shared.ts";
import type { Tool } from "./shared.ts";

const OUTLOOK_ID = /^[A-Za-z0-9+/=_-]{1,400}$/;

type OutlookMessage = { id: string; from: string; fromAddress?: string; subject: string; receivedAt: string; preview?: string; content?: string };

// "Name <address>" when the address adds something to the name.
const person = (name: string, address?: string) => (address && address !== name ? `${name} <${address}>` : name);

export const OUTLOOK_TOOLS: Tool[] = [
  paged("items", {
    name: "outlook.messages",
    source: "outlook",
    write: false,
    description: "Your unread Outlook Inbox emails from the last three days, newest first: id, sender, when, subject and the start of the text. Use an id with outlook.thread to read it or outlook.reply to answer it.",
    params: {},
    required: [],
    async run(args, ctx) {
      const messages = listIn<OutlookMessage>(await call(ctx, "outlook", "/api/outlook/messages"), "messages", "outlook");
      return entries(messages, (message) => {
        const preview = message.preview ? `\n  ${snip(message.preview, 200)}` : "";
        return `${message.id} | from ${person(message.from, message.fromAddress)} | ${when(message.receivedAt)} | ${snip(message.subject, 200)}${preview}`;
      }, "unread emails", args.skip);
    },
  }),
  paged("characters", {
    name: "outlook.thread",
    source: "outlook",
    write: false,
    description: "The email conversation a message belongs to, oldest first, with each email's id, sender, time, subject and text. id is an email id from outlook.messages. Use an email's id from here with outlook.reply to answer that one.",
    params: { id: { type: "string", description: "An email id from outlook.messages." } },
    required: ["id"],
    async run(args, ctx) {
      const id = pathId(args.id, OUTLOOK_ID, "id must be an email id from outlook.messages.");
      const messages = listIn<OutlookMessage>(await call(ctx, "outlook", `/api/outlook/messages/${id}/thread`), "messages", "outlook");
      return part(listed(messages, (message) => `${message.id} | from ${message.from}, ${when(message.receivedAt)}, "${snip(message.subject, 200)}":\n  ${oneLine(message.content)}`, "emails in that conversation"), args.skip);
    },
  }),
  {
    name: "outlook.reply",
    source: "outlook",
    write: true,
    description: "Reply to the sender of an email, and mark it read. id is an email id from outlook.messages or outlook.thread.",
    params: {
      id: { type: "string", description: "An email id from outlook.messages or outlook.thread." },
      comment: { type: "string", description: "The reply's text." },
    },
    required: ["id", "comment"],
    check: textWithin("comment"),
    async run(args, ctx) {
      const id = pathId(args.id, OUTLOOK_ID, "id must be an email id from outlook.messages or outlook.thread.");
      const result = await send(ctx, "outlook", `/api/outlook/messages/${id}/reply`, { comment: args.comment }, "Whether the reply was sent is unknown");
      return result.markedRead === false ? "Sent the reply, but the email could not be marked read." : "Sent the reply.";
    },
  },
];
