import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { after, afterEach, test } from "node:test";
import { createNotionServer } from "./server.ts";

const dataDir = mkdtempSync(join(tmpdir(), "snapdragons-notion-"));
process.env.DATA_DIR = dataDir;
let cookie = "";
async function fetch(input: string | URL | Request, init: RequestInit = {}) {
  const response = await globalThis.fetch(input, { ...init, headers: { ...init.headers, cookie } });
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return response;
}
const servers = new Set<Server>();
async function startServer(fetchImpl: typeof fetch = async () => { throw new Error("Unexpected Notion request"); }) {
  const server = createNotionServer({ port: 0, clientId: "client", clientSecret: "secret", appUrl: "http://localhost:5173/snapdragons", fetch: fetchImpl });
  servers.add(server); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await Promise.all([...servers].map((server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
  servers.clear(); cookie = "";
});
after(() => rmSync(dataDir, { recursive: true, force: true }));

test("redirects Notion OAuth start to authorization with a state", async () => {
  const base = await startServer();
  const response = await fetch(base + "/auth/notion/start", { redirect: "manual" });
  const location = new URL(response.headers.get("location")!);
  assert.equal(location.origin + location.pathname, "https://api.notion.com/v1/oauth/authorize");
  assert.ok(location.searchParams.get("state"));
  assert.equal(location.searchParams.get("client_id"), "client");
});

test("returns shared page content only from the page content route", async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/oauth/token") return Response.json({ access_token: "token", refresh_token: "refresh", workspace_id: "w1", workspace_name: "Research" });
    if (url.pathname === "/v1/search") return Response.json({ results: [{ object: "page", id: "p1", url: "https://notion.so/p1", last_edited_time: "2026-01-01", properties: { title: { type: "title", title: [{ plain_text: "Notes" }] } } }] });
    if (url.pathname === "/v1/blocks/p1/children") return Response.json({ results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Private page text" }] } }] });
    throw new Error(`Unexpected Notion request: ${url}`);
  };
  const base = await startServer(fetchImpl);
  const start = await fetch(base + "/auth/notion/start", { redirect: "manual" });
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  await fetch(base + `/auth/notion/callback?state=${state}&code=test`, { redirect: "manual" });
  const listing = await (await fetch(base + "/api/notion/pages")).json() as { pages: Array<Record<string, unknown>> };
  assert.equal(listing.pages[0].title, "Notes");
  assert.equal(JSON.stringify(listing).includes("Private page text"), false);
  const content = await (await fetch(base + "/api/notion/pages/p1/content")).json() as { content: string };
  assert.equal(content.content, "Private page text");
});
