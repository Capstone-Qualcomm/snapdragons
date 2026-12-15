// The relay on one machine: a hub and agents in this process, a node's fetch in a child process that goes
// through its agent's proxy the way node.ts does on a board (NODE_USE_ENV_PROXY=1, HTTP_PROXY).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startAgent, startHub, type Agent, type Hub } from "./relay.ts";

const key = randomBytes(16).toString("hex");
const cleanup: Array<() => Promise<unknown> | void> = [];
const servers: Record<string, Server> = {};
after(async () => {
  for (const close of cleanup.reverse()) await close();
});

// A stand-in for a node (or the services): answers every request with its name and the path.
async function serve(name: string): Promise<number> {
  const server: Server = createServer((req, res) => {
    let length = 0;
    req.on("data", (chunk: Buffer) => (length += chunk.length));
    req.on("end", () => res.end(JSON.stringify({ name, path: req.url, from: req.socket.remoteAddress, ...(length ? { length } : {}) })));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers[name] = server;
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as { port: number }).port;
}

// What node.ts does: a plain fetch, with the proxy taken from the environment.
function fetchThrough(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  const script = `fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(5000) }).then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.text() })), (e) => console.log(JSON.stringify({ status: 0, body: String(e.cause?.message ?? e.message) })))`;
  return new Promise((resolve, reject) =>
    execFile(process.execPath, ["-e", script], { env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "" } }, (error, stdout) =>
      error ? reject(error) : resolve(JSON.parse(stdout.trim())),
    ),
  );
}

async function until(check: () => boolean, what: string, ms = 10_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) if (check()) return;
  throw new Error(`Timed out waiting until ${what}.`);
}

let hub: Hub;
const agents: Record<string, Agent> = {};
const nodes: Record<string, number> = {};
let services: number;
let hubPort = 0;

async function hubUp() {
  hub = await startHub({ key, port: hubPort, proxyPort: 0, local: (port) => (port === 4100 ? services : port) });
  hubPort = hub.port;
}

async function agentUp(id: string, agentKey = key) {
  nodes[id] = await serve(id);
  agents[id] = await startAgent({ id, key: agentKey, url: `ws://127.0.0.1:${hubPort}/snapdragons/relay`, proxyPort: 0, local: (port) => (port === 4101 ? nodes[id] : port) });
  cleanup.push(() => agents[id].close());
}

test("boards reach each other and the services by name, through the hub only", async () => {
  services = await serve("services");
  await hubUp();
  cleanup.push(() => hub.close());
  await agentUp("q-ann");
  await agentUp("q-bo");
  await until(() => hub.nodes().length === 2, "both agents are on the hub");

  const toBo = await fetchThrough(agents["q-ann"].proxyPort, "http://q-bo:4101/status");
  assert.equal(toBo.status, 200);
  assert.deepEqual(JSON.parse(toBo.body), { name: "q-bo", path: "/status", from: "127.0.0.1" });

  // The services answer only loopback and tailnet addresses; through the hub a board arrives on loopback.
  const toServices = await fetchThrough(agents["q-bo"].proxyPort, "http://q-orsat:4100/mail/inbox");
  assert.deepEqual(JSON.parse(toServices.body), { name: "services", path: "/mail/inbox", from: "127.0.0.1" });

  // The gateway on the hub's machine reaches a board through the hub's own proxy.
  const fromGateway = await fetchThrough(hub.proxyPort, "http://q-ann:4101/state");
  assert.equal(JSON.parse(fromGateway.body).name, "q-ann");

  // A body larger than one WebSocket frame comes through whole.
  const big = "x".repeat(300_000);
  const echoed = await new Promise<string>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: agents["q-ann"].proxyPort, method: "CONNECT", path: "q-bo:4101" });
    req.on("connect", (_res, socket) => {
      socket.write(`POST /big HTTP/1.1\r\nHost: q-bo\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n${big}`);
      let text = "";
      socket.on("data", (chunk) => (text += chunk));
      socket.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end();
  });
  assert.match(echoed, /^HTTP\/1\.1 200/);
  assert.equal(JSON.parse(echoed.slice(echoed.indexOf("\r\n\r\n") + 4)).length, big.length);
});

