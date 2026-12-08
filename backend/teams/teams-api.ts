import { apiAnswer, apiPath, mustReconnect } from "../source-server.mts";
import type { ApiRule } from "../source-server.mts";
import type { TeamsConnection } from "./teams-auth.ts";

export type TeamsMessage = {
  id: string;
  kind: "mention" | "dm";
  from: string;
  where: string;
  text: string;
  sentAt: string;
  url: string;
};

// One of the person's chats: the other people in it by name, and a preview of its last message.
export type TeamsChat = {
  id: string;
  kind: string;
  topic: string | null;
  members: string[];
  lastActivity: string | null;
  preview: { from: string; text: string } | null;
  url: string;
};

// A message in a chat, with an id like the Today list's: the chat id and message id joined with ":".
export type TeamsChatMessage = { id: string; from: string; sentAt: string; text: string; mentionsMe: boolean };

// A chat message the search found: its id, its chat, and the matching part of its text.
export type TeamsSearchHit = { id: string; chatId: string; from: string; sentAt: string | null; text: string };

type GraphSearchHit = { summary?: unknown; resource?: { id?: unknown; chatId?: unknown; createdDateTime?: unknown; from?: { emailAddress?: { name?: unknown } } } };

type GraphChat = {
  id?: unknown;
  chatType?: unknown;
  topic?: unknown;
  webUrl?: unknown;
  lastUpdatedDateTime?: unknown;
  members?: Array<{ userId?: unknown; displayName?: unknown }>;
  lastMessagePreview?: { createdDateTime?: unknown; messageType?: unknown; isDeleted?: unknown; from?: GraphChatMessage["from"]; body?: { content?: unknown } };
};
type GraphChatMessage = {
  id?: unknown;
  messageType?: unknown;
  deletedDateTime?: unknown;
  createdDateTime?: unknown;
  from?: { user?: { id?: unknown; displayName?: unknown }; application?: { displayName?: unknown } };
  body?: { content?: unknown };
  mentions?: Array<{ mentioned?: { user?: { id?: unknown } }; mentionText?: unknown }>;
};

type TeamsApiOptions = { teamsConnection: TeamsConnection; fetchImpl?: typeof fetch; getAccessToken: () => Promise<string> };
const graphOrigin = "https://graph.microsoft.com";
// What an agent's last-resort read may ask Graph for: the person's own data under /v1.0/me and the
// chats under /v1.0/chats, where every GET is a read. getAllMessages is refused: it is a metered
// export API Graph bills for, and a delegated token cannot use it anyway.
const readable: ApiRule = (path, _query, decoded) => {
  if (!(path === "/v1.0/me" || path.startsWith("/v1.0/me/") || path.startsWith("/v1.0/chats/"))) return "Only paths under /v1.0/me/ or /v1.0/chats/ can be read, like /v1.0/me/chats.";
  return /getAllMessages/i.test(decoded) ? "getAllMessages is a billed export API, so it is not used here: read one chat's messages instead." : null;
};
// Chat ids look like 19:abc@thread.v2 or 19:a_b@unq.gbl.spaces.
const chatIdShape = /^19:[\w.@-]{1,250}$/;

// Why Teams did not do something, with the status a route answers: 400 for input Teams was never
// sent, Graph's own 4xx when it refused (nothing was done), 424 when the sign-in could not be refreshed
// (nothing was sent), 502 when it failed or gave no clear answer.
export class TeamsError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
const lookbackMs = 7 * 24 * 60 * 60 * 1000;
const maxChats = 40;
// Graph gives at most 50 chats a page; two pages are the 100 most recently active.
const maxListedChats = 100;
const maxChatPages = 5;
const maxQuery = 200;
const maxSearch = 500;
const searchSize = 25;

