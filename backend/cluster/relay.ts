// How the boards reach each other and the gateway without Tailscale and without port forwarding: each board
// keeps one outbound WebSocket to a hub on orsat, through the app's public address (Cloudflare on 443, then
// Caddy), and the hub carries every TCP connection between them. A board needs nothing but outbound HTTPS,
// which campus and home networks allow; no tun device, no extra privileges, no DNS names.
//
//   node relay.ts agent   on a board, next to node.ts (join.sh). It listens on 127.0.0.1:4180 as an HTTP
//                         CONNECT proxy. node.ts runs with NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:4180,
//                         so its fetch("http://q-bo:4101/...") becomes CONNECT q-bo:4101, which this agent sends
//                         to the hub, which passes it to q-bo's agent, which connects to q-bo's own 127.0.0.1:4101.
//   node relay.ts hub     on orsat, next to the gateway (deploy/start.sh). It accepts the agents' WebSockets,
//                         carries each connection to the named node, and connects q-orsat:4100 (the services)
//                         to its own 127.0.0.1, so the services check passes unchanged. The gateway reaches the
//                         boards through the same kind of proxy on 127.0.0.1:4180.
// Either proxy connects any host that is not a node (an HTTPS API, the app's join URL) directly, since Node
// sends HTTPS through HTTP_PROXY as well.
//
// A node id is a key in the hub's table, not a hostname. RELAY_KEY, the cluster's shared secret, is checked
// when a WebSocket opens; without it nobody reaches a node's routes. Only a node's port (4101) and the hub's
// services port (4100) can be reached. Every connection of a node shares its one WebSocket, with no flow
// control beyond TCP's: right for Raft's small messages and the occasional snapshot of the queue.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

const BEAT_MS = 5_000;
// A link that has carried nothing, not even a beat, for this long is given up: a hub or board that vanished
// (power cut, NAT mapping dropped) never sends a close.
const DEAD_MS = 15_000;
// PING carries the hub's clock and the agent sends it back as PONG, so the hub knows each link's round trip.
// An agent from before PING ignores it (any frame keeps a link alive), and its round trip stays unknown.
const OPEN = 1, OPENED = 2, DATA = 3, END = 4, RESET = 5, BEAT = 6, PING = 7, PONG = 8;
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
export const ID_PATTERN = /^q-[a-z0-9-]{1,40}$/;

type Options = {
  key: string;
  // The ports a node may be reached on, and the ports of the hub's own machine (the services).
  nodePorts?: number[];
  hubPorts?: number[];
  // Where the CONNECT proxy for the local process listens; 0 picks a free port.
  proxyPort?: number;
  // The local port a stream for a port connects to. The same port on a board or orsat; tests map it.
  local?: (port: number) => number;
};

const frame = (type: number, id: number, body: Buffer = Buffer.alloc(0)) => {
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = type;
  out.writeUInt32BE(id, 1);
  body.copy(out, 5);
  return out;
};

type Endpoint = {
  id: number;
  onOpened: () => void;
  onData: (data: Buffer) => void;
  onEnd: () => void;
  onReset: () => void;
  opened: () => void;
  write: (data: Buffer) => void;
  end: () => void;
  reset: () => void;
  done: () => void;
};