test("the hub's status lists each connected node with when it connected, when it last heard from it, and its round trip", async () => {
  await until(() => ["q-ann", "q-bo"].every((id) => hub.links()[id]?.rttMs != null), "both round trips are measured");
  const status = (await (await fetch(`http://127.0.0.1:${hub.port}/status`)).json()) as { nodes: string[]; links: ReturnType<Hub["links"]> };
  assert.deepEqual(status.nodes, ["q-ann", "q-bo"]);
  assert.deepEqual(Object.keys(status.links), ["q-ann", "q-bo"]);
  for (const id of ["q-ann", "q-bo"]) {
    const link = status.links[id];
    assert.ok(link.since <= Date.now() && link.since > Date.now() - 60_000);
    assert.ok(link.lastBeatAgeMs >= 0 && link.lastBeatAgeMs < 15_000);
    assert.ok(link.rttMs! >= 0 && link.rttMs! < 1000, `round trip ${link.rttMs} ms on loopback`);
  }
});

test("only a node's port and the services port can be reached, and only nodes that are connected", async () => {
  assert.equal((await fetchThrough(agents["q-ann"].proxyPort, "http://q-bo:22/")).status, 0);
  assert.equal((await fetchThrough(agents["q-ann"].proxyPort, "http://q-orsat:3003/api/cluster/state")).status, 0);
  assert.equal((await fetchThrough(agents["q-ann"].proxyPort, "http://q-nobody:4101/status")).status, 0);
  assert.equal((await fetchThrough(hub.proxyPort, "http://q-orsat:4100/mail/inbox")).status, 0);
});

test("a host that is not a node is reached directly, so HTTPS calls that Node sends through the proxy still work", async () => {
  const outside = await serve("outside");
  for (const proxyPort of [agents["q-ann"].proxyPort, hub.proxyPort]) {
    const answer = await fetchThrough(proxyPort, `http://127.0.0.1:${outside}/v1/models`);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), { name: "outside", path: "/v1/models", from: "127.0.0.1" });
  }
  // Nothing listens there: the client is told the tunnel failed.
  assert.equal((await fetchThrough(agents["q-ann"].proxyPort, "http://127.0.0.1:1/")).status, 0);
});

test("a client that leaves before its tunnel opens leaves no connection behind on the far board", async () => {
  const open = () => new Promise<number>((resolve) => servers["q-bo"].getConnections((_e, n) => resolve(n)));
  const before = await open();
  for (let i = 0; i < 5; i++) {
    const client = connect(agents["q-ann"].proxyPort, "127.0.0.1", () => {
      client.write("CONNECT q-bo:4101 HTTP/1.1\r\nHost: q-bo:4101\r\n\r\n");
      client.destroy();
    });
    client.on("error", () => {});
  }
  await sleep(1000);
  assert.equal(await open(), before);
});

test("an agent with the wrong key is refused and never reachable", async () => {
  await agentUp("q-eve", "not-the-key");
  await sleep(1000);
  assert.ok(!hub.nodes().includes("q-eve"));
  assert.equal(agents["q-eve"].connected(), false);
  assert.equal((await fetchThrough(agents["q-ann"].proxyPort, "http://q-eve:4101/status")).status, 0);
  await agents["q-eve"].close();
});

test("a board still named q-orsat (the fifth board) is reached on the node port; q-orsat's services stay the hub's", async () => {
  await agentUp("q-orsat");
  await until(() => hub.nodes().includes("q-orsat"), "q-orsat's agent is on the hub");
  assert.equal(JSON.parse((await fetchThrough(agents["q-ann"].proxyPort, "http://q-orsat:4101/status")).body).name, "q-orsat");
  assert.equal(JSON.parse((await fetchThrough(agents["q-ann"].proxyPort, "http://q-orsat:4100/hiring/role")).body).name, "services");
  assert.equal(JSON.parse((await fetchThrough(agents["q-orsat"].proxyPort, "http://q-orsat:4100/hiring/role")).body).name, "services");
  assert.equal(JSON.parse((await fetchThrough(hub.proxyPort, "http://q-orsat:4101/status")).body).name, "q-orsat");
});

test("when the hub restarts, the agents connect again on their own", async () => {
  await hub.close();
  await until(() => !agents["q-ann"].connected(), "the agent notices the hub is gone");
  assert.equal((await fetchThrough(agents["q-ann"].proxyPort, "http://q-bo:4101/status")).status, 0);
  await hubUp();
  cleanup.push(() => hub.close());
  await until(() => ["q-ann", "q-bo"].every((id) => hub.nodes().includes(id)), "the agents are back on the hub", 15_000);
  assert.equal(JSON.parse((await fetchThrough(agents["q-ann"].proxyPort, "http://q-bo:4101/status")).body).name, "q-bo");
});
