// The orsat stand-in's own services for the lab: the source backends the gateway reads (the same stubs as
// tests/integration/boards.test.ts) and a front door on :443 standing in for Cloudflare plus Caddy. It sends
// WebSocket upgrades for .../relay to the relay hub (:8443) and every other request to the gateway (:3003).
// Plain HTTP: the lab has no TLS. SID is the browser session the lab's refreshes are asked as.
import { createServer, request } from "node:http";
import { connect } from "node:net";

const SID = process.env.LAB_SID ?? "ab".repeat(32);
const lists = {
  3001: ["/api/jira/issues", "issues", [{ key: "QT1S-46" }, { key: "QT1S-10" }, { key: "QT1S-53" }]],
  3002: ["/api/slack/messages", "messages", [{ text: "Can you review my PR?" }, { text: "Demo is at 2" }]],
  3004: ["/api/github/issues", "issues", [{ title: "Snapshot the queue" }]],
  3005: ["/api/outlook/messages", "messages", null],
  3006: ["/api/teams/messages", "messages", [{ text: "Standup moved to 10" }]],
};
const asked = [];
for (const [port, [path, key, list]] of Object.entries(lists)) {
  createServer(async (req, res) => {
    const sid = req.headers.cookie?.match(/sid=([0-9a-f]{64})/)?.[1] ?? null;
    asked.push({ path: req.url, sid });
    // Slack takes 4 s, like reading every DM.
    if (port === "3002") await new Promise((resolve) => setTimeout(resolve, 4000));
    const ok = req.url === path && sid === SID && list;
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? { [key]: list } : { error: "Outlook is not connected. Connect Outlook." }));
  }).listen(Number(port), "127.0.0.1");
}
createServer((_req, res) => res.end(JSON.stringify(asked))).listen(3099, "0.0.0.0");

const front = createServer((req, res) =>
  req.pipe(
    request({ host: "127.0.0.1", port: 3003, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    }).on("error", () => res.writeHead(502).end()),
  ),
);
front.on("upgrade", (req, socket, head) => {
  if (!/\/relay(\?|$)/.test(req.url ?? "")) return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  const hub = connect(8443, "127.0.0.1", () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    lines.push(`X-Forwarded-For: ${socket.remoteAddress}`);
    hub.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length) hub.write(head);
    socket.pipe(hub).pipe(socket);
  });
  hub.on("error", () => socket.destroy());
  socket.on("error", () => hub.destroy());
});
front.listen(443, "0.0.0.0");
