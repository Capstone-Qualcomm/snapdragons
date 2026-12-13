import type { SlackConnection } from "./slack-auth.ts";
import { apiAnswer, apiPath } from "../source-server.mts";
import type { ApiRule } from "../source-server.mts";

type SlackApiOptions = {
  slackConnection: SlackConnection;
  fetchImpl: typeof fetch;
};

export type SlackMessage = {
  id: string;
  kind: "mention" | "dm";
  from: string;
  where: string;
  text: string;
  sentAt: string;
  url: string;
};

export type SlackContextMessage = { id: string; from: string; sentAt: string; text: string };

// A message as the agent's reads give it: id is channel:ts, the id the other routes take.
export type SlackPost = { id: string; from: string; sentAt: string; text: string; replies: number };
export type SlackFound = SlackPost & { channelId: string; where: string; url: string; threadId: string | null };
export type SlackPerson = { id: string; handle: string; realName: string; displayName: string; title: string };

// Slack's answer when it is not ok, with the HTTP status a route passes on: 401 to reconnect,
// a 4xx when Slack refused (nothing was done), 502 when Slack failed or could not be reached.
export class SlackError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const signedOut = ["invalid_auth", "token_revoked", "token_expired", "not_authed", "account_inactive"];
const failed = ["internal_error", "fatal_error", "service_unavailable", "request_timeout"];
// Slack's error codes in words the person or the agent can act on.
const refusals: Record<string, [number, string]> = {
  not_in_channel: [403, "You are not a member of that channel, so Slack will not let you post there. Join it in Slack first."],
  channel_not_found: [404, "Slack could not find that conversation, or you cannot see it."],
  thread_not_found: [404, "Slack could not find that message."],
  message_not_found: [404, "Slack could not find that message."],
  is_archived: [403, "That channel is archived, so nothing can be posted there."],
  restricted_action: [403, "Your workspace does not let you post there."],
  cannot_reply_to_message: [400, "That message cannot have thread replies."],
  missing_scope: [403, "Slack has not given this app the permission it needs for this."],
  ratelimited: [429, "Slack is limiting requests right now. Try again in a minute."],
};

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => (value && typeof value === "object" ? value as Raw : {});
const records = (value: unknown): Raw[] => (Array.isArray(value) ? value.map(record) : []);
const isoTime = (ts: unknown) => new Date(Number(ts ?? 0) * 1000).toISOString();

const lookback = 3 * 24 * 60 * 60;

// Slack's Web API runs any method from a GET, including ones that post, delete or join, so an agent's
// last-resort read may call only these: each one only reads, and each is covered by the user scopes
// this app asks for (search:read, the *:history scopes, im:read, users:read, chat:write) or needs none.
// The conversations.* and users.conversations reads cover direct messages only, as only im:read of the
// *:read scopes is granted; Slack refuses other kinds itself.
export const SLACK_READS = [
  "auth.test", // none: who the token is
  "bots.info", // users:read
  "chat.getPermalink", // none: a message's link
  "chat.scheduledMessages.list", // none: your scheduled messages
  "conversations.history", // *:history
  "conversations.replies", // *:history
  "conversations.info", // im:read
  "conversations.list", // im:read
  "conversations.members", // im:read
  "users.conversations", // im:read
  "search.messages", // search:read
  "search.files", // search:read
  "search.all", // search:read
  "users.info", // users:read
  "users.list", // users:read
  "users.getPresence", // users:read
];

const readable: ApiRule = (path, query) => {
  const method = path.slice(1);
  if (!SLACK_READS.includes(method)) {
    return `"${method}" is not one of the Slack reads allowed here. Only these methods can be called: ${SLACK_READS.join(", ")}. A change to Slack goes through slack.send, with the person's approval.`;
  }
  return query.has("token") ? "The token is sent for you: leave token out." : null;
};

