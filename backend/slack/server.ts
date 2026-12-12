import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { createSlackApi, SlackError } from "./slack-api.ts";
import { createSlackAuth } from "./slack-auth.ts";
import type { SlackConnection } from "./slack-auth.ts";
import { createSourceActivity } from "../source-activity.mts";
import { createSessions } from "../sessions.mts";
import { createSourceServer, readJson, send } from "../source-server.mts";

type ServerOptions = {
  port?: number;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  appUrl?: string;
  fetch?: typeof fetch;
};

export function createSlackServer(options: ServerOptions = {}) {
  const port = Number(options.port ?? process.env.SLACK_PORT ?? 3002);
  const clientId = options.clientId ?? process.env.SLACK_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.SLACK_CLIENT_SECRET;
  const redirectUri = options.redirectUri ?? process.env.SLACK_REDIRECT_URI ?? `http://localhost:${port}/auth/slack/callback`;
  const appUrl = (options.appUrl ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const sessions = createSessions("slack", (saved?: SlackConnection) => {
    const connection: SlackConnection = saved ?? { connected: false, enabled: false, connectedAt: null, userId: null, team: null, token: null };
    const auth = createSlackAuth({ clientId, clientSecret, redirectUri, appUrl, fetchImpl, slackConnection: connection });
    const slackApi = createSlackApi({ slackConnection: connection, fetchImpl });
    return { connection, auth, slackApi, activity: createSourceActivity() };
  }, (session) => session.connection);

  return createSourceServer({
    name: "slack",
    title: "Slack",
    port,
    appUrl,
    session: sessions.get,
    status: ({ connection, auth }) => ({
      configured: auth.configured,
      connected: connection.connected,
      enabled: connection.enabled,
      connectedAt: connection.connectedAt,
      team: connection.team?.name ?? null,
    }),
    items: "messages",
    loadItems: ({ slackApi }) => slackApi.getMessages(),
    async routes(req, res, url, { auth, connection, slackApi }) {
      if (req.method === "GET" && url.pathname === "/auth/slack/start") {
        auth.startAuthorization(res);
        return true;
      }
      if (req.method === "GET" && url.pathname === "/auth/slack/callback") {
        await auth.handleCallback(url, res);
        return true;
      }
      const contextPath = req.method === "GET" && url.pathname.match(/^\/api\/slack\/messages\/([^/]+)\/context$/);
      if (contextPath) {
        if (!connection.connected) { send(res, 401, { error: "Slack is not connected. Connect Slack." }); return true; }
        if (!connection.enabled) { send(res, 403, { error: "Slack is turned off. Turn it on in Connections." }); return true; }
        try {
          const id = decodeURIComponent(contextPath[1]);
          const separator = id.indexOf(":");
          if (separator < 1) throw new Error("Slack channel could not be identified.");
          send(res, 200, { messages: await slackApi.getContext(id.slice(0, separator)) });
        } catch (error) {
          send(res, 400, { error: error instanceof Error ? error.message : "Could not load Slack messages." });
        }
        return true;
      }
      const messagePath = req.method === "POST" && url.pathname.match(/^\/api\/slack\/messages\/([^/]+)\/message$/);
      if (messagePath) {
        if (!connection.connected) { send(res, 401, { error: "Slack is not connected. Connect Slack." }); return true; }
        if (!connection.enabled) { send(res, 403, { error: "Slack is turned off. Turn it on in Connections." }); return true; }
        try {
          const { channel } = messageId(messagePath[1]);
          send(res, 200, await slackApi.sendMessage(channel, await textOf(req)));
        } catch (error) {
          fail(res, error, "Could not send the Slack message.");
        }
        return true;
      }
      const replyPath = req.method === "POST" && url.pathname.match(/^\/api\/slack\/messages\/([^/]+)\/reply$/);
      if (replyPath) {
        try {
          const { channel, ts } = messageId(replyPath[1]);
          send(res, 200, await slackApi.replyInThread(channel, ts, await textOf(req)));
        } catch (error) {
          fail(res, error, "Could not send the Slack reply.");
        }
        return true;
      }
      const conversationMessagePath = req.method === "POST" && url.pathname.match(/^\/api\/slack\/conversations\/([^/]+)\/message$/);
      if (conversationMessagePath) {
        try {
          send(res, 200, await slackApi.sendMessage(conversationId(conversationMessagePath[1]), await textOf(req)));
        } catch (error) {
          fail(res, error, "Could not send the Slack message.");
        }
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/slack/search") {
        try {
          const query = (url.searchParams.get("query") ?? "").trim();
          if (!query || query.length > 1000) throw new Error("query must be a Slack search of 1 to 1,000 characters.");
          send(res, 200, await slackApi.search(query));
        } catch (error) {
          fail(res, error, "Could not search Slack.");
        }
        return true;
      }
      const threadPath = req.method === "GET" && url.pathname.match(/^\/api\/slack\/messages\/([^/]+)\/thread$/);
      if (threadPath) {
        try {
          const { channel, ts } = messageId(threadPath[1]);
          send(res, 200, await slackApi.getThread(channel, ts));
        } catch (error) {
          fail(res, error, "Could not load the Slack thread.");
        }
        return true;
      }
      const historyPath = req.method === "GET" && url.pathname.match(/^\/api\/slack\/conversations\/([^/]+)\/messages$/);
      if (historyPath) {
        try {
          const channel = conversationId(historyPath[1]);
          send(res, 200, await slackApi.getHistory(channel, { before: slackTime(url, "before"), after: slackTime(url, "after") }));
        } catch (error) {
          fail(res, error, "Could not load the Slack conversation.");
        }
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/slack/api") {
        try {
          send(res, 200, await slackApi.read(url.searchParams.get("path")));
        } catch (error) {
          fail(res, error, "Could not read that from Slack.");
        }
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/slack/people") {
        try {
          const name = (url.searchParams.get("name") ?? "").trim().replace(/^@/, "");
          if (!name || name.length > 100) throw new Error("name must be 1 to 100 characters.");
          send(res, 200, await slackApi.findPeople(name));
        } catch (error) {
          fail(res, error, "Could not look up Slack people.");
        }
        return true;
      }
      return false;
    },
  });
}

// Slack's own ids: a conversation (C…, G… or D…), and a message as conversation:timestamp.
const CONVERSATION_ID = /^[A-Z0-9]{2,20}$/;
const MESSAGE_ID = /^([A-Z0-9]{2,20}):(\d{1,12}\.\d{1,8})$/;
const SLACK_TIME = /^\d{1,12}(\.\d{1,8})?$/;
// Slack cuts a message past 40,000 characters.
const MAX_TEXT = 40_000;

function messageId(raw: string): { channel: string; ts: string } {
  const match = decodeURIComponent(raw).match(MESSAGE_ID);
  if (!match) throw new Error("A Slack message id looks like C0123ABC:1712345678.000100.");
  return { channel: match[1], ts: match[2] };
}

function conversationId(raw: string): string {
  const id = decodeURIComponent(raw);
  if (!CONVERSATION_ID.test(id)) throw new Error("A Slack conversation id looks like C0123ABC.");
  return id;
}

// A time bound given as Slack's own seconds since 1970, like 1712345678.000100.
function slackTime(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  if (value === null) return undefined;
  if (!SLACK_TIME.test(value)) throw new Error(`${name} must be a Slack time in seconds, like 1712345678.000100.`);
  return value;
}

async function textOf(req: IncomingMessage): Promise<string> {
  const { text } = await readJson(req);
  if (typeof text !== "string" || !text.trim()) throw new Error("Message must be text.");
  if (text.length > MAX_TEXT) throw new Error(`Message must be at most ${MAX_TEXT.toLocaleString("en-US")} characters.`);
  return text.trim();
}

// Slack's refusal or failure with its status; anything else is a request Slack was never sent.
function fail(res: ServerResponse, error: unknown, fallback: string): void {
  send(res, error instanceof SlackError ? error.status : 400, { error: error instanceof Error ? error.message : fallback });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createSlackServer();
}
