import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { createSourceActivity } from "./source-activity.mts";

export function send(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

// Whether an error means the person must connect or reconnect the app (401), not that the app failed.
// The auth code says so in these words when a token is missing or its refresh was refused.
export const mustReconnect = (message: string, title: string) => message.includes(`Reconnect ${title}`) || message.includes("not connected");

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

const maxBodyLength = 1024 * 1024;

// Throws when the body is not a JSON object or is over 1 MB, so callers can answer 400.
export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  // Past the limit, keep reading but drop the rest, so the client finishes sending and gets the answer.
  for await (const chunk of req) if (body.length <= maxBodyLength) body += chunk;
  if (body.length > maxBodyLength) throw new Error("Request body is too large.");
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Request body must be a JSON object.");
  return value as Record<string, unknown>;
}

// The longest address an agent may ask an app's API to read, and the most of its answer passed on.
export const API_PATH_MAX = 2000;
export const API_ANSWER_MAX = 1024 * 1024;

// Why a path is not one that may be read, or null when it may. path is the part after the API's
// base, starting "/", without the query; query is the query; decoded is the path with every
// percent-encoding undone, for a rule that refuses a name, so an encoded form cannot get past it.
export type ApiRule = (path: string, query: URLSearchParams, decoded: string) => string | null;

// The path and query an agent asked to read, checked before anything is sent: relative to the app's
// fixed API base (like https://api.github.com), still on exactly that origin and under that base after
// a URL parser has read it, unchanged by that reading, and allowed by the app's rule. Refused: an
// absolute URL, "//host", a backslash, a "." or ".." part of the path in any encoding, control
// characters or spaces, a fragment, and anything over API_PATH_MAX. Dots inside a part, as in GitHub's
// compare/a...b, and an "@", as in a Teams chat id, are fine: the path starts with "/", so neither can
// name a host or a user. The answer is the path and query to append to the base, or the reason it may
// not be read.
export function apiPath(value: unknown, base: string, rule: ApiRule): { path: string } | { error: string } {
  if (typeof value !== "string" || !value) return { error: "Give the path to read, starting with /." };
  if (value.length > API_PATH_MAX) return { error: `The path must be at most ${API_PATH_MAX.toLocaleString("en-US")} characters.` };
  if (!value.startsWith("/") || value.startsWith("//")) return { error: "The path must start with a single / and be relative to the API, not a full address." };
  // Control characters, spaces and anything outside printable ASCII must come percent-encoded.
  if (/[^\x21-\x7e]/.test(value)) return { error: "The path must not contain spaces or other unencoded characters: percent-encode them." };
  if (value.includes("\\")) return { error: "The path must not contain a backslash." };
  if (value.includes("#")) return { error: "The path must not contain #." };
  const cut = value.indexOf("?");
  const path = cut === -1 ? value : value.slice(0, cut);
  // The path as the app may read it, decoded once and again, so no encoding of a "." or ".." part or
  // of a backslash gets past. A malformed escape is refused, as an app would read it unpredictably.
  let decoded = path;
  for (let round = 0; ; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return { error: "The path has a malformed percent-encoding." };
    }
    if (next.split("/").some((part) => part === "." || part === "..") || next.includes("\\") || /[\x00-\x1f\x7f]/.test(next)) {
      return { error: "The path must not contain .. or . as a part, a backslash or control characters, in any encoding." };
    }
    if (next === decoded) break;
    if (round === 3) return { error: "The path is encoded too many times over." };
    decoded = next;
  }
  const root = new URL(base);
  const basePath = root.pathname.replace(/\/$/, "");
  let url: URL;
  try {
    url = new URL(`${root.origin}${basePath}${value}`);
  } catch {
    return { error: "The path is not a valid address." };
  }
  // A URL parser that changed the path (a dot segment, an encoding) or moved it off the base refuses it.
  if (url.origin !== root.origin || url.username || url.password || url.hash || url.pathname !== `${basePath}${path}`) {
    return { error: "The path must stay within the API it is sent to." };
  }
  const refused = rule(path, url.searchParams, decoded);
  return refused ? { error: refused } : { path: `${path}${url.search}` };
}

// An app's answer to a read the agent asked for: its JSON, or why it cannot be passed on (not JSON,
// or over API_ANSWER_MAX), in words the agent can act on. The body is read no further than the limit.
export async function apiAnswer(response: Response, title: string): Promise<{ data: unknown } | { status: number; error: string }> {
  const type = response.headers.get("content-type") ?? "";
  const tooLarge = { status: 502, error: `${title}${title.endsWith("s") ? "'" : "'s"} answer is over 1 MB, too large to pass on: ask for fewer fields or a smaller page.` };
  if (!/^application\/([\w.+-]+\+)?json\b/i.test(type.trim())) {
    await response.body?.cancel().catch(() => {});
    return { status: 502, error: `${title} answered with something other than JSON (${type.split(";")[0] || "no type"}), which cannot be passed on: ask for a JSON resource.` };
  }
  if (Number(response.headers.get("content-length")) > API_ANSWER_MAX) {
    await response.body?.cancel().catch(() => {});
    return tooLarge;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > API_ANSWER_MAX) {
        await reader.cancel().catch(() => {});
        return tooLarge;
      }
      chunks.push(value);
    }
  }
  try {
    return { data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { status: 502, error: `${title} answered with JSON that could not be read.` };
  }
}

