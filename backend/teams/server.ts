import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { createSourceActivity } from "../source-activity.mts";
import { createSessions } from "../sessions.mts";
import { createSourceServer, mustReconnect, readJson, send } from "../source-server.mts";
import { createTeamsApi, TeamsError } from "./teams-api.ts";
import { createTeamsAuth } from "./teams-auth.ts";
import type { TeamsConnection } from "./teams-auth.ts";

type ServerOptions = { port?: number; clientId?: string; clientSecret?: string; tenantId?: string; redirectUri?: string; appUrl?: string; fetch?: typeof fetch };

export function createTeamsServer(options: ServerOptions = {}) {
  const port = Number(options.port ?? process.env.TEAMS_PORT ?? 3006);
  const clientId = options.clientId ?? process.env.TEAMS_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.TEAMS_CLIENT_SECRET;
  const tenantId = options.tenantId ?? process.env.TEAMS_TENANT_ID ?? "common";
  const redirectUri = options.redirectUri ?? process.env.TEAMS_REDIRECT_URI ?? `http://localhost:${port}/auth/teams/callback`;
  const appUrl = (options.appUrl ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const sessions = createSessions("teams", (saved?: TeamsConnection) => {
    const connection: TeamsConnection = saved ?? { connected: false, enabled: false, connectedAt: null, user: null, token: null };
    const auth = createTeamsAuth({ clientId, clientSecret, tenantId, redirectUri, appUrl, fetchImpl, teamsConnection: connection });
    const teamsApi = createTeamsApi({ teamsConnection: connection, fetchImpl, getAccessToken: auth.getAccessToken });
    return { connection, auth, teamsApi, activity: createSourceActivity() };
  }, (session) => session.connection);

  return createSourceServer({
    name: "teams",
    title: "Teams",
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
    loadItems: ({ teamsApi }) => teamsApi.getMessages(),
    async routes(req, res, url, { auth, connection, teamsApi }) {
      if (req.method === "GET" && url.pathname === "/auth/teams/start") { auth.startAuthorization(res); return true; }
      if (req.method === "GET" && url.pathname === "/auth/teams/callback") { await auth.handleCallback(url, res); return true; }
      if (req.method === "GET" && url.pathname === "/api/teams/api") {
        await answer(res, () => teamsApi.read(url.searchParams.get("path")));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/teams/chats") {
        await answer(res, async () => ({ me: connection.user?.name ?? null, chats: await teamsApi.listChats(url.searchParams.get("query") ?? "") }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/teams/search") {
        await answer(res, () => teamsApi.searchMessages(url.searchParams.get("query") ?? ""));
        return true;
      }
      const chatMessages = url.pathname.match(/^\/api\/teams\/chats\/([^/]+)\/messages$/);
      if (req.method === "GET" && chatMessages) {
        await answer(res, () => teamsApi.readChat(decodePart(chatMessages[1]), url.searchParams.get("before") ?? undefined));
        return true;
      }
      if (req.method === "POST" && chatMessages) {
        await answer(res, async () => ({ ok: true, id: await teamsApi.sendMessage(decodePart(chatMessages[1]), await readText(req)) }));
        return true;
      }
      const messagePath = req.method === "POST" && url.pathname.match(/^\/api\/teams\/messages\/([^/]+)\/message$/);
      if (messagePath) {
        await answer(res, async () => {
          const id = decodePart(messagePath[1]);
          const separator = id.lastIndexOf(":");
          if (separator < 1) throw new TeamsError("Teams chat could not be identified.", 400);
          return { ok: true, id: await teamsApi.sendMessage(id.slice(0, separator), await readText(req)) };
        });
        return true;
      }
      return false;
    },
  });
}

// The route's answer, or why not with the status the error carries: 401 when the sign-in could not be
// refreshed, before anything was sent. Anything else that went wrong is 502, since a call may have
// reached Teams.
async function answer(res: ServerResponse, work: () => Promise<unknown>) {
  try {
    send(res, 200, await work());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Teams could not do that.";
    send(res, error instanceof TeamsError ? error.status : mustReconnect(message, "Teams") ? 401 : 502, { error: message });
  }
}

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new TeamsError("Teams chat could not be identified.", 400);
  }
}

// The message text of a POST body, trimmed.
async function readText(req: IncomingMessage): Promise<string> {
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch {
    throw new TeamsError("Invalid request body", 400);
  }
  if (typeof body.text !== "string" || !body.text.trim()) throw new TeamsError("Message must be text.", 400);
  return body.text.trim();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) createTeamsServer();
