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

type GraphChat = { id?: unknown; chatType?: unknown; topic?: unknown; lastMessagePreview?: { createdDateTime?: unknown } };
type GraphChatMessage = {
  id?: unknown;
  createdDateTime?: unknown;
  from?: { user?: { id?: unknown; displayName?: unknown } };
  body?: { content?: unknown };
  mentions?: Array<{ mentioned?: { user?: { id?: unknown } }; mentionText?: unknown }>;
};

type TeamsApiOptions = { teamsConnection: TeamsConnection; fetchImpl?: typeof fetch; getAccessToken: () => Promise<string> };
const graphOrigin = "https://graph.microsoft.com";
// Chat ids look like 19:abc@thread.v2 or 19:a_b@unq.gbl.spaces.
const chatIdShape = /^19:[\w.@-]{1,250}$/;

// Why Teams did not do something, with the status a route answers: 400 for input Teams was never
// sent, Graph's own 4xx when it refused (nothing was done), 502 when it failed or gave no clear answer.
export class TeamsError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
const lookbackMs = 7 * 24 * 60 * 60 * 1000;
const maxChats = 40;

export function createTeamsApi({ teamsConnection, fetchImpl = globalThis.fetch, getAccessToken }: TeamsApiOptions) {
  // Every call to Microsoft Graph. doing names the call in the error, like "send this message".
  async function graph(url: URL, doing: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (url.origin !== graphOrigin) throw new TeamsError("Microsoft Graph returned an unexpected page URL.", 502);
    const accessToken = await getAccessToken();
    let response: Response;
    try {
      response = await fetchImpl(url, body
        ? { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : { headers: { Authorization: `Bearer ${accessToken}` } });
    } catch {
      throw new TeamsError(`Teams could not be reached to ${doing}. Please try again.`, 502);
    }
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
            url: `https://teams.microsoft.com/l/chat/${encodeURIComponent(chatId)}/0`,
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

  return { getMessages, sendMessage };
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