export function createTeamsApi({ teamsConnection, fetchImpl = globalThis.fetch, getAccessToken }: TeamsApiOptions) {
  // Every call to Microsoft Graph. doing names the call in the error, like "send this message".
  // read, when given, reads a successful answer in place of reading it whole as JSON, and the result
  // is what it gave, under "answer".
  async function graph(url: URL, doing: string, body?: Record<string, unknown>, read?: (response: Response) => Promise<unknown>): Promise<Record<string, unknown>> {
    if (url.origin !== graphOrigin) throw new TeamsError("Microsoft Graph returned an unexpected page URL.", 502);
    let accessToken: string;
    try {
      accessToken = await getAccessToken();
    } catch (error) {
      // Nothing reached Graph, so this is a refusal (4xx), never a send that may have happened.
      const message = error instanceof Error ? error.message : "Teams could not refresh the sign-in. Try again.";
      throw new TeamsError(message, mustReconnect(message, "Teams") ? 401 : 424);
    }
    let response: Response;
    try {
      response = await fetchImpl(url, body
        ? { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : { headers: { Authorization: `Bearer ${accessToken}` } });
    } catch {
      throw new TeamsError(`Teams could not be reached to ${doing}. Please try again.`, 502);
    }
    if (read && response.ok) return { answer: await read(response) };
    const result = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (response.status === 401) throw new TeamsError("Teams authorization expired. Reconnect Teams.", 401);
    if (response.status >= 400 && response.status < 500) {
      const reason = (result?.error as { message?: unknown } | undefined)?.message;
      throw new TeamsError(`Teams refused to ${doing} (HTTP ${response.status})${typeof reason === "string" && reason ? `: ${reason}` : "."}`, response.status);
    }
    if (!response.ok || !result) throw new TeamsError(`Teams could not ${doing} (HTTP ${response.status}). Please try again.`, 502);
    return result;
  }

  async function getMessages(): Promise<TeamsMessage[]> {
    if (!teamsConnection.connected) throw new Error("Teams is not connected. Connect Teams.");
    const me = teamsConnection.user?.id;
    if (!me) throw new Error("Teams could not identify the signed-in user. Reconnect Teams.");
    const chatsUrl = new URL(`${graphOrigin}/v1.0/me/chats`);
    chatsUrl.searchParams.set("$top", "50");
    chatsUrl.searchParams.set("$select", "id,chatType,topic");
    chatsUrl.searchParams.set("$expand", "lastMessagePreview");
    chatsUrl.searchParams.set("$orderby", "lastMessagePreview/createdDateTime desc");
    const chatsResponse = await graph(chatsUrl, "load your chats");
    if (!Array.isArray(chatsResponse.value)) throw new Error("Microsoft Graph returned an unexpected Teams chat list.");
    const since = Date.now() - lookbackMs;
    const chats = (chatsResponse.value as GraphChat[])
      .filter((chat) => typeof chat.id === "string" && (chat.chatType === "oneOnOne" || chat.chatType === "group"))
      .filter((chat) => typeof chat.lastMessagePreview?.createdDateTime !== "string" || Date.parse(chat.lastMessagePreview.createdDateTime) >= since)
      .sort((a, b) => Date.parse(String(b.lastMessagePreview?.createdDateTime ?? "")) - Date.parse(String(a.lastMessagePreview?.createdDateTime ?? "")))
      .slice(0, maxChats);

    const messages: TeamsMessage[] = [];
    // Keep Graph calls bounded so a large chat list does not fan out into a request storm.
    for (let offset = 0; offset < chats.length; offset += 5) {
      const page = await Promise.all(chats.slice(offset, offset + 5).map(async (chat) => {
        const chatId = chat.id as string;
        const isDirect = chat.chatType === "oneOnOne";
        const messagesUrl = new URL(`${graphOrigin}/v1.0/me/chats/${encodeURIComponent(chatId)}/messages`);
        messagesUrl.searchParams.set("$top", "20");
        // Graph pages messages by lastModifiedDateTime by default. Order by creation
        // time so older pages can be skipped once the seven-day window is passed.
        messagesUrl.searchParams.set("$orderby", "createdDateTime desc");
        const chatMessages: GraphChatMessage[] = [];
        let nextPage: URL | undefined = messagesUrl;
        const visitedPages = new Set<string>();
        while (nextPage) {
          if (visitedPages.has(nextPage.href)) throw new Error("Microsoft Graph returned a repeated Teams message page.");
          visitedPages.add(nextPage.href);
          const result = await graph(nextPage, "load chat messages");
          if (!Array.isArray(result.value)) throw new Error("Microsoft Graph returned an unexpected Teams message list.");
          const pageMessages = result.value as GraphChatMessage[];
          chatMessages.push(...pageMessages);
          const oldestTimestamp = pageMessages
            .map((message) => typeof message.createdDateTime === "string" ? Date.parse(message.createdDateTime) : Number.NaN)
            .filter(Number.isFinite)
            .reduce((oldest, timestamp) => Math.min(oldest, timestamp), Number.POSITIVE_INFINITY);
          const nextLink = result["@odata.nextLink"];
          // Direct chats only use their newest message, so older pages cannot affect the result.
          nextPage = !isDirect && typeof nextLink === "string" && oldestTimestamp >= since ? new URL(nextLink) : undefined;
        }
        const recent = chatMessages
          .filter((message) => typeof message.id === "string" && typeof message.createdDateTime === "string" && Date.parse(message.createdDateTime) >= since)
          .sort((a, b) => Date.parse(String(b.createdDateTime)) - Date.parse(String(a.createdDateTime)));
        const selected = isDirect
          ? recent[0] && typeof recent[0].from?.user?.id === "string" && recent[0].from.user.id !== me ? [recent[0]] : []
          : recent.filter((message) => typeof message.from?.user?.id === "string" && message.from.user.id !== me && message.mentions?.some((mention) => mention.mentioned?.user?.id === me));
        return selected.map((message): TeamsMessage => {
          const sentAt = message.createdDateTime as string;
          const messageId = message.id as string;
          return {
            id: `${chatId}:${messageId}`,
            kind: isDirect ? "dm" : "mention",
            from: typeof message.from?.user?.displayName === "string" ? message.from.user.displayName : "Someone",
            where: typeof chat.topic === "string" && chat.topic ? chat.topic : isDirect ? "Direct chat" : "Group chat",
            text: cleanMessage(typeof message.body?.content === "string" ? message.body.content : ""),
            sentAt,
            url: chatUrl(chatId),
          };
        });
      }));
      messages.push(...page.flat());
    }
    return messages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
  }

  // The new message's id, as the Today list writes ids: the chat id and message id joined with ":".
  async function sendMessage(chatId: string, text: string): Promise<string> {
    if (!teamsConnection.connected) throw new TeamsError("Teams is not connected. Connect Teams.", 401);
    if (!teamsConnection.enabled) throw new TeamsError("Teams is turned off. Turn it on in Connections.", 403);
    if (!chatIdShape.test(chatId)) throw new TeamsError("Teams chat could not be identified.", 400);
    if (!text.trim()) throw new TeamsError("Message must be text.", 400);
    const sent = await graph(new URL(`${graphOrigin}/v1.0/chats/${encodeURIComponent(chatId)}/messages`), "send this message", { body: { contentType: "text", content: text.trim() } });
    return typeof sent.id === "string" ? `${chatId}:${sent.id}` : "";
  }

  // The person's 100 most recently active chats, newest first. Graph cannot filter chats by topic or
  // member, so query is matched here: every word must be in the topic or a member's name.
  async function listChats(query = ""): Promise<TeamsChat[]> {
    if (query.length > maxQuery) throw new TeamsError(`query must be at most ${maxQuery} characters.`, 400);
    const first = new URL(`${graphOrigin}/v1.0/me/chats`);
    first.searchParams.set("$top", "50");
    first.searchParams.set("$expand", "members,lastMessagePreview");
    first.searchParams.set("$orderby", "lastMessagePreview/createdDateTime desc");
    const chats: TeamsChat[] = [];
    let next: URL | undefined = first;
    // A page cap too, so pages that bring no chats but point to more cannot keep it asking forever.
    for (let pages = 0; next && chats.length < maxListedChats && pages < maxChatPages; pages += 1) {
      const page = await graph(next, "load your chats");
      if (!Array.isArray(page.value)) throw new TeamsError("Microsoft Graph returned an unexpected Teams chat list.", 502);
      chats.push(...(page.value as GraphChat[]).filter((chat) => typeof chat.id === "string").map(toChat));
      next = typeof page["@odata.nextLink"] === "string" ? new URL(page["@odata.nextLink"]) : undefined;
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return chats.slice(0, maxListedChats).filter((chat) => {
      const names = `${chat.topic ?? ""} ${chat.members.join(" ")}`.toLowerCase();
      return words.every((word) => names.includes(word));
    });
  }

  function toChat(chat: GraphChat): TeamsChat {
    const id = chat.id as string;
    const preview = chat.lastMessagePreview;
    return {
      id,
      kind: typeof chat.chatType === "string" ? chat.chatType : "unknown",
      topic: typeof chat.topic === "string" && chat.topic ? chat.topic : null,
      members: (chat.members ?? [])
        .filter((member) => member.userId !== teamsConnection.user?.id && typeof member.displayName === "string" && member.displayName)
        .map((member) => member.displayName as string),
      lastActivity: typeof preview?.createdDateTime === "string" ? preview.createdDateTime : typeof chat.lastUpdatedDateTime === "string" ? chat.lastUpdatedDateTime : null,
      preview: preview?.messageType === "message" && preview.isDeleted !== true
        ? { from: typeof preview.from?.user?.displayName === "string" ? preview.from.user.displayName : "Someone", text: cleanMessage(typeof preview.body?.content === "string" ? preview.body.content : "") }
        : null,
      url: chatUrl(id, chat.webUrl),
    };
  }

  // One chat and a page of its messages, newest first: the 50 before `before` if given, else the
  // latest. olderBefore is the time to pass as before to read further back, or null at the start.
  async function readChat(chatId: string, before?: string) {
    if (!chatIdShape.test(chatId)) throw new TeamsError("Teams chat could not be identified.", 400);
    if (before !== undefined && !Number.isFinite(Date.parse(before))) throw new TeamsError("before must be a date and time, like 2026-12-01T09:00:00Z.", 400);
    const path = `${graphOrigin}/v1.0/chats/${encodeURIComponent(chatId)}`;
    const chatUrl = new URL(path);
    chatUrl.searchParams.set("$expand", "members");
    const messagesUrl = new URL(`${path}/messages`);
    messagesUrl.searchParams.set("$top", "50");
    // Graph filters on creation time only when it also orders by it.
    messagesUrl.searchParams.set("$orderby", "createdDateTime desc");
    if (before !== undefined) messagesUrl.searchParams.set("$filter", `createdDateTime lt ${new Date(before).toISOString()}`);
    const [chat, page] = await Promise.all([graph(chatUrl, "load this chat"), graph(messagesUrl, "load this chat's messages")]);
    if (typeof chat.id !== "string" || !Array.isArray(page.value)) throw new TeamsError("Microsoft Graph returned an unexpected Teams chat.", 502);
    const all = page.value as GraphChatMessage[];
    const oldest = all.map((message) => Date.parse(String(message.createdDateTime))).filter(Number.isFinite).reduce((min, time) => Math.min(min, time), Infinity);
    const me = teamsConnection.user?.id;
    return {
      chat: toChat(chat as GraphChat),
      messages: all
        .filter((message) => message.messageType === "message" && !message.deletedDateTime && typeof message.id === "string" && typeof message.createdDateTime === "string")
        .map((message): TeamsChatMessage => ({
          id: `${chatId}:${message.id}`,
          from: typeof message.from?.user?.displayName === "string" ? message.from.user.displayName : typeof message.from?.application?.displayName === "string" ? message.from.application.displayName : "Someone",
          sentAt: message.createdDateTime as string,
          text: cleanMessage(typeof message.body?.content === "string" ? message.body.content : ""),
          mentionsMe: Boolean(me && message.mentions?.some((mention) => mention.mentioned?.user?.id === me)),
        })),
      olderBefore: typeof page["@odata.nextLink"] === "string" && Number.isFinite(oldest) ? new Date(oldest).toISOString() : null,
    };
  }

  // Microsoft Search over the person's chat messages, most relevant first, in its query language
  // (words, "quoted phrases", from:, sent>, IsMentioned:true). Only the first 25 matches. A match in
  // a team channel has no chat, so it is left out.
  async function searchMessages(query: string) {
    const queryString = query.trim();
    if (!queryString || queryString.length > maxSearch) throw new TeamsError(`query must be 1 to ${maxSearch} characters.`, 400);
    const result = await graph(new URL(`${graphOrigin}/v1.0/search/query`), "search your chats", {
      requests: [{ entityTypes: ["chatMessage"], query: { queryString }, from: 0, size: searchSize }],
    });
    if (!Array.isArray(result.value)) throw new TeamsError("Microsoft Graph returned an unexpected Teams search result.", 502);
    const container = (result.value as Array<{ hitsContainers?: Array<{ hits?: unknown; moreResultsAvailable?: unknown }> }>)[0]?.hitsContainers?.[0];
    const hits = (Array.isArray(container?.hits) ? container.hits : []) as GraphSearchHit[];
    return {
      messages: hits
        .filter((hit) => typeof hit.resource?.id === "string" && typeof hit.resource.chatId === "string" && chatIdShape.test(hit.resource.chatId))
        .map((hit): TeamsSearchHit => {
          const resource = hit.resource!;
          return {
            id: `${resource.chatId}:${resource.id}`,
            chatId: resource.chatId as string,
            from: typeof resource.from?.emailAddress?.name === "string" ? resource.from.emailAddress.name : "Someone",
            sentAt: typeof resource.createdDateTime === "string" ? resource.createdDateTime : null,
            text: cleanMessage(typeof hit.summary === "string" ? hit.summary : ""),
          };
        }),
      more: container?.moreResultsAvailable === true,
    };
  }

  // Anything else in the person's chats: a GET of one path under /v1.0/me or /v1.0/chats in Microsoft
  // Graph, checked first, and Graph's JSON answer as it is, or its refusal in its own words.
  async function read(path: unknown): Promise<{ answer: unknown }> {
    if (!teamsConnection.connected) throw new Error("Teams is not connected. Connect Teams.");
    const checked = apiPath(path, graphOrigin, readable);
    if ("error" in checked) throw new TeamsError(checked.error, 400);
    const result = await graph(new URL(checked.path, graphOrigin), "read that", undefined, async (response) => {
      const answer = await apiAnswer(response, "Teams");
      if ("error" in answer) throw new TeamsError(answer.error, answer.status);
      return answer.data;
    });
    return { answer: result.answer };
  }

  return { read, getMessages, sendMessage, listChats, readChat, searchMessages };
}

// The chat's link in Teams: the one Graph gave, or the documented deep link for the chat.
function chatUrl(chatId: string, webUrl?: unknown): string {
  return typeof webUrl === "string" && webUrl.startsWith("https://teams.microsoft.com/") ? webUrl : `https://teams.microsoft.com/l/chat/${encodeURIComponent(chatId)}/0`;
}

function cleanMessage(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}
