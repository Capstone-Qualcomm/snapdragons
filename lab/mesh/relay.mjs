// Cluster traffic over one outbound WebSocket per node, relayed by a hub on orsat. No overlay network,
// no tun device, no extra privileges: a board only opens an outbound connection to the hub's public
// address (through Cloudflare on 443 in production; plain ws:// in the lab).
//
//   node relay.mjs agent   on a board, next to node.ts. It listens on 127.0.0.1:RELAY_PROXY_PORT as an
//                          HTTP CONNECT proxy; node.ts runs with NODE_USE_ENV_PROXY=1 and
//                          HTTP_PROXY=http://127.0.0.1:4180, so its fetch("http://q-bo:4101/...") becomes
//                          CONNECT q-bo:4101, carried to q-bo's agent, which connects to its own 127.0.0.1:4101.
//   node relay.mjs hub     on orsat. It accepts the agents' WebSockets at /relay, routes each stream to the
//                          named node, and connects streams for RELAY_ID (q-orsat) to its own 127.0.0.1, so
//                          the services check (loopback or 100.64.0.0/10) passes unchanged. It also listens
//                          as a CONNECT proxy on 127.0.0.1:RELAY_PROXY_PORT for the gateway on the same machine.
//
// A node id is a key in the hub's table, not a hostname: no DNS. RELAY_KEY is the shared cluster secret,
// checked when a WebSocket opens. Agents may only reach a node's NODE_PORT and orsat's services port.
// Lab code: no flow control beyond TCP's own, and one WebSocket carries every stream of a node.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";

const env = process.env;
const KEY = env.RELAY_KEY ?? "";
const PROXY_PORT = Number(env.RELAY_PROXY_PORT ?? 4180);
const NODE_PORTS = (env.RELAY_NODE_PORTS ?? "4101").split(",").map(Number);
const HUB_PORTS = (env.RELAY_HUB_PORTS ?? "4100").split(",").map(Number);
const BEAT_MS = 5_000;
const DEAD_MS = 15_000;
const [OPEN, OPENED, DATA, END, RESET, BEAT] = [1, 2, 3, 4, 5, 6];
const log = (...args) => console.log(new Date().toISOString(), ...args);

const frame = (type, id, body = Buffer.alloc(0)) => {
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = type;
  out.writeUInt32BE(id, 1);
  body.copy(out, 5);
  return out;
};

// One WebSocket's streams. Each stream is an endpoint whose handlers the owner sets.
class Link {
  constructor(name, send, first) {
    this.name = name;
    this.send = send;
    this.next = first; // agents open odd ids, the hub even, so the two never collide
    this.streams = new Map();
    this.seen = Date.now();
    this.onOpen = () => {};
  }
  endpoint(id) {
    const link = this;
    const ep = {
      id,
      onOpened() {}, onData() {}, onEnd() {}, onReset() {},
      opened: () => link.send(frame(OPENED, id)),
      write: (data) => link.send(frame(DATA, id, data)),
      end: () => link.send(frame(END, id)),
      reset: () => { link.streams.delete(id); link.send(frame(RESET, id)); },
      done: () => link.streams.delete(id),
    };
    this.streams.set(id, ep);
    return ep;
  }
  open(to, port, from) {
    const id = this.next;
    this.next = (this.next + 2) % 0xfffffffe;
    const ep = this.endpoint(id);
    this.send(frame(OPEN, id, Buffer.from(JSON.stringify({ to, port, from }))));
    return ep;
  }
  receive(message) {
    this.seen = Date.now();
    const type = message[0];
    const id = message.readUInt32BE(1);
    const body = message.subarray(5);
    if (type === BEAT) return;
    if (type === OPEN) return this.onOpen(this.endpoint(id), JSON.parse(body.toString()));
    const ep = this.streams.get(id);
    if (!ep) return void (type === DATA && this.send(frame(RESET, id)));
    if (type === OPENED) ep.onOpened();
    else if (type === DATA) ep.onData(body);
    else if (type === END) ep.onEnd();
    else if (type === RESET) { this.streams.delete(id); ep.onReset(); }
  }
  close() {
    for (const ep of this.streams.values()) ep.onReset();
    this.streams.clear();
  }
}

// A local TCP socket on one side, a stream on the other.
function joinSocket(socket, ep) {
  socket.setNoDelay(true);
  let ended = 0;
  const finish = () => ++ended === 2 && ep.done();
  socket.on("data", (data) => ep.write(data));
  socket.on("end", () => { ep.end(); finish(); });
  socket.on("error", () => ep.reset());
  ep.onData = (data) => socket.write(data);
  ep.onEnd = () => { socket.end(); finish(); };
  ep.onReset = () => socket.destroy();
}

// Two streams on two links (on the hub).
function joinStreams(a, b) {
  for (const [x, y] of [[a, b], [b, a]]) {
    x.onData = (data) => y.write(data);
    x.onEnd = () => { y.end(); x.done(); };
    x.onReset = () => y.reset();
  }
}

// A CONNECT proxy for the local process (node.ts or the gateway). open(to, port) returns a stream or null.
function proxy(open) {
  const server = createServer((_req, res) => res.writeHead(405).end("CONNECT only\n"));
  server.on("connect", (req, socket, head) => {
    const [to, portText] = (req.url ?? "").split(":");
    const ep = open(to, Number(portText));
    if (!ep) return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    socket.on("error", () => {});
    ep.onReset = () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    ep.onOpened = () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      joinSocket(socket, ep);
      if (head.length) ep.write(head);
    };
  });
  server.listen(PROXY_PORT, "127.0.0.1");
  return server;
}