// One WebSocket's streams, each an endpoint whose handlers its owner sets.
class Link {
  next: number;
  streams = new Map<number, Endpoint>();
  seen = Date.now();
  // When the WebSocket opened, and the last round trip a PING measured (hub side only).
  since = Date.now();
  rttMs: number | null = null;
  onOpen: (ep: Endpoint, to: { to: string; port: number }) => void = () => {};
  send: (data: Buffer) => void;
  constructor(send: (data: Buffer) => void, first: number) {
    this.send = send;
    this.next = first; // agents open odd ids and the hub even ones, so the two never collide
  }
  endpoint(id: number): Endpoint {
    const ep: Endpoint = {
      id,
      onOpened() {}, onData() {}, onEnd() {}, onReset() {},
      opened: () => this.send(frame(OPENED, id)),
      write: (data) => this.send(frame(DATA, id, data)),
      end: () => this.send(frame(END, id)),
      reset: () => { this.streams.delete(id); this.send(frame(RESET, id)); },
      done: () => this.streams.delete(id),
    };
    this.streams.set(id, ep);
    return ep;
  }
  open(to: string, port: number): Endpoint {
    const id = this.next;
    this.next = (this.next + 2) % 0xfffffffe;
    const ep = this.endpoint(id);
    this.send(frame(OPEN, id, Buffer.from(JSON.stringify({ to, port }))));
    return ep;
  }
  receive(message: Buffer) {
    this.seen = Date.now();
    const type = message[0];
    const id = message.readUInt32BE(1);
    const body = message.subarray(5);
    if (type === BEAT) return;
    if (type === PING) return void this.send(frame(PONG, id, body));
    if (type === PONG) {
      if (body.length === 8) this.rttMs = Math.max(0, Math.round(Date.now() - body.readDoubleBE(0)));
      return;
    }
    if (type === OPEN) {
      let target: { to: string; port: number };
      try {
        target = JSON.parse(body.toString());
      } catch {
        return void this.send(frame(RESET, id));
      }
      return this.onOpen(this.endpoint(id), target);
    }
    const ep = this.streams.get(id);
    if (!ep) return void (type === DATA && this.send(frame(RESET, id)));
    if (type === OPENED) ep.onOpened();
    else if (type === DATA) ep.onData(body);
    else if (type === END) ep.onEnd();
    else if (type === RESET) { this.streams.delete(id); ep.onReset(); }
  }
  ping() {
    const at = Buffer.alloc(8);
    at.writeDoubleBE(Date.now());
    this.send(frame(PING, 0, at));
  }
  close() {
    for (const ep of this.streams.values()) ep.onReset();
    this.streams.clear();
  }
}

// A local TCP socket on one side, a stream on the other.
function joinSocket(socket: Socket | Duplex, ep: Endpoint) {
  if ("setNoDelay" in socket) socket.setNoDelay(true);
  let ended = 0;
  const finish = () => ++ended === 2 && ep.done();
  socket.on("data", (data: Buffer) => ep.write(data));
  socket.on("end", () => { ep.end(); finish(); });
  socket.on("error", () => ep.reset());
  ep.onData = (data) => socket.write(data);
  ep.onEnd = () => { socket.end(); finish(); };
  ep.onReset = () => socket.destroy();
}

// Two streams on two links (on the hub).
function joinStreams(a: Endpoint, b: Endpoint) {
  for (const [x, y] of [[a, b], [b, a]]) {
    x.onData = (data) => y.write(data);
    x.onEnd = () => { y.end(); x.done(); };
    x.onReset = () => y.reset();
  }
}

// A stream to a port on this machine.
function connectLocal(port: number, ep: Endpoint) {
  const socket = connect(port, "127.0.0.1", () => { ep.opened(); joinSocket(socket, ep); });
  // The other side may give up before this connects.
  ep.onReset = () => socket.destroy();
  socket.on("error", () => ep.reset());
}

