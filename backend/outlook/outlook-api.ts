import { apiAnswer, apiPath, mustReconnect } from "../source-server.mts";
import type { ApiRule } from "../source-server.mts";
import type { OutlookConnection } from "./outlook-auth.ts";

export type OutlookMessage = {
  id: string;
  from: string;
  fromAddress: string;
  // The first recipients, as "Name <address>"; toCount says how many there are in all.
  to: string[];
  toCount: number;
  subject: string;
  receivedAt: string;
  isRead: boolean;
  hasAttachments: boolean;
  preview: string;
  url: string;
};

export type OutlookThreadMessage = {
  id: string;
  from: string;
  fromAddress: string;
  to: string[];
  toCount: number;
  cc: string[];
  ccCount: number;
  subject: string;
  receivedAt: string;
  content: string;
  attachments: string[];
  url: string;
};

// The folders a person can list by name. Graph's well-known names, so no folder id is needed.
export const LISTED_FOLDERS = ["inbox", "sentitems", "archive", "deleteditems", "junkemail"] as const;
export type ListedFolder = typeof LISTED_FOLDERS[number];
// Where a message can be moved: out of the inbox, or back into it.
export const MOVE_FOLDERS = ["archive", "inbox"] as const;
export type MoveFolder = typeof MOVE_FOLDERS[number];

type GraphAddress = { emailAddress?: { name?: unknown; address?: unknown } };

type GraphMessage = {
  id?: unknown;
  conversationId?: unknown;
  isRead?: unknown;
  from?: GraphAddress;
  toRecipients?: unknown;
  ccRecipients?: unknown;
  subject?: unknown;
  receivedDateTime?: unknown;
  hasAttachments?: unknown;
  bodyPreview?: unknown;
  webLink?: unknown;
  uniqueBody?: { content?: unknown };
  body?: { content?: unknown };
  attachments?: unknown;
};

type OutlookApiOptions = {
  outlookConnection: OutlookConnection;
  fetchImpl?: typeof fetch;
  getAccessToken: () => Promise<string>;
};

// A failure with the status the route should answer: Outlook's own 4xx when it refused, 502 when it
// failed or could not be reached, and 424 when the sign-in could not be refreshed, so nothing was sent.
export class OutlookError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const graphOrigin = "https://graph.microsoft.com";
// What an agent's last-resort read may ask Graph for: the person's own data under /v1.0/me, where
// every GET is a read. Graph refuses what the granted mail permissions do not cover.
const readable: ApiRule = (path) => (path === "/v1.0/me" || path.startsWith("/v1.0/me/") ? null : "Only paths under /v1.0/me/ can be read, like /v1.0/me/mailFolders/inbox.");
const pageSize = 50;
const shownRecipients = 20;
const summaryFields = "id,isRead,from,toRecipients,subject,receivedDateTime,hasAttachments,bodyPreview,webLink";
// Graph's message ids are base64 with these characters. Checked before an id goes into a path, so
// nothing can turn it into another route (a ".." would).
const MESSAGE_ID = /^[A-Za-z0-9+/=_-]{1,400}$/;

const denied = {
  read: "Outlook denied read access. Check the delegated Mail.Read permission.",
  send: "Outlook denied permission to send mail. Check the delegated Mail.Send permission and reconnect.",
  change: "Outlook denied permission to change mail. Check the delegated Mail.ReadWrite permission and reconnect.",
};

// ownWords: Graph's refusal of a read is passed on in Graph's own words, not as a missing message or
// a missing mail permission, for a path the agent named. missing: what a 404 says, when it is not
// the message that is missing.
type RequestOptions = { method?: string; json?: unknown; prefer?: string; ownWords?: boolean; missing?: string };