function sameKey(given) {
  const a = createHash("sha256").update(String(given)).digest();
  const b = createHash("sha256").update(KEY).digest();
  return KEY.length > 0 && timingSafeEqual(a, b);
}

// The server side of RFC 6455, enough for one binary stream: unfragmented or fragmented binary frames,
// ping, pong and close.
function acceptWebSocket(req, socket, onMessage, onClose) {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const send = (payload, opcode = 0x2) => {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    if (n >= 126 && n < 65536) { head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(n, 2); }
    if (n >= 65536) { head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
  };
  let buffer = Buffer.alloc(0);
  let parts = [];
  socket.on("data", (chunk) => {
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

function hub() {
  const self = env.RELAY_ID ?? "q-orsat";
  const port = Number(env.RELAY_PORT ?? 8443);
  const links = new Map();

  const local = (port) => {
    if (!HUB_PORTS.includes(port)) return null;
    return (ep) => {
      const socket = connect(port, "127.0.0.1", () => { ep.opened(); joinSocket(socket, ep); });
      socket.on("error", () => ep.reset());
    };
  };
  // A stream asked for by `from` to `to`:`port`. Returns a function that wires the asking endpoint, or null.
  const route = (from, to, port) => {
    if (to === self || to === "127.0.0.1" || to === "localhost") return local(port);
    const target = links.get(to);
    if (!target || !NODE_PORTS.includes(port) || to === from) return null;
    return (ep) => {
      const far = target.open(to, port, from);
      joinStreams(ep, far);
      far.onOpened = () => ep.opened();
    };
  };

  const server = createServer((req, res) => {
    if (req.url === "/relay/status") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ nodes: [...links.keys()].sort() }));
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://hub");
    const id = url.searchParams.get("id") ?? "";
    const given = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (url.pathname.replace(/\/$/, "").split("/").pop() !== "relay" || !/^q-[a-z0-9-]{1,40}$/.test(id) || id === self || !sameKey(given) || !req.headers["sec-websocket-key"]) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const old = links.get(id);
    let link;
    const ws = acceptWebSocket(req, socket, (message) => link.receive(message), () => {
      link.close();
      if (links.get(id) === link) links.delete(id);
      log(`hub: ${id} left`);
    });
    link = new Link(id, (data) => ws.send(data), 2);
    link.ws = ws;
    link.onOpen = (ep, { to, port }) => {
      const wire = route(id, to, port);
      if (!wire) return ep.reset();
      wire(ep);
    };
    links.set(id, link);
    if (old) old.ws.close();
    log(`hub: ${id} joined from ${req.headers["x-forwarded-for"] ?? socket.remoteAddress}`);
  });
  server.listen(port, "0.0.0.0", () => log(`hub ${self} on :${port}, proxy on 127.0.0.1:${PROXY_PORT}`));

  setInterval(() => {
    for (const [id, link] of links) {
      if (Date.now() - link.seen > DEAD_MS) { log(`hub: ${id} silent, dropped`); link.ws.close(); continue; }
      link.send(frame(BEAT, 0));
    }
  }, BEAT_MS);

  // The gateway on this machine reaches boards through this proxy.
  proxy((to, port) => {
    const target = links.get(to);
    if (!target || !NODE_PORTS.includes(port)) return null;
    return target.open(to, port, self);
  });
}

function agent() {
  const id = env.NODE_ID;
  const url = new URL(env.RELAY_URL);
  url.searchParams.set("id", id);
  let link = null;
  let wait = 500;

  const dial = () => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${KEY}` } });
    ws.binaryType = "arraybuffer";
    const mine = new Link(id, (data) => ws.readyState === 1 && ws.send(data), 1);
    let beat;
    let dropped = false;
    // Once only, whichever comes first: the socket closing, or the hub going silent. A silent hub (orsat
    // gone, a NAT mapping dropped) never answers a close, so the link is given up without waiting for one.
    const drop = (why) => {
      if (dropped) return;
      dropped = true;
      clearInterval(beat);
      if (link === mine) link = null;
      mine.close();
      try { ws.close(); } catch {}
      log(`agent ${id}: ${why}, retrying in ${wait} ms`);
      setTimeout(dial, wait);
      wait = Math.min(wait * 2, 5000);
    };
    ws.onopen = () => {
      link = mine;
      wait = 500;
      mine.seen = Date.now();
      log(`agent ${id}: connected to ${url.host}`);
      beat = setInterval(() => {
        if (Date.now() - mine.seen > DEAD_MS) return drop("hub silent");
        mine.send(frame(BEAT, 0));
      }, BEAT_MS);
    };
    ws.onmessage = (event) => { if (!dropped) mine.receive(Buffer.from(event.data)); };
    ws.onclose = () => drop("disconnected");
    // A connection attempt that hangs (no answer at all) is abandoned too.
    setTimeout(() => link !== mine && !dropped && ws.readyState !== 1 && drop("no answer"), 15_000);
    ws.onerror = () => {};
    // Another node asks for this one's port: connect to it here.
    mine.onOpen = (ep, { port }) => {
      if (!NODE_PORTS.includes(port)) return ep.reset();
      const socket = connect(port, "127.0.0.1", () => { ep.opened(); joinSocket(socket, ep); });
      socket.on("error", () => ep.reset());
    };
  };
  dial();
  proxy((to, port) => (link ? link.open(to, port, id) : null));
}

if (process.argv[2] === "hub") hub();
else if (process.argv[2] === "agent") agent();
else {
  console.error("Usage: node relay.mjs hub|agent");
  process.exit(1);
}
