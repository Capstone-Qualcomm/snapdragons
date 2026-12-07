import { call, entries, listed, listIn, oneLine, paged, part, pathId, send, snip, textWithin, when } from "./shared.ts";
import type { Json, Tool } from "./shared.ts";

const OUTLOOK_ID = /^[A-Za-z0-9+/=_-]{1,400}$/;
// The hosts Outlook on the web serves an email's link from.
const OUTLOOK_HOSTS = ["outlook.office365.com", "outlook.office.com", "outlook.live.com"];
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
const MAX_QUERY = 500;

// The folders outlook.recent lists, by the names Outlook gives them.
const FOLDERS: Record<string, string> = { inbox: "Inbox", sentitems: "Sent Items", archive: "Archive", deleteditems: "Deleted Items", junkemail: "Junk Email" };

type Me = { name: string | null; email: string | null };
type OutlookMessage = {
  id: string; from: string; fromAddress?: string; to?: string[]; toCount?: number; cc?: string[]; ccCount?: number;
  subject: string; receivedAt: string; isRead?: boolean; hasAttachments?: boolean; preview?: string; content?: string; attachments?: string[]; url?: string;
};

const ID_HELP = "An email id from outlook.messages, outlook.search, outlook.recent or outlook.thread, or the email's Outlook link.";