// An HTTP CONNECT proxy for the local process (node.ts, or the gateway). A node (q-name) is reached through
// open(to, port), which returns a stream or null. Any other host is connected to directly: with only HTTP_PROXY
// set, Node sends HTTPS through it too, and the gateway's model and Model Armor calls and a board's join request
// must still reach the internet. The proxy listens on loopback, so only the process beside it can use it.
function proxy(port: number, open: (to: string, port: number) => Endpoint | null): Promise<Server> {
  const server = createServer((_req, res) => res.writeHead(405).end("CONNECT only\n"));
  server.on("connect", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const target = req.url ?? "";
    const at = target.lastIndexOf(":");
    const host = at > 0 ? target.slice(0, at).replace(/^\[(.*)\]$/, "$1") : "";
    const to = Number(target.slice(at + 1));
    socket.on("error", () => {});
    if (host && !ID_PATTERN.test(host)) return direct(host, to, socket, head);
    const ep = host ? open(host, to) : null;
    if (!ep) return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    // Waiting for the far side to connect; if the client leaves first, drop the stream so the far side's
    // connection closes too, and ignore an OPENED that arrives late.
    // (A client that hangs up shows as end, not close: the server keeps its half of the socket open.)
    let waiting = true;
    const cancel = () => {
      if (!waiting) return;
      waiting = false;
      ep.reset();
      socket.destroy();
    };
    socket.once("end", cancel);
    socket.once("close", cancel);
    if (socket.destroyed || socket.readableEnded) cancel();
    ep.onReset = () => { waiting = false; socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); };
    ep.onOpened = () => {
      if (!waiting) return;
      waiting = false;
      socket.off("end", cancel);
      socket.off("close", cancel);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      joinSocket(socket, ep);
      if (head.length) ep.write(head);
    };
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

// A tunnel to a host outside the cluster, straight from this machine.
function direct(host: string, port: number, socket: Duplex, head: Buffer) {
  let open = false;
  const out = connect(port, host, () => {
    open = true;
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) out.write(head);
    out.pipe(socket);
    socket.pipe(out);
  });
  out.on("error", () => (open ? socket.destroy() : socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")));
  out.on("close", () => socket.destroy());
  socket.on("close", () => out.destroy());
}

function sameKey(given: string, key: string) {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(key).digest();
  return key.length > 0 && timingSafeEqual(a, b);
}

// The server side of RFC 6455, enough for one binary stream: binary frames (fragmented or not), ping, pong, close.
function acceptWebSocket(req: IncomingMessage, socket: Duplex, onMessage: (data: Buffer) => void, onClose: () => void) {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  if ("setNoDelay" in socket) (socket as Socket).setNoDelay(true);
  const send = (payload: Buffer, opcode = 0x2) => {
    const n = payload.length;
    const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    head[0] = 0x80 | opcode;
    if (n < 126) head[1] = n;
    else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
  };
  let buffer: Buffer = Buffer.alloc(0);
  let parts: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    for (;;) {
      if (buffer.length < 2) return;
      const fin = buffer[0] & 0x80;
      const opcode = buffer[0] & 0x0f;
      const masked = buffer[1] & 0x80;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      const maskAt = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked) for (let i = 0; i < length; i++) payload[i] ^= buffer[maskAt + (i & 3)];
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x8) { send(Buffer.alloc(0), 0x8); socket.end(); return; }
      if (opcode === 0x9) { send(payload, 0xa); continue; }
      if (opcode === 0xa) continue;
      parts.push(payload);
      if (fin) { onMessage(parts.length === 1 ? parts[0] : Buffer.concat(parts)); parts = []; }
    }
  });
  socket.on("close", onClose);
  socket.on("error", () => socket.destroy());
  return { send, close: () => socket.destroy() };
}

// What the hub knows about each connected node's link: when it connected, how long since anything came over
// it (a beat at least every 5 s), and its last measured round trip, hub to board and back, through Caddy and
// Cloudflare (board to board is about the two boards' round trips added).
export type LinkInfo = { since: number; lastBeatAgeMs: number; rttMs: number | null };
export type Hub = { port: number; proxyPort: number; nodes: () => string[]; links: () => Record<string, LinkInfo>; close: () => Promise<void> };