export function createOutlookApi({ outlookConnection, fetchImpl = globalThis.fetch, getAccessToken }: OutlookApiOptions) {
  // Every call to Graph. what finishes "Outlook could not …" when it fails.
  async function graph(target: string | URL, what: string, access: keyof typeof denied, { method = "GET", json, prefer, ownWords = false, missing = "This Outlook message could not be found. Refresh the list and try again." }: RequestOptions = {}): Promise<Response> {
    if (!outlookConnection.connected) throw new OutlookError("Outlook is not connected. Connect Outlook.", 401);
    if (!outlookConnection.enabled) throw new OutlookError("Outlook is turned off. Turn it on.", 403);
    const url = new URL(target, graphOrigin);
    if (url.origin !== graphOrigin) throw new OutlookError("Microsoft Graph returned an unexpected page URL.", 502);
    // A failed refresh means no request reached Outlook, so it is not a 5xx that leaves a change unknown.
    const accessToken = await getAccessToken().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "Outlook could not refresh the sign-in. Try again.";
      throw new OutlookError(message, mustReconnect(message, "Outlook") ? 401 : 424);
    });
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
          ...(prefer ? { Prefer: prefer } : {}),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      });
    } catch {
      throw new OutlookError(`Outlook could not be reached to ${what}. Please try again.`, 502);
    }
    if (response.ok) return response;
    if (response.status === 401) throw new OutlookError("Outlook authorization expired. Reconnect Outlook.", 401);
    if (response.status === 403 && !ownWords) throw new OutlookError(denied[access], 403);
    if (response.status === 404 && !ownWords) throw new OutlookError(missing, 404);
    if (response.status < 500) {
      const said = await graphError(response);
      throw new OutlookError(said ? `Outlook refused to ${what}: ${said}` : `Outlook refused to ${what} (HTTP ${response.status}).`, response.status);
    }
    throw new OutlookError(`Outlook could not ${what} (HTTP ${response.status}). Please try again.`, 502);
  }

  // One page of messages, and whether Graph has more after it.
  async function page(url: string, what: string, { prefer, missing }: { prefer?: string; missing?: string } = {}): Promise<{ items: GraphMessage[]; next: string | null }> {
    const result = await (await graph(url, what, "read", { prefer, missing })).json() as { value?: unknown; "@odata.nextLink"?: unknown };
    if (!Array.isArray(result.value)) throw new OutlookError("Microsoft Graph returned an unexpected message list.", 502);
    return { items: result.value.filter(isMessage), next: typeof result["@odata.nextLink"] === "string" ? result["@odata.nextLink"] : null };
  }

  // Every page of messages, following Graph's own next links.
  async function messages(first: URL, what: string, { prefer }: { prefer?: string } = {}): Promise<GraphMessage[]> {
    const items: GraphMessage[] = [];
    let next: string | null = first.toString();
    while (next) {
      const found = await page(next, what, { prefer });
      items.push(...found.items);
      next = found.next;
    }
    return items;
  }

  // The first page only, and whether there were more: Graph gives a next link when there are.
  async function firstPage(first: URL, what: string, missing?: string): Promise<{ messages: OutlookMessage[]; more: boolean }> {
    const found = await page(first.toString(), what, { missing });
    return { messages: found.items.map(toMessage), more: found.next !== null };
  }

  async function getUnreadMessages(): Promise<OutlookMessage[]> {
    const first = new URL(`${graphOrigin}/v1.0/me/mailFolders/inbox/messages`);
    const receivedAfter = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    // Graph requires the ordered property first in the filter when both are used.
    first.searchParams.set("$filter", `receivedDateTime ge ${receivedAfter} and isRead eq false`);
    first.searchParams.set("$select", summaryFields);
    first.searchParams.set("$orderby", "receivedDateTime desc");
    first.searchParams.set("$top", String(pageSize));
    const items = await messages(first, "load unread messages");
    return items.filter((message) => message.isRead === false).map(toMessage);
  }

  // The whole mailbox, every folder, read or not. Graph sorts search results by when they were sent,
  // newest first, and takes no $filter, $orderby or $skip with $search, so this is its first page.
  async function searchMessages(query: string): Promise<{ messages: OutlookMessage[]; more: boolean }> {
    const first = new URL(`${graphOrigin}/v1.0/me/messages`);
    first.searchParams.set("$search", `"${query.replace(/[\\"]/g, "\\$&")}"`);
    first.searchParams.set("$select", summaryFields);
    first.searchParams.set("$top", String(pageSize));
    return firstPage(first, "search mail");
  }

  // The newest messages in one folder, received since a time if one is given.
  async function getFolderMessages(folder: ListedFolder, since?: Date): Promise<{ messages: OutlookMessage[]; more: boolean }> {
    const first = new URL(`${graphOrigin}/v1.0/me/mailFolders/${folder}/messages`);
    if (since) first.searchParams.set("$filter", `receivedDateTime ge ${since.toISOString()}`);
    first.searchParams.set("$select", summaryFields);
    first.searchParams.set("$orderby", "receivedDateTime desc");
    first.searchParams.set("$top", String(pageSize));
    return firstPage(first, "list this folder", "This Outlook folder could not be found in this mailbox.");
  }

  async function getConversation(messageId: string): Promise<OutlookThreadMessage[]> {
    const response = await graph(`/v1.0/me/messages/${messagePath(messageId)}?$select=conversationId`, "load this conversation", "read");
    const current = await response.json() as GraphMessage;
    if (typeof current.conversationId !== "string" || !current.conversationId) {
      throw new OutlookError("Outlook did not return a conversation ID for this message.", 502);
    }

    const conversationId = current.conversationId.replace(/'/g, "''");
    const first = new URL(`${graphOrigin}/v1.0/me/messages`);
    first.searchParams.set("$filter", `conversationId eq '${conversationId}'`);
    first.searchParams.set("$select", "id,from,toRecipients,ccRecipients,subject,receivedDateTime,uniqueBody,body,webLink");
    first.searchParams.set("$expand", "attachments($select=name,isInline)");
    first.searchParams.set("$top", String(pageSize));
    const thread = await messages(first, "load this conversation", { prefer: 'outlook.body-content-type="text"' });
    return thread.map(toThreadMessage).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
  }

  async function deleteMessage(messageId: string): Promise<void> {
    await graph(`/v1.0/me/messages/${messagePath(messageId)}`, "delete this message", "change", { method: "DELETE" });
  }

  async function replyToMessage(messageId: string, comment: string, replyAll = false): Promise<boolean> {
    if (!comment.trim()) throw new OutlookError("Write a reply before sending.", 400);
    const path = `/v1.0/me/messages/${messagePath(messageId)}/${replyAll ? "replyAll" : "reply"}`;
    await graph(path, "send this reply", "send", { method: "POST", json: { message: { body: htmlBody(comment) } } });

    // Sending is irreversible, so a subsequent read-state failure must not be
    // reported as a failed reply that could prompt the user to send it twice.
    try {
      await markMessage(messageId, { read: true });
      return true;
    } catch {
      return false;
    }
  }

  // Graph puts a comment above the forwarded email; a message body would replace the email instead.
  // Graph adds the comment to the email's HTML, so it is escaped the same way as a body.
  async function forwardMessage(messageId: string, to: string[], comment: string): Promise<void> {
    const forward = { ...(comment.trim() ? { comment: htmlBody(comment).content } : {}), toRecipients: recipients(to) };
    await graph(`/v1.0/me/messages/${messagePath(messageId)}/forward`, "forward this message", "send", { method: "POST", json: forward });
  }

  // Graph answers 202 with no id: the message is accepted for delivery and saved in Sent Items.
  async function sendMail({ to, cc, subject, body }: { to: string[]; cc: string[]; subject: string; body: string }): Promise<void> {
    const message = { subject, body: htmlBody(body), toRecipients: recipients(to), ccRecipients: recipients(cc) };
    await graph("/v1.0/me/sendMail", "send this email", "send", { method: "POST", json: { message, saveToSentItems: true } });
  }

  // Graph answers a change with the message, so its subject is given back to name it by.
  async function markMessage(messageId: string, { read, flagged }: { read?: boolean; flagged?: boolean }): Promise<{ subject: string }> {
    const changes = {
      ...(read === undefined ? {} : { isRead: read }),
      ...(flagged === undefined ? {} : { flag: { flagStatus: flagged ? "flagged" : "notFlagged" } }),
    };
    const response = await graph(`/v1.0/me/messages/${messagePath(messageId)}`, "update this message", "change", { method: "PATCH", json: changes });
    const changed = await response.json().catch(() => null) as GraphMessage | null;
    return { subject: text(changed?.subject) };
  }

  // A moved message gets a new id in its new folder, so the new id and link are returned, with its subject.
  async function moveMessage(messageId: string, folder: MoveFolder): Promise<{ id: string; url: string; subject: string }> {
    const response = await graph(`/v1.0/me/messages/${messagePath(messageId)}/move`, "move this message", "change", {
      method: "POST",
      json: { destinationId: folder },
      missing: "This Outlook message, or the folder to move it to, could not be found. Refresh the list and try again.",
    });
    const moved = await response.json().catch(() => null) as GraphMessage | null;
    return {
      id: typeof moved?.id === "string" ? moved.id : "",
      url: typeof moved?.webLink === "string" ? moved.webLink : "",
      subject: text(moved?.subject),
    };
  }

  // Anything else in the person's mailbox: a GET of one path under /v1.0/me in Microsoft Graph, checked
  // first, and Graph's JSON answer as it is, or its refusal in its own words.
  async function read(path: unknown): Promise<{ answer: unknown }> {
    const checked = apiPath(path, graphOrigin, readable);
    if ("error" in checked) throw new OutlookError(checked.error, 400);
    const answer = await apiAnswer(await graph(checked.path, "read that", "read", { ownWords: true }), "Outlook");
    if ("error" in answer) throw new OutlookError(answer.error, answer.status);
    return { answer: answer.data };
  }

  return { read, getUnreadMessages, searchMessages, getFolderMessages, getConversation, deleteMessage, replyToMessage, forwardMessage, sendMail, markMessage, moveMessage };
}