// An email id for a path, from an id or from the link Outlook gives an email. The link carries the
// id the way Outlook on the web writes it, with / and + where Graph's id has - and _.
function emailId(value: Json): string {
  const what = "id must be an email id from outlook.messages, outlook.search, outlook.recent or outlook.thread, or an Outlook email link.";
  if (typeof value === "string" && value.startsWith("https://")) {
    let link: URL;
    try {
      link = new URL(value);
    } catch {
      throw new Error(what);
    }
    const itemId = OUTLOOK_HOSTS.includes(link.hostname) ? link.searchParams.get("ItemID") : null;
    if (!itemId) throw new Error(what);
    return pathId(itemId.replace(/\//g, "-").replace(/\+/g, "_"), OUTLOOK_ID, what);
  }
  return pathId(value, OUTLOOK_ID, what);
}

// "Name <address>" when the address adds something to the name.
const person = (name: string, address?: string) => (address && address !== name ? `${name} <${address}>` : name);

// Who the mailbox belongs to, after a list's count, so the model can tell mail from them from mail to them.
const mailbox = (me: Me | undefined) => (me?.email ? ` (the mailbox of ${person(me.name ?? me.email, me.email)})` : "");

const people = (names: string[] | undefined, total: number | undefined) => {
  const shown = names ?? [];
  const more = (total ?? shown.length) - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

// One email in a search or folder list: its id, who, when, what state, subject, link and the start of its text.
function messageLine(message: OutlookMessage): string {
  const to = message.to?.length ? ` to ${people(message.to, message.toCount)}` : "";
  const state = [message.isRead === false ? "unread" : "", message.hasAttachments ? "has attachments" : ""].filter(Boolean).join(", ");
  const link = message.url ? ` | ${message.url}` : "";
  const preview = message.preview ? `\n  ${snip(message.preview, 200)}` : "";
  return `${message.id} | from ${person(message.from, message.fromAddress)}${to} | ${when(message.receivedAt)}${state ? ` | ${state}` : ""} | ${snip(message.subject, 200)}${link}${preview}`;
}

export const OUTLOOK_TOOLS: Tool[] = [
  paged("items", {
    name: "outlook.messages",
    source: "outlook",
    write: false,
    description: "Your unread Outlook Inbox emails from the last three days, newest first: id, sender, when, subject and the start of the text. Use an id with outlook.thread to read it or outlook.reply to answer it. For other mail use outlook.search or outlook.recent.",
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
  paged("items", {
    name: "outlook.search",
    source: "outlook",
    write: false,
    description: "Search all of your Outlook mail, every folder, read or not, any date, with Outlook's own search language. Words alone match the sender, subject and text; narrow with from:, to:, cc:, subject:, body:, attachment:, hasAttachments:true, received>=2026-11-01, and AND / OR. Examples: from:lee deadline | subject:\"project update\" | hasAttachments:true from:dana | invoice OR receipt. Gives the newest 50 matches by when they were sent, each with id, sender, recipients, when, read or not, attachments, subject, link and the start of its text. Use an id with outlook.thread to read the whole conversation. It cannot see calendar events or contacts. For the newest mail in one folder by date, use outlook.recent.",
    params: { query: { type: "string", description: "What to search for, in Outlook's search language, like from:lee subject:\"q3 plan\"." } },
    required: ["query"],
    async run(args, ctx) {
      const query = String(args.query).trim();
      if (!query || query.length > MAX_QUERY || /[\u0000-\u001f]/.test(query)) throw new Error(`query must be 1 to ${MAX_QUERY} characters on one line.`);
      const data = await call(ctx, "outlook", `/api/outlook/search?q=${encodeURIComponent(query)}`);
      return entries(listIn<OutlookMessage>(data, "messages", "outlook"), messageLine, `emails matching ${snip(query, 100)}${mailbox(data.me as Me | undefined)}`, args.skip);
    },
  }),
  paged("items", {
    name: "outlook.recent",
    source: "outlook",
    write: false,
    description: "The newest 50 emails in one Outlook folder, newest first, optionally only those received since a date or time: for questions like \"what came in this week\" or \"what did I send yesterday\". Each has id, sender, recipients, when, read or not, attachments, subject, link and the start of its text. Use an id with outlook.thread to read the whole conversation. To find mail by who or what, use outlook.search.",
    params: {
      folder: { type: "string", description: "inbox, sentitems (Sent Items), archive, deleteditems (Deleted Items) or junkemail (Junk Email).", enum: Object.keys(FOLDERS) },
      since: { type: "string", description: "Only mail received since then: a date like 2026-12-01 (from midnight UTC) or a time like 2026-12-01T09:00:00Z. Leave out for the newest mail." },
    },
    required: ["folder"],
    async run(args, ctx) {
      if (args.since !== undefined && !DATE.test(String(args.since))) throw new Error("since must be a date like 2026-12-01 or a time like 2026-12-01T09:00:00Z.");
      const since = args.since === undefined ? "" : `?since=${encodeURIComponent(String(args.since))}`;
      const data = await call(ctx, "outlook", `/api/outlook/folders/${args.folder}/messages${since}`);
      const noun = `emails in ${FOLDERS[String(args.folder)]}${args.since === undefined ? "" : ` since ${args.since}`}${mailbox(data.me as Me | undefined)}`;
      return entries(listIn<OutlookMessage>(data, "messages", "outlook"), messageLine, noun, args.skip);
    },
  }),
  paged("characters", {
    name: "outlook.thread",
    source: "outlook",
    write: false,
    description: "The whole email conversation a message belongs to, oldest first, from any folder: each email's id, sender, time, subject, who it went to and was copied to, the names of its attachments, its link and its text. id is an email id from another Outlook tool, or the email's Outlook link. Use an email's id from here with outlook.reply to answer that one. It cannot open the attachments themselves.",
    params: { id: { type: "string", description: ID_HELP } },
    required: ["id"],
    async run(args, ctx) {
      const data = await call(ctx, "outlook", `/api/outlook/messages/${emailId(args.id)}/thread`);
      const messages = listIn<OutlookMessage>(data, "messages", "outlook");
      return part(listed(messages, (message) => {
        const sent = [
          message.to?.length ? `to ${people(message.to, message.toCount)}` : "",
          message.cc?.length ? `cc ${people(message.cc, message.ccCount)}` : "",
          message.attachments?.length ? `attachments: ${message.attachments.map((name) => snip(name, 100)).join(", ")}` : "",
        ].filter(Boolean).join("; ");
        const link = message.url ? ` | ${message.url}` : "";
        return `${message.id} | from ${person(message.from, message.fromAddress)}, ${when(message.receivedAt)}, "${snip(message.subject, 200)}"${link}:${sent ? `\n  ${sent}` : ""}\n  ${oneLine(message.content)}`;
      }, `emails in that conversation${mailbox(data.me as Me | undefined)}`), args.skip);
    },
  }),
  {
    name: "outlook.reply",
    source: "outlook",
    write: true,
    description: "Reply to the sender of an email, and mark it read. id is an email id from another Outlook tool, or the email's Outlook link.",
    params: {
      id: { type: "string", description: ID_HELP },
      comment: { type: "string", description: "The reply's text." },
    },
    required: ["id", "comment"],
    check: textWithin("comment"),
    async run(args, ctx) {
      const id = emailId(args.id);
      const result = await send(ctx, "outlook", `/api/outlook/messages/${id}/reply`, { comment: args.comment }, "Whether the reply was sent is unknown");
      return result.markedRead === false ? "Sent the reply, but the email could not be marked read." : "Sent the reply.";
    },
  },
];
