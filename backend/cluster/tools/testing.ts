import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after } from "node:test";
import { fetchAs, runTool } from "../agentTools.ts";
import type { Json } from "../plan.ts";

// For the tool tests. Each tool runs for real against a stand-in source backend that records what it
// was sent and answers as the real one does. Only the source backends are fake.

export const SID = "ab".repeat(32);
export const APP = "http://app.test";

export type Seen = { method: string; path: string; cookie?: string; origin?: string; type?: string; body: string };
// What the stand-in answers one request with. A string body is sent as it is, not as JSON.
export type Answer = { status: number; body: unknown };

// Every stand-in a test file starts is closed when that file's tests are done.
export const servers: Array<ReturnType<typeof createServer>> = [];
after(() => servers.forEach((server) => server.close()));

// A source backend that answers each request with what answer gives for it, for a tool that makes
// more than one call.
export async function fakeSourceWith(answer: (request: Seen) => Answer) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const request: Seen = { method: req.method!, path: req.url!, cookie: req.headers.cookie, origin: req.headers.origin, type: req.headers["content-type"], body: text };
    seen.push(request);
    const { status, body } = answer(request);
    res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/html" : "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, ctx: { fetchSource: fetchAs(SID, () => url, APP) } };
}

// A source backend that answers every request with status and body.
export const fakeSource = (status: number, body: unknown) => fakeSourceWith(() => ({ status, body }));

// Runs one tool against a stand-in that answers with status and body: what the model is shown, and
// what the source was sent.
export async function run(name: string, args: Record<string, Json>, status: number, body: unknown) {
  const source = await fakeSource(status, body);
  return { ...(await runTool(name, args, source.ctx)), seen: source.seen };
}