export function createSlackApi({ slackConnection, fetchImpl }: SlackApiOptions) {
  // read, when given, reads a successful answer in place of reading it whole as JSON, and throws a
  // SlackError when it cannot be passed on.
  async function slackRequest(method: string, params: Record<string, string> = {}, post = false, read?: (response: Response) => Promise<unknown>): Promise<Record<string, unknown>> {
    const token = slackConnection.token?.accessToken;
    if (!token) throw new SlackError("Slack is not connected. Connect Slack.", 401);
    const url = new URL(`https://slack.com/api/${method}`);
    const init: RequestInit = { headers: { Authorization: `Bearer ${token}` } };
    if (post) {
      init.method = "POST";
      init.headers = { ...init.headers, "Content-Type": "application/json; charset=utf-8" };
      init.body = JSON.stringify(params);
    } else {
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
    }
    let response: Response;
    let answer: unknown;
    try {
      response = await fetchImpl(url, init);
      if (!read) answer = await response.json();
    } catch {
      throw new SlackError("Slack could not be reached or did not answer.", 502);
    }
    const result = record(read ? await read(response) : answer);
    if (!result.ok) {
      const code = String(result.error ?? "an error");
      // A server error is a failure whatever code it carries: Slack may have done the work (posted the
      // message), so it must never read as a refusal that invites a second try.
      if (response!.status >= 500) throw new SlackError(`Slack failed (${code}).`, 502);
      if (signedOut.includes(code)) throw new SlackError("Slack authorization expired. Reconnect Slack.", 401);
      if (failed.includes(code)) throw new SlackError(`Slack failed (${code}).`, 502);
      const [status, words] = refusals[code] ?? [400, `Slack refused the request (${code}).`];
      // Slack names the permission it wanted, when it says.
      const needed = code === "missing_scope" && typeof result.needed === "string" && result.needed ? ` It needs ${result.needed.slice(0, 100)}.` : "";
      throw new SlackError(words + needed, status);
    }
    return result;
  }

  // Every page of a cursor-paged list, up to maxPages of 200: complete is false when it stopped early.
  async function pages(method: string, params: Record<string, string>, key: string, maxPages: number) {
    const items: Raw[] = [];
    let cursor = "";
    for (let page = 0; page < maxPages; page += 1) {
      const result = await slackRequest(method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) });
      items.push(...records(result[key]));
      cursor = String(record(result.response_metadata).next_cursor ?? "");
      if (!cursor) return { items, complete: true };
    }
    return { items, complete: false };
  }

  function displayName(user: Raw): string {
    const profile = record(user.profile);
    return String(profile.display_name || profile.real_name || user.real_name || user.name || "someone");
  }

  // The names of these users, each asked of Slack once. One Slack will not give is left out.
  async function namesOf(ids: string[]): Promise<Record<string, string>> {
    const me = slackConnection.userId ?? "";
    const names: Record<string, string> = { [me]: "you" };
    await Promise.all([...new Set(ids)].filter((id) => id && id !== me).map(async (id) => {
      try {
        names[id] = displayName(record((await slackRequest("users.info", { user: id })).user));
      } catch (error) {
        if (error instanceof SlackError && error.status === 401) throw error;
      }
    }));
    return names;
  }

  // The author and everyone mentioned in a message.
  const usersIn = (message: Raw) => [String(message.user ?? ""), ...[...String(message.text ?? "").matchAll(/<@(\w+)/g)].map((match) => match[1])];

  function toPost(channel: string, message: Raw, names: Record<string, string>): SlackPost {
    const user = String(message.user ?? "");
    return {
      id: `${channel}:${message.ts}`,
      from: names[user] ?? String(message.username || record(message.bot_profile).name || "someone"),
      sentAt: isoTime(message.ts),
      text: cleanText(String(message.text ?? ""), names),
      replies: Number(message.reply_count ?? 0),
    };
  }

  async function postsIn(channel: string, messages: Raw[]): Promise<SlackPost[]> {
    const names = await namesOf(messages.flatMap(usersIn));
    return messages.map((message) => toPost(channel, message, names));
  }

  // The permalink, or "" when Slack will not give one: a link is never worth failing for.
  const permalink = (channel: string, ts: string) =>
    slackRequest("chat.getPermalink", { channel, message_ts: ts }).then((result) => String(result.permalink ?? ""), () => "");

  function cleanText(text: string | undefined, names: Record<string, string> = {}): string {
    return (text ?? "")
      .replace(/<@(\w+)(?:\|([^>]+))?>/g, (_: string, id: string, label: string) => `@${label ?? names[id] ?? "someone"}`)
      .replace(/<#\w+\|([^>]+)>/g, "#$1")
      .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2")
      .replace(/<(https?:[^>]+)>/g, "$1")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }

  function needsReply(message: Record<string, unknown> | undefined, me: string, since: number): boolean {
    if (!message) return false;
    return message.user !== me && !message.subtype && Number(message.ts) >= since;
  }

  function toItem(raw: { kind: string; channel: string; where: string; from: string; text: string; ts: string; url: string }, names: Record<string, string>): SlackMessage {
    return {
      id: `${raw.channel}:${raw.ts}`,
      kind: raw.kind as "mention" | "dm",
      from: raw.from,
      where: raw.where,
      text: cleanText(raw.text, names),
      sentAt: new Date(Number(raw.ts) * 1000).toISOString(),
      url: raw.url,
    };
  }

  async function loadMentions(me: string, since: number) {
    const result = await slackRequest("search.messages", { query: `<@${me}>`, sort: "timestamp", sort_dir: "desc", count: "50" });
    const matches = (result.messages as { matches?: Array<Record<string, unknown>> })?.matches ?? [];
    return matches
      .filter((match) => match.user !== me && Number(match.ts) >= since)
      .map((match) => ({
        kind: "mention",
        channel: String(match.channel && typeof match.channel === "object" ? (match.channel as Record<string, unknown>).id ?? "" : ""),
        where: match.channel && typeof match.channel === "object" && (match.channel as Record<string, unknown>).is_im
          ? "Direct message"
          : `#${match.channel && typeof match.channel === "object" ? (match.channel as Record<string, unknown>).name ?? "channel" : "channel"}`,
        from: String(match.username ?? "Someone"),
        text: String(match.text ?? ""),
        ts: String(match.ts ?? "0"),
        url: String(match.permalink ?? ""),
      }));
  }

  async function loadUnansweredDms(me: string, since: number) {
    const { channels } = await slackRequest("conversations.list", { types: "im", exclude_archived: "true", limit: "200" }) as { channels?: Array<Record<string, unknown>> };
    const ims = (channels ?? []).filter((im) => !im.is_user_deleted);
    // One DM Slack won't read (rate limited, gone) skips that DM instead of failing the whole list.
    const latest = settled(await Promise.allSettled(ims.map(async (im) => {
      const { messages } = await slackRequest("conversations.history", { channel: String(im.id ?? ""), limit: "1" }) as { messages?: Array<Record<string, unknown>> };
      return { im, message: messages?.[0] };
    })));
    const pending = latest.filter(({ message }) => needsReply(message, me, since));
    return settled(await Promise.allSettled(pending.map(async ({ im, message }) => {
      const [userResult, permalinkResult] = await Promise.all([
        slackRequest("users.info", { user: String(im.user ?? "") }) as Promise<{ user?: Record<string, unknown> }>,
        slackRequest("chat.getPermalink", { channel: String(im.id ?? ""), message_ts: String(message!.ts) }) as Promise<{ permalink?: string }>,
      ]);
      const user = userResult.user;
      return {
        kind: "dm",
        channel: String(im.id ?? ""),
        where: "Direct message",
        from: String(user?.profile && typeof user.profile === "object"
          ? ((user.profile as Record<string, unknown>).display_name || (user.profile as Record<string, unknown>).real_name)
          : user?.real_name || user?.name || "Someone"),
        text: String(message!.text ?? ""),
        ts: String(message!.ts),
        url: String(permalinkResult.permalink ?? ""),
      };
    })));
  }

  // The results that came back, unless Slack signed the user out, which the user has to see.
  function settled<T>(results: PromiseSettledResult<T>[]): T[] {
    const signedOut = results.find((result) => result.status === "rejected" && String(result.reason?.message).includes("Reconnect Slack"));
    if (signedOut) throw (signedOut as PromiseRejectedResult).reason;
    return results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  }

  async function getMessages(): Promise<SlackMessage[]> {
    const me = slackConnection.userId ?? "";
    const since = Date.now() / 1000 - lookback;
    const [mentions, dms] = await Promise.all([
      loadMentions(me, since),
      loadUnansweredDms(me, since),
    ]);

    const byId = new Map<string, SlackMessage>();
    const names = { [me]: "you" };
    for (const raw of [...dms, ...mentions]) {
      const item = toItem(raw, names);
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
    return [...byId.values()].sort((a, b) => b.sentAt.localeCompare(a.sentAt));
  }

  // Posts text in a conversation, or in a thread when threadTs is the thread's first message.
  async function sendMessage(channel: string, text: string, threadTs?: string) {
    const result = await slackRequest("chat.postMessage", { channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) }, true);
    const ts = String(result.ts ?? "");
    return { ok: true, ts, channel, url: await permalink(channel, ts) };
  }

  // Slack threads a reply under the thread's first message, so a reply to a reply goes there too.
  async function replyInThread(channel: string, ts: string, text: string) {
    const [first] = records((await slackRequest("conversations.replies", { channel, ts, limit: "1" })).messages);
    return sendMessage(channel, text, String(first?.thread_ts ?? first?.ts ?? ts));
  }

  // Messages matching a Slack search query, newest first, at most 100.
  async function search(query: string): Promise<{ total: number; messages: SlackFound[] }> {
    const found = record((await slackRequest("search.messages", { query, sort: "timestamp", sort_dir: "desc", count: "100" })).messages);
    const matches = records(found.matches);
    const isDm = (channel: Raw) => Boolean(channel.is_im) || String(channel.id ?? "").startsWith("D");
    // In a direct message's match, the channel's name is the other person's user id.
    const names = await namesOf(matches.flatMap((match) => [...usersIn(match), ...(isDm(record(match.channel)) ? [String(record(match.channel).name ?? "")] : [])]));
    const messages = matches.map((match) => {
      const channel = record(match.channel);
      const channelId = String(channel.id ?? "");
      const url = String(match.permalink ?? "");
      const where = isDm(channel) ? `direct message with ${names[String(channel.name)] ?? "someone"}`
        : channel.is_mpim ? "group direct message"
        : `#${channel.name ?? "channel"}`;
      // A reply's permalink names the thread it is in.
      const threadTs = URL.canParse(url) ? new URL(url).searchParams.get("thread_ts") : null;
      return { ...toPost(channelId, match, names), channelId, where, url, threadId: threadTs && threadTs !== match.ts ? `${channelId}:${threadTs}` : null };
    });
    return { total: Number(record(found.paging).total ?? messages.length), messages };
  }

  // The thread a message is in, oldest first, at most 100. A message with no thread comes with the
  // five messages before it instead, so there is something to read it in.
  async function getThread(channel: string, ts: string) {
    let replies = await slackRequest("conversations.replies", { channel, ts, limit: "100" });
    // Asked with a reply's own ts, Slack gives only that reply, which carries its thread's ts: so the
    // thread is asked for again by that ts.
    const asked = records(replies.messages)[0];
    if (asked?.thread_ts && String(asked.thread_ts) !== String(asked.ts)) replies = await slackRequest("conversations.replies", { channel, ts: String(asked.thread_ts), limit: "100" });
    const thread = records(replies.messages);
    const threaded = thread.some((message) => message.thread_ts);
    const messages = threaded ? thread
      : records((await slackRequest("conversations.history", { channel, latest: ts, inclusive: "true", limit: "6" })).messages).reverse();
    return {
      threaded,
      more: threaded && Boolean(replies.has_more),
      url: await permalink(channel, String(thread[0]?.ts ?? ts)),
      messages: await postsIn(channel, messages),
    };
  }

  // A conversation's messages, newest first, one page of 100, between optional Slack times.
  async function getHistory(channel: string, { before, after }: { before?: string; after?: string }) {
    const result = await slackRequest("conversations.history", { channel, limit: "100", ...(before ? { latest: before } : {}), ...(after ? { oldest: after } : {}) });
    return { more: Boolean(result.has_more), messages: await postsIn(channel, records(result.messages)) };
  }

  function toPerson(user: Raw): SlackPerson {
    const profile = record(user.profile);
    return {
      id: String(user.id ?? ""),
      handle: String(user.name ?? ""),
      realName: String(profile.real_name || user.real_name || ""),
      displayName: String(profile.display_name ?? ""),
      title: String(profile.title ?? ""),
    };
  }

  // People whose name contains the text (the first 50), each with the id of your direct-message
  // conversation with them if there is one, and who you are. complete is false when the workspace
  // has more than 2,000 accounts and not all were searched.
  async function findPeople(name: string) {
    const wanted = name.toLowerCase();
    const [users, self] = await Promise.all([
      pages("users.list", {}, "members", 10),
      slackRequest("users.info", { user: slackConnection.userId ?? "" }),
    ]);
    const matching = users.items
      .filter((user) => !user.deleted && !user.is_bot && user.id !== "USLACKBOT")
      .map(toPerson)
      .filter((person) => [person.handle, person.realName, person.displayName].some((value) => value.toLowerCase().includes(wanted)));
    const shown = matching.slice(0, 50);
    const dms = shown.length ? (await pages("conversations.list", { types: "im", exclude_archived: "true" }, "channels", 5)).items : [];
    const dmWith = new Map(dms.map((im) => [String(im.user ?? ""), String(im.id ?? "")]));
    return {
      me: toPerson(record(self.user)),
      found: matching.length,
      complete: users.complete,
      people: shown.map((person) => ({ ...person, dm: dmWith.get(person.id) ?? null })),
    };
  }

  async function getContext(channel: string): Promise<SlackContextMessage[]> {
    const info = await slackRequest("conversations.info", { channel }) as { channel?: Record<string, unknown> };
    const lastRead = String(info.channel?.last_read ?? "0");

    const messages: Array<Record<string, unknown>> = [];
    let cursor = "";
    do {
      const result = await slackRequest("conversations.history", {
        channel,
        oldest: lastRead,
        limit: "100",
        ...(cursor ? { cursor } : {}),
      }) as { messages?: Array<Record<string, unknown>>; response_metadata?: { next_cursor?: string } };
      messages.push(...(result.messages ?? []));
      cursor = result.response_metadata?.next_cursor ?? "";
    } while (cursor);

    const me = slackConnection.userId ?? "";
    const authors = [...new Set(messages.map((message) => String(message.user ?? "")).filter((user) => user && user !== me))];
    const names = new Map<string, string>();
    await Promise.all(authors.map(async (userId) => {
      try {
        const result = await slackRequest("users.info", { user: userId }) as { user?: Record<string, unknown> };
        const profile = result.user?.profile && typeof result.user.profile === "object" ? result.user.profile as Record<string, unknown> : {};
        names.set(userId, String(profile.display_name || profile.real_name || result.user?.real_name || result.user?.name || "Someone"));
      } catch { names.set(userId, "Someone"); }
    }));
    return messages.reverse().map((message) => ({
      id: String(message.ts ?? ""),
      from: String(message.user ?? "") === me ? "You" : names.get(String(message.user ?? "")) ?? "Someone",
      sentAt: new Date(Number(message.ts ?? 0) * 1000).toISOString(),
      text: cleanText(String(message.text ?? ""), { [me]: "you" }),
    }));
  }

  // Anything else in Slack the person can read: one of SLACK_READS, called with a GET and the given
  // parameters, and Slack's JSON answer as it is, or its refusal in words the agent can act on.
  async function read(path: unknown): Promise<{ answer: Record<string, unknown> }> {
    const checked = apiPath(path, "https://slack.com/api", readable);
    if ("error" in checked) throw new Error(checked.error);
    const url = new URL(checked.path, "https://slack.com");
    const method = url.pathname.slice(1);
    const answer = await slackRequest(method, Object.fromEntries(url.searchParams), false, async (response) => {
      const read = await apiAnswer(response, "Slack");
      if ("error" in read) throw new SlackError(read.error, read.status);
      return read.data;
    });
    return { answer };
  }

  return { read, getMessages, getContext, sendMessage, replyInThread, search, getThread, getHistory, findPeople, cleanText, needsReply, toItem };
}