function messagePath(messageId: string): string {
  if (!MESSAGE_ID.test(messageId)) throw new OutlookError("Invalid Outlook message ID.", 400);
  return encodeURIComponent(messageId);
}

// What Graph said in its error body, if anything.
async function graphError(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
  return typeof body?.error?.message === "string" ? body.error.message : "";
}

const recipients = (addresses: string[]) => addresses.map((address) => ({ emailAddress: { address } }));

function htmlBody(text: string) {
  const escapeHtml = (value: string) => value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  const content = text.replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return { contentType: "HTML", content };
}

function isMessage(value: unknown): value is GraphMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as GraphMessage;
  return typeof message.id === "string" && typeof message.receivedDateTime === "string";
}

const text = (value: unknown) => typeof value === "string" ? value : "";

function sender(message: GraphMessage) {
  const name = text(message.from?.emailAddress?.name);
  const address = text(message.from?.emailAddress?.address);
  return { from: name || address || "Unknown sender", fromAddress: address };
}

// "Name <address>" for the first recipients, and how many there are.
function people(value: unknown): { names: string[]; count: number } {
  const list = Array.isArray(value) ? value as GraphAddress[] : [];
  const names = list.slice(0, shownRecipients).map(({ emailAddress }) => {
    const name = text(emailAddress?.name);
    const address = text(emailAddress?.address);
    return name && address && name !== address ? `${name} <${address}>` : name || address;
  });
  return { names, count: list.length };
}

