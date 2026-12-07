import { call, chatLine, entries, listIn, paged, pathId, send, snip, textWithin, when } from "./shared.ts";
import type { ChatMessage, Tool } from "./shared.ts";

const TEAMS_ID = /^19:[\w.@-]{1,200}:\d{1,20}$/;

type TeamsChat = { id: string; kind: string; topic: string | null; members: string[]; lastActivity: string | null; preview: { from: string; text: string } | null; url: string };

// What the chat is, for a person: who it is with, and its topic if it has one.
function chatName(chat: TeamsChat): string {
  const people = chat.members.length ? snip(chat.members.join(", "), 200) : "nobody else listed";
  if (chat.kind === "oneOnOne") return `chat with ${people}`;
  const topic = chat.topic ? ` "${snip(chat.topic, 120)}"` : "";
  return `${chat.kind === "meeting" ? "meeting chat" : "group chat"}${topic} with ${people}`;
}

export const TEAMS_TOOLS: Tool[] = [
  paged("items", {
    name: "teams.messages",
    source: "teams",
    write: false,
    description: "Teams chat messages from the last seven days that may need you: direct messages and mentions of you, newest first. Each starts with its id (like 19:abc@thread.v2:1712345678901), for teams.send.",
    params: {},
    required: [],
    async run(args, ctx) {
      return entries(listIn<ChatMessage>(await call(ctx, "teams", "/api/teams/messages"), "messages", "teams"), chatLine, "Teams messages", args.skip);
    },
  }),
  paged("items", {
    name: "teams.chats",
    source: "teams",
    write: false,
    description: "Your 100 most recently active Teams chats (one-on-one, group and meeting chats), newest first: chat id, who it is with, topic, last activity, link and the start of the last message. query keeps the chats whose topic or people's names contain every word, like \"maya\" or \"capstone\". It cannot see team channels, or chats older than those 100.",
    params: { query: { type: "string", description: "Words that must all appear in the chat's topic or its people's names, like \"maya\". Leave out for all." } },
    required: [],
    async run(args, ctx) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const data = await call(ctx, "teams", `/api/teams/chats${query ? `?query=${encodeURIComponent(query)}` : ""}`);
      const chats = listIn<TeamsChat>(data, "chats", "teams");
      // The person's own name is left out of each chat's people, so say once who they are.
      const you = typeof data.me === "string" ? ` (you are ${snip(data.me, 80)})` : "";
      return entries(chats, (chat) => {
        const preview = chat.preview ? `\n  last: ${snip(chat.preview.from, 60)}: ${snip(chat.preview.text, 200)}` : "";
        return `${chat.id} | ${chatName(chat)} | last active ${when(chat.lastActivity)} | ${chat.url}${preview}`;
      }, `Teams chats${query ? ` matching "${snip(query, 60)}"` : ""}${you}`, args.skip);
    },
  }),
  {
    name: "teams.send",
    source: "teams",
    write: true,
    description: "Post a message in the Teams chat a message is in. id is a message id from teams.messages.",
    params: {
      id: { type: "string", description: "A message id from teams.messages; the message goes to its chat." },
      text: { type: "string", description: "The message to post." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = pathId(args.id, TEAMS_ID, "id must be a Teams message id from teams.messages, like 19:abc@thread.v2:1712345678901.");
      await send(ctx, "teams", `/api/teams/messages/${id}/message`, { text: args.text }, "Whether the Teams message was sent is unknown");
      return "Sent the Teams message.";
    },
  },
];
