import { call, chatLine, count, entries, listed, listIn, oneLine, paged, part, pathId, send, snip, when } from "./shared.ts";
import type { ChatMessage, Json, Tool } from "./shared.ts";

const SLACK_ID = /^[A-Z0-9]{2,20}:\d{1,12}\.\d{1,8}$/;
const CONVERSATION_ID = /^[A-Z0-9]{2,20}$/;
// Slack cuts a message past 40,000 characters, so the Slack backend takes no more.
const MAX_SLACK_TEXT = 40_000;
const MESSAGE_ID_HELP = "a Slack message id like C0123ABC:1712345678.000100, or the message's Slack link";

// A Slack link as the ids the tools take: https://<team>.slack.com/archives/C0123ABC/p1712345678000100
// is the message C0123ABC:1712345678.000100, and https://<team>.slack.com/archives/C0123ABC is the
// conversation. Anything else is given back as it is, for the id's own check to judge.
function fromLink(value: Json): Json {
  if (typeof value !== "string" || !URL.canParse(value)) return value;
  const url = new URL(value);
  const match = url.pathname.match(/^\/archives\/([A-Z0-9]{2,20})(?:\/p(\d{10})(\d{6}))?\/?$/);
  if (url.protocol !== "https:" || !(url.hostname === "slack.com" || url.hostname.endsWith(".slack.com")) || !match) return value;
  return match[2] ? `${match[1]}:${match[2]}.${match[3]}` : match[1];
}

const messageId = (value: Json) => pathId(fromLink(value), SLACK_ID, `id must be ${MESSAGE_ID_HELP}.`);

// A conversation from its id, its link, or the id of a message in it.
function conversationId(value: Json): string {
  const id = fromLink(value);
  const conversation = typeof id === "string" && SLACK_ID.test(id) ? id.slice(0, id.indexOf(":")) : id;
  return pathId(conversation, CONVERSATION_ID, "conversation must be a Slack conversation id like C0123ABC (or D… for a direct message), or its Slack link.");
}

// A time the model gives, like 2026-12-01 or 2026-12-01T09:00:00Z, as Slack's seconds since 1970.
function slackTime(value: Json | undefined, name: string): string | null {
  if (value === undefined) return null;
  const ms = typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) throw new Error(`${name} must be a date or time like 2026-12-01 or 2026-12-01T09:00:00Z.`);
  return String(ms / 1000);
}

// A message as the Slack backend's reads give it, and as search gives it: threadId is set on a reply,
// to its thread's first message.
type SlackPost = { id: string; from: string; sentAt: string; text: string; replies: number };
type SlackFound = SlackPost & { channelId: string; where: string; url: string; threadId: string | null };

const replies = (post: SlackPost) => (post.replies ? ` | ${count(post.replies)} ${post.replies === 1 ? "reply" : "replies"}` : "");
const postLine = (post: SlackPost) => `${post.id} | ${post.from} | ${when(post.sentAt)} | ${oneLine(post.text)}${replies(post)}`;

// A person as the Slack backend's people lookup gives one: dm is the id of your direct message with
// them, null when there is none, and left out for you.
type SlackPerson = { id: string; handle: string; realName: string; displayName: string; title: string; dm?: string | null };