// OAuth state values handed out by /auth/<source>/start. Each one works once,
// for ten minutes, and expired ones are dropped when a new sign-in starts.
export function createPendingStates<T extends object = object>() {
  const pending = new Map<string, T & { expiresAt: number }>();

  function add(data: T): string {
    const now = Date.now();
    for (const [state, entry] of pending) {
      if (entry.expiresAt < now) pending.delete(state);
    }
    const state = randomBytes(32).toString("hex");
    pending.set(state, { ...data, expiresAt: now + 10 * 60 * 1000 });
    return state;
  }

  function take(state: string): T | undefined {
    const entry = pending.get(state);
    pending.delete(state);
    return entry && entry.expiresAt >= Date.now() ? entry : undefined;
  }

  return { add, take };
}

type Session = {
  connection: { connected: boolean; enabled: boolean };
  auth: { reset: () => void };
  activity: ReturnType<typeof createSourceActivity>;
};

type SourceServerOptions<S extends Session> = {
  name: string;
  title: string;
  port: number;
  appUrl: string;
  session: (req: IncomingMessage, res: ServerResponse) => S;
  status: (session: S) => Record<string, unknown>;
  // The list Today shows, served at GET /api/<name>/<items>.
  items: string;
  loadItems: (session: S) => Promise<unknown[]>;
  // Sign-in and anything else the source needs. Returns false when it has no such route.
  routes: (req: IncomingMessage, res: ServerResponse, url: URL, session: S) => Promise<boolean>;
};

// What the Jira, Slack, GitHub, Outlook and Teams backends have in common: connection status,
// turning a source on or off, disconnecting, the items list with its activity
// log, and only taking POSTs from the app's own pages.
export function createSourceServer<S extends Session>({ name, title, port, appUrl, session, status, items, loadItems, routes }: SourceServerOptions<S>) {
  const appOrigin = new URL(appUrl).origin;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const current = session(req, res);
      const { connection, auth, activity } = current;
      const route = `${req.method} ${url.pathname}`;

      if (req.method === "POST" && req.headers.origin !== appOrigin) {
        send(res, 403, { error: "This request must come from the application." });
        return;
      }

      if (route === `GET /api/${name}/connection`) {
        send(res, 200, { [name]: status(current) });
        return;
      }

      if (route === `GET /api/${name}/activity`) {
        send(res, 200, { events: activity.list() });
        return;
      }

      if (route === `GET /api/${name}/${items}`) {
        if (!connection.connected) {
          activity.add(401);
          send(res, 401, { error: `${title} is not connected. Connect ${title}.` });
          return;
        }
        if (!connection.enabled) {
          activity.add(403);
          send(res, 403, { error: `${title} is turned off. Turn it on.` });
          return;
        }
        try {
          const list = await loadItems(current);
          activity.add(200, list.length);
          send(res, 200, { [items]: list });
        } catch (error) {
          const message = error instanceof Error ? error.message : `${title} could not load ${items}.`;
          const failed = mustReconnect(message, title) ? 401 : 502;
          activity.add(failed);
          send(res, failed, { error: message });
        }
        return;
      }

      if (route === `POST /api/${name}/connection/disconnect`) {
        auth.reset();
        send(res, 200, { [name]: status(current) });
        return;
      }

      if (route === `POST /api/${name}/connection/enabled`) {
        let enabled: unknown;
        try {
          enabled = (await readJson(req)).enabled;
        } catch {
          send(res, 400, { error: "Invalid request body" });
          return;
        }
        if (typeof enabled !== "boolean" || (enabled && !connection.connected)) {
          send(res, 400, { error: `${title} must be connected before it can be turned on.` });
          return;
        }
        connection.enabled = enabled;
        send(res, 200, { [name]: status(current) });
        return;
      }

      // The source's own API routes (reading a thread, posting a comment, editing an issue) need it
      // connected and turned on, like the items list. Sign-in routes don't.
      if (url.pathname.startsWith(`/api/${name}/`)) {
        if (!connection.connected) {
          send(res, 401, { error: `${title} is not connected. Connect ${title}.` });
          return;
        }
        if (!connection.enabled) {
          send(res, 403, { error: `${title} is turned off. Turn it on.` });
          return;
        }
      }

      if (!(await routes(req, res, url, current))) send(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) send(res, 500, { error: error instanceof Error ? error.message : "Internal server error" });
    }
  });

  // Caddy runs in the same container and proxies to localhost, so loopback is
  // enough. Set HOST to listen somewhere else.
  const host = process.env.HOST ?? "127.0.0.1";
  server.listen(port, host, () => {
    console.log(`${title} backend listening on http://${host}:${(server.address() as AddressInfo).port}`);
  });
  return server;
}