// self is the hub machine's own name (q-orsat): q-orsat on a services port is this machine. A board may
// still run as q-orsat (the fifth board, from when it was bridged under that name); it is reached on the node port.
export async function startHub(options: Options & { self?: string; port?: number; host?: string }): Promise<Hub> {
  const self = options.self ?? "q-orsat";
  const nodePorts = options.nodePorts ?? [4101];
  const hubPorts = options.hubPorts ?? [4100];
  const local = options.local ?? ((port: number) => port);
  const links = new Map<string, Link & { ws: { close: () => void } }>();

  // A stream from `from` to `to`:`port`: wires the asking endpoint, or returns false.
  const route = (from: string, to: string, port: number, ep: Endpoint) => {
    if ((to === self || to === "127.0.0.1" || to === "localhost") && hubPorts.includes(port)) {
      connectLocal(local(port), ep);
      return true;
    }
    const target = links.get(to);
    if (!target || !nodePorts.includes(port) || to === from) return false;
    const far = target.open(to, port);
    joinStreams(ep, far);
    far.onOpened = () => ep.opened();
    return true;
  };

  const linkInfo = () =>
    Object.fromEntries([...links.keys()].sort().map((id) => {
      const link = links.get(id)!;
      return [id, { since: link.since, lastBeatAgeMs: Math.max(0, Date.now() - link.seen), rttMs: link.rttMs }];
    }));
  // The gateway reads this for the Cluster page (server.ts, RELAY_STATUS_URL); it listens on loopback only.
  const server = createServer((req, res) => {
    if (req.url === "/status") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ nodes: [...links.keys()].sort(), links: linkInfo() }));
    res.writeHead(404).end();
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const url = new URL(req.url ?? "/", "http://hub");
    const id = url.searchParams.get("id") ?? "";
    const given = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (url.pathname.replace(/\/$/, "").split("/").pop() !== "relay" || !ID_PATTERN.test(id) || !sameKey(given, options.key) || !req.headers["sec-websocket-key"]) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const old = links.get(id);
    const ws = acceptWebSocket(req, socket, (message) => link.receive(message), () => {
      link.close();
      if (links.get(id) === link) links.delete(id);
      log(`hub: ${id} left`);
    });
    const link = Object.assign(new Link((data) => ws.send(data), 2), { ws });
    link.onOpen = (ep, { to, port }) => {
      if (!route(id, String(to), Number(port), ep)) ep.reset();
    };
    links.set(id, link);
    old?.ws.close();
    link.ping();
    log(`hub: ${id} joined from ${req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? req.socket.remoteAddress}`);
  });
  // 4199, not 4190: fetch refuses 4190 (a blocked port in the Fetch standard), which would break checks run with it.
  await new Promise<void>((resolve) => server.listen(options.port ?? 4199, options.host ?? "127.0.0.1", resolve));

  const beat = setInterval(() => {
    for (const [id, link] of links) {
      if (Date.now() - link.seen > DEAD_MS) { log(`hub: ${id} silent, dropped`); link.ws.close(); continue; }
      link.ping();
    }
  }, BEAT_MS);

  // The gateway on this machine reaches the boards through this proxy.
  const proxyServer = await proxy(options.proxyPort ?? 4180, (to, port) => {
    const target = links.get(to);
    return target && nodePorts.includes(port) ? target.open(to, port) : null;
  });
  log(`hub ${self} on ${options.host ?? "127.0.0.1"}:${(server.address() as { port: number }).port}, proxy on 127.0.0.1:${(proxyServer.address() as { port: number }).port}`);

  return {
    port: (server.address() as { port: number }).port,
    proxyPort: (proxyServer.address() as { port: number }).port,
    nodes: () => [...links.keys()].sort(),
    links: linkInfo,
    close: async () => {
      clearInterval(beat);
      for (const link of links.values()) link.ws.close();
      server.closeAllConnections();
      await Promise.all([server, proxyServer].map((s) => new Promise((resolve) => s.close(resolve))));
    },
  };
}

export type Agent = { proxyPort: number; connected: () => boolean; close: () => Promise<void> };

// Node's WebSocket client takes headers as a second argument, which the DOM type leaves out.
const Client = WebSocket as unknown as new (url: URL, init: { headers: Record<string, string> }) => WebSocket;