function personLine(person: SlackPerson): string {
  const names = [person.realName, person.displayName && person.displayName !== person.realName ? `shown as ${person.displayName}` : "", `@${person.handle}`].filter(Boolean).join(", ");
  const title = person.title ? ` | ${snip(person.title, 100)}` : "";
  const dm = person.dm === undefined ? "" : person.dm ? ` | direct message ${person.dm}` : " | no direct message with you yet";
  return `${person.id} | ${names}${title}${dm}`;
}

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
    description: `The whole Slack thread a message is in, oldest first: each message's id, who wrote it, when, and its text, with the thread's link. A message that is not in a thread comes with the five messages before it in its conversation instead. id is ${MESSAGE_ID_HELP} (from slack.messages, slack.search or slack.history). Gives at most the first 100 messages of a thread.`,
    params: { id: { type: "string", description: `The message: ${MESSAGE_ID_HELP}.` } },
    required: ["id"],
    async run(args, ctx) {
      const data = await call(ctx, "slack", `/api/slack/messages/${messageId(args.id)}/thread`);
      const messages = listIn<SlackPost>(data, "messages", "slack");
      const link = data.url ? ` (${data.url})` : "";
      const intro = data.threaded
        ? `The thread${link}${data.more ? ", its first 100 messages" : ""}:`
        : `That message${link} is not in a thread. It and the messages before it in its conversation:`;
      return part(`${intro}\n${listed(messages, postLine, "messages")}`, args.skip);
    },
  }),
  paged("items", {
    name: "slack.history",
    source: "slack",
    write: false,
    description: "A Slack conversation's messages, newest first, 100 at a time: each message's id, who wrote it, when, its text and how many replies it has (read them with slack.thread). conversation is a channel, private channel, group or direct-message id from slack.search, slack.people or slack.messages (the part of a message id before the colon), or its Slack link. before and after narrow it to a window of time, and before reads further back. It cannot list channels: find a channel's id with slack.search, like in:#dev.",
    params: {
      conversation: { type: "string", description: "A conversation id like C0123ABC (D… for a direct message), a message id in it, or the conversation's Slack link." },
      before: { type: "string", description: "Only messages before this time, like 2026-12-01 or 2026-12-01T09:00:00Z." },
      after: { type: "string", description: "Only messages after this time, like 2026-12-01." },
    },
    required: ["conversation"],
    async run(args, ctx) {
      const conversation = conversationId(args.conversation);
      const bounds = new URLSearchParams();
      const before = slackTime(args.before, "before");
      const after = slackTime(args.after, "after");
      if (before) bounds.set("before", before);
      if (after) bounds.set("after", after);
      const data = await call(ctx, "slack", `/api/slack/conversations/${conversation}/messages${bounds.size ? `?${bounds}` : ""}`);
      const messages = listIn<SlackPost>(data, "messages", "slack");
      const older = data.more && messages.length ? `There are older messages: call again with before ${messages[messages.length - 1].sentAt} to read them.\n` : "";
      return older + entries(messages, postLine, `messages in ${conversation}`, args.skip);
    },
  }),
  paged("items", {
    name: "slack.people",
    source: "slack",
    write: false,
    description: "Find people in Slack by name, ignoring case and matching part of a name: each person's user id, real name, display name, @handle, title, and the id of your direct message with them if you have one (for slack.send or slack.history). Also says who you are. Bots and deactivated accounts are left out. The app cannot start a new direct message, so a person with none can only be reached in a channel. To find what someone wrote, use slack.search with from:@handle.",
    params: { name: { type: "string", description: "All or part of a name, like maya or Maya Chen." } },
    required: ["name"],
    async run(args, ctx) {
      const name = String(args.name).trim().replace(/^@/, "");
      if (!name || name.length > 100) throw new Error("name must be 1 to 100 characters.");
      const data = await call(ctx, "slack", `/api/slack/people?name=${encodeURIComponent(name)}`);
      const people = listIn<SlackPerson>(data, "people", "slack");
      const me = data.me as SlackPerson | undefined;
      const notes = [
        ...(me ? [`You are ${personLine(me)}.`] : []),
        ...(Number(data.found) > people.length ? [`${count(Number(data.found))} people match; these are the first ${count(people.length)}. Give more of the name to narrow it.`] : []),
        ...(data.complete === false ? ["The workspace is large, so only its first 2,000 accounts were searched."] : []),
      ];
      return [...notes, entries(people, personLine, `Slack people matching ${snip(name, 100)}`, args.skip)].join("\n");
    },
  }),
  {
    name: "slack.send",
    source: "slack",
    write: true,
    description: "Post a Slack message as you. id says where: a message id (or a message's link) posts in that message's conversation, or with thread true replies in its thread; a conversation id (or link) posts in that channel or direct message. Find ids with slack.messages, slack.search, slack.history or slack.people. It can post only where you can: in channels you are a member of and in direct messages you already have.",
    params: {
      id: { type: "string", description: "Where to post: a message id like C0123ABC:1712345678.000100, a conversation id like C0123ABC or D0123ABC, or a Slack link to either." },
      text: { type: "string", description: "The message to post." },
      thread: { type: "boolean", description: "true to reply in the thread of the message id instead of posting in its conversation. Leave out otherwise." },
    },
    required: ["id", "text"],
    check: (args) => (String(args.text ?? "").length > MAX_SLACK_TEXT ? `text must be at most ${count(MAX_SLACK_TEXT)} characters, Slack's limit.` : null),
    async run(args, ctx) {
      const id = fromLink(args.id);
      const isMessage = typeof id === "string" && SLACK_ID.test(id);
      if (args.thread && !isMessage) throw new Error(`To reply in a thread, id must be ${MESSAGE_ID_HELP}.`);
      const path = !isMessage ? `/api/slack/conversations/${conversationId(id)}/message`
        : args.thread ? `/api/slack/messages/${messageId(id)}/reply`
        : `/api/slack/messages/${messageId(id)}/message`;
      const sent = await send(ctx, "slack", path, { text: args.text }, "Whether the Slack message was sent is unknown");
      const link = sent.url ? `: ${sent.url}` : ".";
      if (args.thread) return `Replied in the thread of ${id}${link}`;
      return isMessage ? `Sent the Slack message${link}` : `Sent the Slack message in conversation ${id}${link}`;
    },
  },
];
