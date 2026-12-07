import { call, chatLine, entries, listed, listIn, oneLine, paged, part, pathId, queryIn, queryWithin, send, snip, SourceError, textWithin, when } from "./shared.ts";
import type { ChatMessage, Json, Tool } from "./shared.ts";

const TEAMS_ID = /^19:[\w.@-]{1,200}:\d{1,20}$/;
const CHAT_ID = /^19:[\w.@-]{1,250}$/;
const TEAMS_HOSTS = ["teams.microsoft.com", "teams.cloud.microsoft"];

type TeamsChat = { id: string; kind: string; topic: string | null; members: string[]; lastActivity: string | null; preview: { from: string; text: string } | null; url: string };
type ChatMessageFull = { id: string; from: string; sentAt: string; text: string; mentionsMe: boolean };
type SearchHit = { id: string; from: string; sentAt: string | null; text: string };

// A chat id, from a chat id, a message id (its chat part), or a Teams link to a chat or a message:
// https://teams.microsoft.com/l/chat/19%3A…/0 or https://teams.microsoft.com/l/message/19%3A…/1712345678901.
// Anything else is left as it is, for the shape check to refuse.
function chatOf(value: Json): Json {
  if (typeof value !== "string") return value;
  let id = value;
  if (/^https:\/\//.test(value)) {
    const url = URL.canParse(value) ? new URL(value) : null;
    const [, l, kind, segment] = url?.pathname.split("/") ?? [];
    if (!url || !TEAMS_HOSTS.includes(url.hostname) || l !== "l" || (kind !== "chat" && kind !== "message") || !segment) return value;
    try {
      id = decodeURIComponent(segment);
    } catch {
      return value;
    }
  }
  return TEAMS_ID.test(id) ? id.slice(0, id.lastIndexOf(":")) : id;
}