export async function startAgent(options: Options & { id: string; url: string }): Promise<Agent> {
  const nodePorts = options.nodePorts ?? [4101];
  const local = options.local ?? ((port: number) => port);
  const url = new URL(options.url);
  url.searchParams.set("id", options.id);
  let link: Link | null = null;
  let wait = 500;
  let closed = false;
  let current: { drop: (why: string) => void } | null = null;
  let retry: NodeJS.Timeout | undefined;

  const dial = () => {
    if (closed) return;
    const ws = new Client(url, { headers: { authorization: `Bearer ${options.key}` } });
    ws.binaryType = "arraybuffer";
    const mine = new Link((data) => ws.readyState === 1 && ws.send(data), 1);
    let beat: NodeJS.Timeout | undefined;
    let dropped = false;
    // Once only, whichever comes first: the socket closing, the hub going silent, or no answer at all.
    const drop = (why: string) => {
      if (dropped) return;
      dropped = true;
      clearInterval(beat);
      clearTimeout(noAnswer);
      if (link === mine) link = null;
      mine.close();
      try { ws.close(); } catch {}
      if (closed) return;
      log(`agent ${options.id}: ${why}, retrying in ${wait} ms`);
      retry = setTimeout(dial, wait);
      wait = Math.min(wait * 2, 5000);
    };
    current = { drop };
    const noAnswer = setTimeout(() => ws.readyState !== 1 && drop("no answer"), DEAD_MS);
    ws.onopen = () => {
      clearTimeout(noAnswer);
      link = mine;
      wait = 500;
      mine.seen = Date.now();
      log(`agent ${options.id}: connected to ${url.host}`);
      beat = setInterval(() => {
        if (Date.now() - mine.seen > DEAD_MS) return drop("hub silent");
        mine.send(frame(BEAT, 0));
      }, BEAT_MS);
    };
    ws.onmessage = (event) => { if (!dropped) mine.receive(Buffer.from(event.data as ArrayBuffer)); };
    ws.onclose = () => drop("disconnected");
    ws.onerror = () => {};
    // Another node asks for this one's port: connect to it here.
    mine.onOpen = (ep, { port }) => {
      if (!nodePorts.includes(Number(port))) return ep.reset();
      connectLocal(local(Number(port)), ep);
    };
  };
  dial();
  const proxyServer = await proxy(options.proxyPort ?? 4180, (to, port) => (link ? link.open(to, port) : null));

  return {
    proxyPort: (proxyServer.address() as { port: number }).port,
    connected: () => link !== null,
    close: async () => {
      closed = true;
      clearTimeout(retry);
      current?.drop("closed");
      proxyServer.closeAllConnections();
      await new Promise((resolve) => proxyServer.close(resolve));
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const env = process.env;
  const ports = (text: string | undefined, fallback: number[]) => (text ? text.split(",").map(Number) : fallback);
  const shared = {
    key: env.RELAY_KEY ?? "",
    nodePorts: ports(env.RELAY_NODE_PORTS, [4101]),
    hubPorts: ports(env.RELAY_HUB_PORTS, [4100]),
    proxyPort: Number(env.RELAY_PROXY_PORT ?? 4180),
  };
  const mode = process.argv[2];
  if (!shared.key || (mode !== "hub" && mode !== "agent") || (mode === "agent" && (!env.NODE_ID || !env.RELAY_URL))) {
    console.error("Usage: RELAY_KEY=<cluster key> [RELAY_PORT=4199] node relay.ts hub\n   or: RELAY_KEY=<cluster key> NODE_ID=q-name RELAY_URL=wss://<app>/relay node relay.ts agent");
    process.exit(1);
  }
  if (mode === "hub") await startHub({ ...shared, self: env.RELAY_ID ?? "q-orsat", port: Number(env.RELAY_PORT ?? 4199), host: env.RELAY_HOST ?? "127.0.0.1" });
  else await startAgent({ ...shared, id: env.NODE_ID!, url: env.RELAY_URL! });
}