function toMessage(message: GraphMessage): OutlookMessage {
  const to = people(message.toRecipients);
  return {
    id: message.id as string,
    ...sender(message),
    to: to.names,
    toCount: to.count,
    subject: text(message.subject) || "(no subject)",
    receivedAt: message.receivedDateTime as string,
    isRead: message.isRead === true,
    hasAttachments: message.hasAttachments === true,
    preview: text(message.bodyPreview),
    url: text(message.webLink),
  };
}

function toThreadMessage(message: GraphMessage): OutlookThreadMessage {
  const to = people(message.toRecipients);
  const cc = people(message.ccRecipients);
  const attachments = Array.isArray(message.attachments) ? message.attachments as Array<{ name?: unknown; isInline?: unknown }> : [];
  return {
    id: message.id as string,
    ...sender(message),
    to: to.names,
    toCount: to.count,
    cc: cc.names,
    ccCount: cc.count,
    subject: text(message.subject) || "(no subject)",
    receivedAt: message.receivedDateTime as string,
    content: typeof message.uniqueBody?.content === "string" ? message.uniqueBody.content : text(message.body?.content),
    attachments: attachments.filter((attachment) => attachment.isInline !== true).map((attachment) => text(attachment.name)).filter(Boolean),
    url: text(message.webLink),
  };
}
