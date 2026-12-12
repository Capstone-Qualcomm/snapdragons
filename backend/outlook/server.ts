import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { createSourceActivity } from "../source-activity.mts";
import { createSessions } from "../sessions.mts";
import { createSourceServer, mustReconnect, readJson, send } from "../source-server.mts";
import { LISTED_FOLDERS, MOVE_FOLDERS, OutlookError, createOutlookApi } from "./outlook-api.ts";
import type { ListedFolder, MoveFolder } from "./outlook-api.ts";
import { createOutlookAuth } from "./outlook-auth.ts";
import type { OutlookConnection } from "./outlook-auth.ts";

type ServerOptions = {
  port?: number;
  clientId?: string;
  clientSecret?: string;
  tenantId?: string;
  redirectUri?: string;
  appUrl?: string;
  fetch?: typeof fetch;
};

const maxQuery = 500;
const maxSubject = 255;
const maxText = 65_536;
const maxRecipients = 50;
// One address, no display name: something@domain.tld without spaces or the characters that separate addresses.
const ADDRESS = /^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+\.[^\s@<>()[\],;:"\\]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export function createOutlookServer(options: ServerOptions = {}) {
  const port = Number(options.port ?? process.env.OUTLOOK_PORT ?? 3005);
  const clientId = options.clientId ?? process.env.OUTLOOK_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.OUTLOOK_CLIENT_SECRET;
  const tenantId = options.tenantId ?? process.env.OUTLOOK_TENANT_ID ?? "common";
  const redirectUri = options.redirectUri ?? process.env.OUTLOOK_REDIRECT_URI ?? `http://localhost:${port}/auth/outlook/callback`;
  const appUrl = (options.appUrl ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const sessions = createSessions("outlook", (saved?: OutlookConnection) => {
    const connection: OutlookConnection = saved ?? { connected: false, enabled: false, connectedAt: null, user: null, token: null };
    const auth = createOutlookAuth({ clientId, clientSecret, tenantId, redirectUri, appUrl, fetchImpl, outlookConnection: connection });
    const outlookApi = createOutlookApi({ outlookConnection: connection, fetchImpl, getAccessToken: auth.getAccessToken });
    return { connection, auth, outlookApi, activity: createSourceActivity() };
  }, (session) => session.connection);

  return createSourceServer({
    name: "outlook",
    title: "Outlook",
    port,
    appUrl,
    session: sessions.get,
    status: ({ connection, auth }) => ({
      configured: auth.configured,
      connected: connection.connected,
      enabled: connection.enabled,
      connectedAt: connection.connectedAt,
      user: connection.user?.name ?? connection.user?.email ?? null,
      email: connection.user?.email ?? null,
    }),
    items: "messages",
    loadItems: ({ outlookApi }) => outlookApi.getUnreadMessages(),
    async routes(req, res, url, { auth, outlookApi, connection }) {
      if (req.method === "GET" && url.pathname === "/auth/outlook/start") {
        auth.startAuthorization(res);
        return true;
      }
      if (req.method === "GET" && url.pathname === "/auth/outlook/callback") {
        await auth.handleCallback(url, res);
        return true;
      }
      // Who the mailbox belongs to, so a reader can tell mail sent by the person from mail sent to them.
      const me = { name: connection.user?.name ?? null, email: connection.user?.email ?? null };

      if (req.method === "GET" && url.pathname === "/api/outlook/api") {
        await answer(res, () => outlookApi.read(url.searchParams.get("path")));
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/outlook/search") {
        const query = url.searchParams.get("q")?.trim() ?? "";
        if (!query || query.length > maxQuery || /[\u0000-\u001f]/.test(query)) {
          send(res, 400, { error: `Give a search of 1 to ${maxQuery} characters on one line.` });
          return true;
        }
        await answer(res, async () => ({ ...await outlookApi.searchMessages(query), me }));
        return true;
      }

      const folderList = url.pathname.match(/^\/api\/outlook\/folders\/([^/]+)\/messages$/);
      if (req.method === "GET" && folderList) {
        const folder = folderList[1];
        if (!(LISTED_FOLDERS as readonly string[]).includes(folder)) {
          send(res, 400, { error: `The folder must be one of: ${LISTED_FOLDERS.join(", ")}.` });
          return true;
        }
        const sinceText = url.searchParams.get("since");
        const since = sinceText === null ? undefined : readDate(sinceText);
        if (since === null) {
          send(res, 400, { error: "since must be a date like 2026-12-01 or a time like 2026-12-01T09:00:00Z." });
          return true;
        }
        await answer(res, async () => ({ ...await outlookApi.getFolderMessages(folder as ListedFolder, since), me }));
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/outlook/send") {
        const body = await jsonBody(req, res);
        if (!body) return true;
        const to = addresses(body.to, "to", true);
        const cc = addresses(body.cc, "cc", false);
        const problem = typeof to === "string" ? to
          : typeof cc === "string" ? cc
            : typeof body.subject !== "string" || !body.subject.trim() || body.subject.length > maxSubject ? `Give a subject of 1 to ${maxSubject} characters.`
              : typeof body.body !== "string" || !body.body.trim() || body.body.length > maxText ? `Write the email: 1 to ${maxText.toLocaleString("en-US")} characters.`
                : null;
        if (problem) {
          send(res, 400, { error: problem });
          return true;
        }
        await answer(res, async () => {
          await outlookApi.sendMail({ to: to as string[], cc: cc as string[], subject: body.subject as string, body: body.body as string });
          return { ok: true };
        });
        return true;
      }

      const messageRoute = url.pathname.match(/^\/api\/outlook\/messages\/([^/]+)\/(thread|delete|reply|forward|mark|move)$/);
      // A change is taken only as a POST, the one method whose origin is checked; a thread only as a GET.
      if (!messageRoute || req.method !== (messageRoute[2] === "thread" ? "GET" : "POST")) return false;
      let messageId: string;
      try {
        messageId = decodeURIComponent(messageRoute[1]);
      } catch {
        send(res, 400, { error: "Invalid Outlook message ID." });
        return true;
      }
      const action = messageRoute[2];
      if (action === "thread") {
        await answer(res, async () => ({ messages: await outlookApi.getConversation(messageId), me }));
        return true;
      }
      if (action === "delete") {
        await answer(res, async () => {
          await outlookApi.deleteMessage(messageId);
          return { ok: true };
        });
        return true;
      }

      const body = await jsonBody(req, res);
      if (!body) return true;
      if (action === "reply") {
        if (typeof body.comment !== "string" || !body.comment.trim()) {
          send(res, 400, { error: "Write a reply before sending." });
          return true;
        }
        if (body.replyAll !== undefined && typeof body.replyAll !== "boolean") {
          send(res, 400, { error: "replyAll must be true or false." });
          return true;
        }
        const comment = body.comment;
        await answer(res, async () => ({ ok: true, markedRead: await outlookApi.replyToMessage(messageId, comment, body.replyAll === true) }));
        return true;
      }
      if (action === "forward") {
        const to = addresses(body.to, "to", true);
        const comment = body.comment ?? "";
        const problem = typeof to === "string" ? to
          : typeof comment !== "string" || comment.length > maxText ? `The comment must be at most ${maxText.toLocaleString("en-US")} characters.`
            : null;
        if (problem) {
          send(res, 400, { error: problem });
          return true;
        }
        await answer(res, async () => {
          await outlookApi.forwardMessage(messageId, to as string[], comment as string);
          return { ok: true };
        });
        return true;
      }
      if (action === "mark") {
        const { read, flagged } = body;
        if ((read !== undefined && typeof read !== "boolean") || (flagged !== undefined && typeof flagged !== "boolean") || (read === undefined && flagged === undefined)) {
          send(res, 400, { error: "Give read, flagged or both, each true or false." });
          return true;
        }
        await answer(res, async () => ({ ok: true, ...await outlookApi.markMessage(messageId, { read, flagged }) }));
        return true;
      }
      if (!(MOVE_FOLDERS as readonly unknown[]).includes(body.folder)) {
        send(res, 400, { error: `The folder must be one of: ${MOVE_FOLDERS.join(", ")}.` });
        return true;
      }
      await answer(res, async () => ({ ok: true, ...await outlookApi.moveMessage(messageId, body.folder as MoveFolder) }));
      return true;
    },
  });
}

// Sends what work returns, or its failure with the status Outlook's answer calls for.
async function answer(res: ServerResponse, work: () => Promise<unknown>): Promise<void> {
  try {
    send(res, 200, await work());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Outlook could not be reached.";
    const status = error instanceof OutlookError
      ? error.status
      : mustReconnect(message, "Outlook") ? 401 : 502;
    send(res, status, { error: message });
  }
}

// The request's JSON body, or null after answering 400.
async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  try {
    return await readJson(req);
  } catch {
    send(res, 400, { error: "Invalid request body" });
    return null;
  }
}

// The time a date or date-time names, or null when it is not one (including days like February 31,
// which Date would roll over into March).
function readDate(value: string): Date | null {
  if (!DATE.test(value)) return null;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const date = new Date(value);
  return calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day && !Number.isNaN(date.getTime()) ? date : null;
}

// A list of email addresses, or why it is not one.
function addresses(value: unknown, field: string, required: boolean): string[] | string {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && !value.length) || value.length > maxRecipients) {
    return `${field} must be a list of ${required ? 1 : 0} to ${maxRecipients} email addresses.`;
  }
  const bad = value.find((address) => typeof address !== "string" || address.length > 254 || !ADDRESS.test(address));
  return bad === undefined ? value as string[] : `${field} has something that is not an email address: ${String(bad).slice(0, 100)}`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createOutlookServer();
}