const chatId = (value: Json, name: string) => pathId(chatOf(value), CHAT_ID, `${name} must be a Teams chat id from teams.chats (like 19:abc@thread.v2), a message id from teams.messages or teams.search, or a Teams link to either.`);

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
    description: "Teams chat messages from the last seven days that may need you: direct messages and mentions of you, newest first. Each starts with its id (like 19:abc@thread.v2:1712345678901), for teams.send or teams.chat. Text is cut at 300 characters: teams.chat reads the whole chat.",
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
    description: "Your 100 most recently active Teams chats (one-on-one, group and meeting chats), newest first: chat id, who it is with, topic, last activity, link and the start of the last message. query keeps the chats whose topic or people's names contain every word, like \"maya\" or \"capstone\". Use a chat id with teams.chat to read it or teams.send to post in it. It cannot see team channels, or chats older than those 100.",
    params: { query: { type: "string", description: "Words that must all appear in the chat's topic or its people's names, like \"maya\". Leave out for all." } },
    required: [],
    check: queryWithin("query", "words", false),
    async run(args, ctx) {
      const query = queryIn(args, "query", "words");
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
  paged("characters", {
    name: "teams.chat",
    source: "teams",
    write: false,
    description: "Read one Teams chat: who it is with and its 50 latest messages, newest first, each with its id, author, time and whole text, marked when it mentions you. id is a chat id from teams.chats, a message id from teams.messages or teams.search (its chat is read), or a Teams link to a chat or message. To read further back, pass the before time the result gives.",
    params: {
      id: { type: "string", description: "A chat id from teams.chats, a message id from teams.messages or teams.search, or a Teams chat or message link." },
      before: { type: "string", description: "Read the 50 messages sent before this time, like 2026-12-01T09:00:00.000Z, as the last result's \"before\" line gives. Leave out for the latest." },
    },
    required: ["id"],
    async run(args, ctx) {
      const id = chatId(args.id, "id");
      if (args.before !== undefined && !Number.isFinite(Date.parse(String(args.before)))) throw new Error("before must be a time like 2026-12-01T09:00:00.000Z, from the last teams.chat result.");
      const data = await call(ctx, "teams", `/api/teams/chats/${id}/messages${args.before === undefined ? "" : `?before=${encodeURIComponent(String(args.before))}`}`);
      if (!data.chat || typeof data.chat !== "object") throw new SourceError("Teams answered without its chat.", 502);
      const chat = data.chat as TeamsChat;
      const messages = listIn<ChatMessageFull>(data, "messages", "teams");
      const earlier = args.before === undefined ? "" : ` before ${when(args.before)}`;
      const older = typeof data.olderBefore === "string" ? `There are older messages: call again with "before": "${data.olderBefore}".` : "These go back to the start of the chat.";
      const text = [
        `${chat.id} | ${chatName(chat)} | ${chat.url}`,
        listed(messages, (message) => `${message.id} | ${message.from}, ${when(message.sentAt)}${message.mentionsMe ? " (mentions you)" : ""}: ${oneLine(message.text)}`, `messages${earlier}, newest first`),
        older,
      ].join("\n");
      return part(text, args.skip);
    },
  }),
  paged("items", {
    name: "teams.search",
    source: "teams",
    write: false,
    description: "Search the messages in your Teams chats with Microsoft Search, most relevant first: the first 25 matches, each with its message id, who sent it, when, and the matching text. The query is Microsoft Search's: words, \"exact phrases\", from:maya, sent>2026-11-01, IsMentioned:true, hasAttachment:true, combined like `\"release notes\" from:maya sent>2026-11-01`. Use a message id with teams.chat to read its chat, or teams.send to answer there. It cannot see team channel messages.",
    params: { query: { type: "string", description: "A Microsoft Search query, like budget from:maya or IsMentioned:true sent>2026-11-01." } },
    required: ["query"],
    check: queryWithin("query", "search"),
    async run(args, ctx) {
      const query = queryIn(args, "query", "search");
      const data = await call(ctx, "teams", `/api/teams/search?query=${encodeURIComponent(query)}`);
      const hits = listIn<SearchHit>(data, "messages", "teams");
      const more = data.more === true ? ", the first 25 (there are more: narrow the query to find others)" : "";
      return entries(hits, (hit) => `${hit.id} | from ${snip(hit.from, 80)} | ${when(hit.sentAt)} | ${snip(hit.text, 300)}`, `Teams messages matching ${snip(query, 80)}${more}`, args.skip);
    },
  }),
  {
    name: "teams.send",
    source: "teams",
    write: true,
    description: "Post a message in a Teams chat: give chat, a chat id from teams.chats (or a Teams chat link), or id, a message id from teams.messages, teams.chat or teams.search, to post in that message's chat. Give one of the two. It cannot start a new chat or post in a team channel.",
    params: {
      id: { type: "string", description: "A message id from teams.messages, teams.chat or teams.search; the message goes to its chat." },
      chat: { type: "string", description: "A chat id from teams.chats, like 19:abc@thread.v2, or a Teams chat link." },
      text: { type: "string", description: "The message to post." },
    },
    required: ["text"],
    check: textWithin("text"),
    async run(args, ctx) {
      if ((args.id === undefined) === (args.chat === undefined)) throw new Error("Give exactly one of chat (a chat id from teams.chats) or id (a message id).");
      const unsure = "Whether the Teams message was sent is unknown";
      const sent = args.chat === undefined
        ? await send(ctx, "teams", `/api/teams/messages/${pathId(args.id, TEAMS_ID, "id must be a Teams message id from teams.messages, teams.chat or teams.search, like 19:abc@thread.v2:1712345678901.")}/message`, { text: args.text }, unsure)
        : await send(ctx, "teams", `/api/teams/chats/${chatId(args.chat, "chat")}/messages`, { text: args.text }, unsure);
      if (typeof sent.id !== "string" || !sent.id) return "Sent the Teams message.";
      const chat = sent.id.slice(0, sent.id.lastIndexOf(":"));
      return `Sent the Teams message to chat ${chat} (https://teams.microsoft.com/l/chat/${encodeURIComponent(chat)}/0). Its id is ${sent.id}.`;
    },
  },
];
