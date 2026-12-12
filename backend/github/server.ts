import type { ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { createGitHubApi } from "./github-api.ts";
import type { Failure } from "./github-api.ts";
import { createGitHubAuth } from "./github-auth.ts";
import type { GitHubConnection } from "./github-auth.ts";
import { createSourceActivity } from "../source-activity.mts";
import { createSessions } from "../sessions.mts";
import { createSourceServer, mustReconnect, readJson, send } from "../source-server.mts";

type ServerOptions = {
  port?: number;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  appUrl?: string;
  fetch?: typeof fetch;
};

export function createGitHubServer(options: ServerOptions = {}) {
  const port = Number(options.port ?? process.env.GITHUB_PORT ?? 3004);
  const clientId = options.clientId ?? process.env.GITHUB_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.GITHUB_CLIENT_SECRET;
  const redirectUri = options.redirectUri ?? process.env.GITHUB_REDIRECT_URI ?? `http://localhost:${port}/auth/github/callback`;
  const appUrl = (options.appUrl ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const sessions = createSessions("github", (saved?: GitHubConnection) => {
    const connection: GitHubConnection = saved ?? { connected: false, enabled: false, connectedAt: null, user: null, token: null };
    const auth = createGitHubAuth({ clientId, clientSecret, redirectUri, appUrl, fetchImpl, githubConnection: connection });
    return { connection, auth, activity: createSourceActivity() };
  }, (session) => session.connection);
  const githubApi = createGitHubApi({ fetchImpl });

  return createSourceServer({
    name: "github",
    title: "GitHub",
    port,
    appUrl,
    session: sessions.get,
    status: ({ connection, auth }) => ({
      configured: auth.configured,
      connected: connection.connected,
      enabled: connection.enabled,
      connectedAt: connection.connectedAt,
      user: connection.user?.login ?? null,
    }),
    items: "issues",
    loadItems: async ({ auth }) => githubApi.getAssignedOpenIssues(await auth.getAccessToken()),
    async routes(req, res, url, { auth, connection }) {
      if (req.method === "GET" && url.pathname === "/auth/github/start") {
        auth.startAuthorization(res);
        return true;
      }
      if (req.method === "GET" && url.pathname === "/auth/github/callback") {
        await auth.handleCallback(url, res);
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/github/search") {
        await answer(res, async () => githubApi.search(await auth.getAccessToken(), url.searchParams.get("q")));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/github/api") {
        await answer(res, async () => githubApi.read(await auth.getAccessToken(), url.searchParams.get("path")));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/api/github/repositories") {
        await answer(res, async () => {
          const result = await githubApi.getRepositories(await auth.getAccessToken());
          return "error" in result ? result : { login: connection.user?.login ?? null, ...result };
        });
        return true;
      }
      const itemPath = req.method === "GET" && url.pathname.match(/^\/api\/github\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
      if (itemPath) {
        await answer(res, async () => githubApi.getItem(await auth.getAccessToken(), repositoryIn(itemPath), Number(itemPath[3])));
        return true;
      }
      const createPath = req.method === "POST" && url.pathname.match(/^\/api\/github\/repos\/([^/]+)\/([^/]+)\/issues$/);
      if (createPath) {
        await answer(res, async () => githubApi.createIssue(await auth.getAccessToken(), repositoryIn(createPath), await readJson(req)), 201);
        return true;
      }
      const updatePath = req.method === "POST" && url.pathname.match(/^\/api\/github\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
      if (updatePath) {
        await answer(res, async () => githubApi.updateIssue(await auth.getAccessToken(), repositoryIn(updatePath), Number(updatePath[3]), await readJson(req)));
        return true;
      }
      const commentPath = req.method === "POST" && url.pathname.match(/^\/api\/github\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/);
      if (commentPath) {
        await answer(res, async () => githubApi.postComment(await auth.getAccessToken(), repositoryIn(commentPath), Number(commentPath[3]), (await readJson(req)).body));
        return true;
      }
      return false;
    },
  });
}

// Answers with what a GitHub call gave: its result, or GitHub's refusal or failure with its status.
// A request that never reached GitHub was refused here: 401 when the person must reconnect, else 400.
async function answer(res: ServerResponse, work: () => Promise<Failure | object>, okStatus = 200) {
  try {
    const result = await work();
    if ("error" in result) send(res, result.status, { error: result.error });
    else send(res, okStatus, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The GitHub request could not be made.";
    send(res, mustReconnect(message, "GitHub") ? 401 : 400, { error: message });
  }
}

// owner/name from a route's first two parts.
const repositoryIn = (path: RegExpMatchArray) => `${decodeURIComponent(path[1])}/${decodeURIComponent(path[2])}`;

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createGitHubServer();
}
