import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import type { NotionConnection } from "./notion-auth.ts";
import { createNotionAuth } from "./notion-auth.ts";
import { createNotionApi, NotionError } from "./notion-api.ts";
import { createSourceActivity } from "../source-activity.mts";
import { createSessions } from "../sessions.mts";
import { createSourceServer, mustReconnect, readJson, send } from "../source-server.mts";

// A route's result, or its failure with the status Notion's answer calls for.
async function answer(res: ServerResponse, status: number, work: () => Promise<unknown>): Promise<void> {
  try {
    send(res, status, await work());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Notion could not do that.";
    const failed = error instanceof NotionError ? error.status : mustReconnect(message, "Notion") ? 401 : 502;
    send(res, failed, { error: message });
  }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    return await readJson(req);
  } catch {
    throw new NotionError("Invalid request body", 400);
  }
}

type ServerOptions = {
  port?: number;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  appUrl?: string;
  fetch?: typeof fetch;
};

export function createNotionServer(options: ServerOptions = {}) {
  const port = Number(options.port ?? process.env.NOTION_PORT ?? 3007);
  const clientId = options.clientId ?? process.env.NOTION_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.NOTION_CLIENT_SECRET;
  const redirectUri = options.redirectUri ?? process.env.NOTION_REDIRECT_URI ?? `http://localhost:${port}/auth/notion/callback`;
  const appUrl = (options.appUrl ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const sessions = createSessions("notion", (saved?: NotionConnection) => {
    const connection: NotionConnection = saved ?? {
      connected: false,
      enabled: false,
      connectedAt: null,
      token: null,
      workspaceId: null,
      workspaceName: null,
      workspaceIcon: null,
      botId: null,
      owner: null,
    };
    const auth = createNotionAuth({ clientId, clientSecret, redirectUri, appUrl, fetchImpl, notionConnection: connection });
    const notionApi = createNotionApi({ notionConnection: connection, fetchImpl, getAccessToken: auth.getAccessToken });
    return { connection, auth, notionApi, activity: createSourceActivity() };
  }, (session) => session.connection);

  return createSourceServer({
    name: "notion",
    title: "Notion",
    port,
    appUrl,
    session: sessions.get,
    status: ({ connection, auth }) => ({
      configured: auth.configured,
      connected: connection.connected,
      enabled: connection.enabled,
      connectedAt: connection.connectedAt,
      workspace: connection.workspaceName,
      user: typeof connection.owner?.user === "object" && connection.owner.user
        ? (connection.owner.user as Record<string, unknown>).name ?? null
        : null,
    }),
    // Search returns only page metadata; page contents stay out of this source list.
    items: "pages",
    loadItems: ({ notionApi }) => notionApi.getPages(),
    async routes(req, res, url, { auth, notionApi }) {
      if (req.method === "GET" && url.pathname === "/auth/notion/start") {
        auth.start(res);
        return true;
      }
      if (req.method === "GET" && url.pathname === "/auth/notion/callback") {
        await auth.handleCallback(url, res);
        return true;
      }
      const contentPath = req.method === "GET" && url.pathname.match(/^\/api\/notion\/pages\/([^/]+)\/content$/);
      if (contentPath) {
        await answer(res, 200, () => notionApi.getPageContent(contentPath[1]));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/notion/api") {
        await answer(res, 200, () => notionApi.read(url.searchParams.get("path")));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/notion/search") {
        await answer(res, 200, () => notionApi.search(url.searchParams.get("query")));
        return true;
      }
      const rowsPath = req.method === "GET" && url.pathname.match(/^\/api\/notion\/databases\/([^/]+)\/rows$/);
      if (rowsPath) {
        await answer(res, 200, () => notionApi.getRows(rowsPath[1], url.searchParams.get("query")));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/api/notion/pages") {
        await answer(res, 201, async () => notionApi.createPage(await body(req)));
        return true;
      }
      const appendPath = req.method === "POST" && url.pathname.match(/^\/api\/notion\/pages\/([^/]+)\/append$/);
      if (appendPath) {
        await answer(res, 200, async () => notionApi.appendToPage(appendPath[1], (await body(req)).text));
        return true;
      }
      const commentPath = req.method === "POST" && url.pathname.match(/^\/api\/notion\/pages\/([^/]+)\/comments$/);
      if (commentPath) {
        await answer(res, 201, async () => notionApi.addComment(commentPath[1], (await body(req)).text));
        return true;
      }
      return false;
    },
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createNotionServer();
}
