import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { createJiraApi, InputError, SignInError } from "./jira-api.ts";
import type { Failure } from "./jira-api.ts";
import { createJiraAuth } from "./jira-auth.ts";
import type { JiraConnection } from "./jira-auth.ts";
import { createSourceActivity } from "../source-activity.mts";
import { createSessions } from "../sessions.mts";
import { createSourceServer, mustReconnect, readJson, send } from "../source-server.mts";

type ServerOptions = {
  port?: number;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  appUrl?: string;
  scopes?: string;
  fetch?: typeof fetch;
};

// The request body, or a 400 when it is not a JSON object: nothing was sent to Jira.
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    return await readJson(req);
  } catch (error) {
    throw new InputError(error instanceof Error && !(error instanceof SyntaxError) ? error.message : "The request body must be JSON.");
  }
}

// Answers with Jira's result or its refusal. A thrown InputError was never sent to Jira (400), nor was
// a SignInError, a sign-in that could not be refreshed (424); any throw saying the person must
// reconnect happened before anything was sent (401); any other throw means Jira could not be reached
// or answered with something unreadable (502), so a change may or may not have been made.
async function respond(res: ServerResponse, work: () => Promise<Failure | object>, okStatus = 200): Promise<void> {
  try {
    const result = await work();
    if ("error" in result) send(res, result.status, { error: result.error });
    else send(res, okStatus, result);
  } catch (error) {
    if (error instanceof InputError) send(res, 400, { error: error.message });
    else if (error instanceof SignInError) send(res, 424, { error: error.message });
    else if (error instanceof URIError) send(res, 400, { error: "The issue key in the address is not valid." });
    else if (error instanceof Error && mustReconnect(error.message, "Jira")) send(res, 401, { error: error.message });
    else send(res, 502, { error: "Jira could not be reached or gave an answer that could not be read." });
  }
}

// An agent tool given an issue's link sends the link's site as ?site=. Jira is asked by key on the
// connected site only, so a link to another site would reach a different issue: it is refused first.
function checkSite(url: URL, connection: JiraConnection): void {
  const site = url.searchParams.get("site");
  if (site === null || !connection.cloudId) return;
  const address = connection.sites.find(({ id }) => id === connection.cloudId)?.url;
  const connected = address && URL.canParse(address) ? new URL(address).hostname : null;
  if (site !== connected) throw new InputError(`That link is to an issue on ${site}, but Jira is connected to ${connected ?? "another site"}, so nothing was asked of Jira. Use an issue on ${connected ?? "the connected site"}, by its key or its link.`);
}

export function createJiraServer(options: ServerOptions = {}) {
  const port = Number(options.port ?? process.env.PORT ?? 3001);
  const clientId = options.clientId ?? process.env.ATLASSIAN_CLIENT_ID;
  const clientSecret = options.clientSecret ?? process.env.ATLASSIAN_CLIENT_SECRET;
  const redirectUri = options.redirectUri ?? process.env.ATLASSIAN_REDIRECT_URI ?? `http://localhost:${port}/auth/jira/callback`;
  const appUrl = (options.appUrl ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  const scopes = options.scopes ?? process.env.ATLASSIAN_SCOPES ?? "read:jira-work read:jira-user write:jira-work offline_access";
  const fetchImpl = options.fetch ?? globalThis.fetch;

  // Each browser gets its own Jira connection. Credentials and tokens stay on
  // the server and connected ones are saved in .data so a restart keeps them.
  const sessions = createSessions("jira", (saved?: JiraConnection) => {
    const connection: JiraConnection = saved ?? { connected: false, enabled: false, connectedAt: null, cloudId: null, sites: [], token: null };
    const auth = createJiraAuth({ clientId, clientSecret, redirectUri, appUrl, scopes, fetchImpl, jiraConnection: connection });
    const jiraApi = createJiraApi({ jiraConnection: connection, fetchImpl, getAccessToken: auth.getAccessToken });
    return { connection, auth, jiraApi, activity: createSourceActivity() };
  }, (session) => session.connection);

  return createSourceServer({
    name: "jira",
    title: "Jira",
    port,
    appUrl,
    session: sessions.get,
    status: ({ connection, auth }) => ({
      configured: auth.configured,
      connected: connection.connected,
      enabled: connection.enabled,
      connectedAt: connection.connectedAt,
      cloudId: connection.cloudId,
      sites: connection.sites,
    }),
    items: "issues",
    loadItems: ({ jiraApi }) => jiraApi.getAssignedIssues(),
    async routes(req, res, url, { auth, jiraApi, connection }) {
      if (req.method === "GET" && url.pathname === "/auth/jira/start") {
        auth.start(res);
        return true;
      }

      if (req.method === "GET" && url.pathname === "/auth/jira/callback") {
        await auth.handleCallback(url, res);
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/jira/projects") {
        try {
          send(res, 200, { projects: await jiraApi.getProjects() });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Could not load Jira projects.";
          send(res, mustReconnect(message, "Jira") ? 401 : 502, { error: message });
        }
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/jira/search") {
        await respond(res, () => jiraApi.search(url.searchParams.get("jql") ?? ""));
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/jira/api") {
        await respond(res, () => jiraApi.read(url.searchParams.get("path")));
        return true;
      }

      if (req.method === "GET" && url.pathname === "/api/jira/people") {
        await respond(res, () => jiraApi.findPeople(url.searchParams.get("query") ?? ""));
        return true;
      }

      const issuePath = req.method === "GET" && url.pathname.match(/^\/api\/jira\/issues\/([^/]+)$/);
      if (issuePath) {
        await respond(res, async () => {
          checkSite(url, connection);
          return jiraApi.getIssue(decodeURIComponent(issuePath[1]));
        });
        return true;
      }

      const transitionsPath = req.method === "GET" && url.pathname.match(/^\/api\/jira\/issues\/([^/]+)\/transitions$/);
      if (transitionsPath) {
        await respond(res, async () => {
          checkSite(url, connection);
          return jiraApi.getTransitions(decodeURIComponent(transitionsPath[1]));
        });
        return true;
      }

      const commentPath = req.method === "POST" && url.pathname.match(/^\/api\/jira\/issues\/([^/]+)\/comments$/);
      if (commentPath) {
        await respond(res, async () => {
          checkSite(url, connection);
          return jiraApi.addComment(decodeURIComponent(commentPath[1]), (await readBody(req)).body);
        }, 201);
        return true;
      }

      const issueEditPath =req.method === "POST" && url.pathname.match(/^\/api\/jira\/issues\/(?!create$)([^/]+)$/);
      if (issueEditPath) {
        await respond(res, async () => {
          checkSite(url, connection);
          return jiraApi.updateIssue(decodeURIComponent(issueEditPath[1]), await readBody(req));
        });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/api/jira/issues/create") {
        await respond(res, async () => {
          const body = await readBody(req);
          return jiraApi.createIssue({
            projectKey: typeof body.projectKey === "string" ? body.projectKey : "",
            summary: typeof body.summary === "string" ? body.summary : "",
            description: typeof body.description === "string" ? body.description : "",
            issueType: typeof body.issueType === "string" ? body.issueType : "Task",
            assignee: body.assignee,
            priority: body.priority,
            dueDate: body.dueDate,
            labels: body.labels,
            storyPointEstimate: body.storyPointEstimate,
            parentKey: body.parentKey,
          });
        }, 201);
        return true;
      }

      return false;
    },
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createJiraServer();
}
