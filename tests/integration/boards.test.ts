// The refresh on boards as they really run. Each board is the two containers join.sh starts on an Uno Q,
// the relay and the node: their images, commands, restart policies and every setting are read from
// join.sh itself, and they run the code the gateway hands boards at /api/cluster/code.tgz. The gateway
// runs in boards mode (CLUSTER_BOARDS) with the relay's hub next to it, as deploy/start.sh runs them, and
// the boards reach it, and each other, only through the hub. The internet is the one stand-in: a network
// outside 100.64.0.0/10 (so a board that reached the services directly would be refused) with about
// 200 ms a round trip. Pulling a board's power is docker kill. Needs Docker; run on its own:
// node --test tests/integration/boards.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const BOARDS = ["q-ann", "q-bo", "q-cy"];
const GATEWAY = "http://127.0.0.1:13003";
const APP = "http://localhost:5173";
const SID = "ab".repeat(32);
const PROJECT = "snapdragons-boards-test";
const work = mkdtempSync(join(tmpdir(), "boards-test-"));
const composeFile = join(work, "compose.yaml");
// This machine's own architecture. An Uno Q is arm64; the code is plain JavaScript, so x86 runs it the same.
const platform = `linux/${process.arch === "arm64" ? "arm64" : "amd64"}`;
// The cluster key the board's owner passes to join.sh, made up for this run.
const KEY = randomBytes(16).toString("hex");

// A service join.sh writes on a board ("relay" or "node"), with $ID, $APP and $RELAY as it fills them in:
// the app's address ($APP) is the gateway's Caddy, http://gateway:8080.
function boardService(id: string, name: "relay" | "node") {
  const script = readFileSync(join(ROOT, "backend/cluster/join.sh"), "utf8").replaceAll("\r\n", "\n");
  const services = script.split("cat > compose.yaml <<EOF")[1].split("\nEOF")[0].split("\nvolumes:")[0];
  const service = services.split(`\n  ${name}:\n`)[1].split(/\n {2}[a-z]+:\n/)[0];
  const field = (key: string) => service.match(new RegExp(`^ {4}${key}: (.+)$`, "m"))![1];
  const environment: Record<string, string> = Object.fromEntries(
    [...service.matchAll(/^ {6}([A-Z_]+): "?([^"\n]*?)"?$/gm)].map(([, key, value]) => [
      key,
      value.replace("$ID", id).replace("$APP", "http://gateway:8080").replace("$RELAY", "ws://gateway:8080/snapdragons/relay"),
    ]),
  );
  // join.sh keeps the key in relay.env (env_file).
  if (service.includes("env_file: relay.env")) environment.RELAY_KEY = KEY;
  // The real app address is https, which HTTP_PROXY leaves alone; here it is plain http, so it is named.
  if (environment.NO_PROXY) environment.NO_PROXY += ",gateway";
  return { image: field("image"), platform, command: field("command"), working_dir: field("working_dir"), restart: field("restart"), environment };
}

// Source backends on the gateway's own machine, as deploy/start.sh runs them, with Caddy in front: each
// serves its list only to the browser with SID. Slack takes 4 s, like reading every DM, so a board can
// lose power mid-fetch.
const sources = `
import { createServer, request } from "node:http";
import { connect } from "node:net";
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
    if (port === "3002") await new Promise((resolve) => setTimeout(resolve, 4000));
    const ok = req.url === path && sid === "${SID}" && list;
    res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? { [key]: list } : { error: "Outlook is not connected. Connect Outlook." }));
  }).listen(Number(port), "127.0.0.1");
}
createServer((_req, res) => res.end(JSON.stringify(asked))).listen(3099, "0.0.0.0");
// Caddy, as deploy/Caddyfile has it: the gateway listens on loopback and the browser reaches it through
// this, and the boards' relay connections (/snapdragons/relay) go to the hub on 127.0.0.1:4199.
const caddy = createServer((req, res) => req.pipe(request({ host: "127.0.0.1", port: 3003, path: req.url, method: req.method, headers: req.headers }, (answer) => {
  res.writeHead(answer.statusCode, answer.headers);
  answer.pipe(res);
}).on("error", () => res.writeHead(502).end())));
caddy.on("upgrade", (req, socket, head) => {
  if (new URL(req.url, "http://caddy").pathname !== "/snapdragons/relay") return void socket.end("HTTP/1.1 404 Not Found\\r\\n\\r\\n");
  const hub = connect(4199, "127.0.0.1", () => {
    const lines = [req.method + " " + req.url + " HTTP/1.1"];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(req.rawHeaders[i] + ": " + req.rawHeaders[i + 1]);
    hub.write(lines.join("\\r\\n") + "\\r\\n\\r\\n");
    if (head.length) hub.write(head);
    socket.pipe(hub).pipe(socket);
  });
  hub.on("error", () => socket.destroy());
  socket.on("error", () => hub.destroy());
});
caddy.listen(8080, "0.0.0.0");
`;

// About 100 ms each way on every machine's link to the internet.
const latency = (of: string) => ({
  build: { context: ".", dockerfile_inline: "FROM alpine:3.20\nRUN apk add --no-cache iproute2-tc" },
  network_mode: `service:${of}`,
  cap_add: ["NET_ADMIN"],
  command: ["sh", "-c", "tc qdisc replace dev eth0 root netem delay 100ms 25ms && exec tail -f /dev/null"],
});

function compose() {
  const services: Record<string, unknown> = {
    gateway: {
      image: "node:24-slim",
      platform,
      working_dir: "/repo/backend/cluster",
      command: "node server.ts",
      // As deploy/start.sh runs it when RELAY_KEY is set: the gateway reaches the boards through the hub's proxy.
      environment: { CLUSTER_BOARDS: BOARDS.join(","), APP_URL: APP, CLUSTER_DATA: "/data", NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:4180", NO_PROXY: "127.0.0.1,localhost", RELAY_STATUS_URL: "http://127.0.0.1:4199/status" },
      volumes: [`${ROOT}:/repo:ro`],
      ports: ["127.0.0.1:13003:8080", "127.0.0.1:13099:3099"],
      networks: { internet: { ipv4_address: "172.29.0.10" } },
    },
    hub: { image: "node:24-slim", platform, working_dir: "/repo/backend/cluster", command: "node relay.ts hub", environment: { RELAY_KEY: KEY }, volumes: [`${ROOT}:/repo:ro`], network_mode: "service:gateway" },
    sources: { image: "node:24-slim", platform, command: "node /work/sources.mjs", volumes: [`${work}:/work:ro`], network_mode: "service:gateway" },
    "gateway-link": latency("gateway"),
  };
  const code = `${join(work, "code")}:/code:ro`;
  for (const id of BOARDS) {
    // The relay owns the board's network and the node shares it (network_mode: service:relay in join.sh).
    services[id] = { ...boardService(id, "relay"), volumes: [code], networks: ["internet"] };
    services[`${id}-node`] = { ...boardService(id, "node"), volumes: [code, `${id}-data:/data`], network_mode: `service:${id}` };
    services[`${id}-link`] = latency(id);
  }
  return {
    services,
    networks: { internet: { ipam: { config: [{ subnet: "172.29.0.0/24" }] } } },
    volumes: Object.fromEntries(BOARDS.map((id) => [`${id}-data`, {}])),
  };
}

const docker = (...args: string[]) => execFileSync("docker", ["compose", "-p", PROJECT, "-f", composeFile, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

type State = {
  orchestrator: string | null;
  members: string[];
  nodes: Array<{ id: string; up: boolean; link: { via: string; connected: boolean; since: number | null; lastBeatAgeMs: number | null; rttMs: number | null } | null }>;
  tasks: Array<{ id: string; job: string; source?: string; status: string; worker: string | null; lostBy: string[]; runs: Array<{ worker: string }>; output?: { summary: string } | null }>;
  jobs: Array<{ id: string; queuedAt: number; doneAt: number | null }>;
};
const state = async () => (await (await fetch(`${GATEWAY}/api/cluster/state`)).json()) as State;
async function until(check: (current: State) => boolean, what: string, seconds = 120): Promise<State> {
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await sleep(500)) {
    const current = await state().catch(() => null);
    if (current && check(current)) return current;
  }
  throw new Error(`Timed out waiting until ${what}.`);
}
const post = (path: string, headers: Record<string, string>) => fetch(GATEWAY + path, { method: "POST", body: "{}", headers });
const asker = { origin: APP, cookie: `sid=${SID}` };
const allUp = (current: State) => current.orchestrator !== null && BOARDS.every((id) => current.members.includes(id) && current.nodes.some((node) => node.id === id && node.up));
async function refresh(): Promise<string> {
  const response = await post("/api/cluster/refresh", asker);
  assert.equal(response.status, 201);
  return ((await response.json()) as { job: { id: string } }).job.id;
}
const outputs = (current: State, job: string) => Object.fromEntries(current.tasks.filter((task) => task.job === job && task.source).map((task) => [task.source, task.output?.summary]));
const asked = async () => (await (await fetch("http://127.0.0.1:13099")).json()) as Array<{ path: string; sid: string | null }>;

before(async () => {
  writeFileSync(join(work, "sources.mjs"), sources);
  writeFileSync(composeFile, JSON.stringify(compose(), null, 2));
  docker("down", "-v", "--remove-orphans");
  docker("up", "-d", "--build", "gateway", "hub", "sources", "gateway-link");
  // A board downloads its code from the gateway, so these boards run what that download holds.
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${GATEWAY}/api/cluster/code.tgz`).catch(() => null);
    if (response?.ok) {
      writeFileSync(join(work, "code.tgz"), Buffer.from(await response.arrayBuffer()));
      break;
    }
    if (attempt > 60) throw new Error("The gateway never served the boards' code.");
    await sleep(500);
  }
  mkdirSync(join(work, "code"));
  execFileSync("tar", ["-xzf", "code.tgz", "-C", "code"], { cwd: work });
  // All three switched on at once: the gateway names one the founder and the others join it.
  docker("up", "-d", ...BOARDS.flatMap((id) => [id, `${id}-node`, `${id}-link`]));
  await until(allUp, "the three boards join and elect an orchestrator", 180);
});

after(() => {
  try {
    if (existsSync(composeFile)) docker("down", "-v", "--remove-orphans");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("each board's entry says it is connected through the relay, since when, and its round trip", { timeout: 60_000 }, async () => {
  const current = await until((state) => BOARDS.every((id) => state.nodes.find((node) => node.id === id)?.link?.rttMs != null), "every board's round trip is measured", 30);
  for (const id of BOARDS) {
    const link = current.nodes.find((node) => node.id === id)!.link!;
    assert.equal(link.via, "relay");
    assert.equal(link.connected, true);
    assert.ok(link.since! <= Date.now() && link.since! > Date.now() - 600_000, `${id} connected at ${link.since}`);
    assert.ok(link.lastBeatAgeMs! >= 0 && link.lastBeatAgeMs! < 16_000, `${id} last heard ${link.lastBeatAgeMs} ms ago`);
    // About 200 ms of delay on the way, as set up above.
    assert.ok(link.rttMs! >= 100 && link.rttMs! < 5000, `${id} round trip ${link.rttMs} ms`);
  }
});

test("on the boards, a refresh fetches each source as the browser that asked, and that browser collects exactly what the sources served", { timeout: 180_000 }, async () => {
  const job = await refresh();
  const done = await until((current) => current.jobs.some((entry) => entry.id === job && entry.doneAt !== null), "the refresh is done");

  assert.deepEqual(outputs(done, job), {
    jira: "Loaded 3 Jira tickets",
    slack: "Loaded 2 Slack messages",
    github: "Loaded 1 GitHub issue",
    outlook: "Outlook not loaded: Outlook is not connected. Connect Outlook.",
    teams: "Loaded 1 Teams message",
  });
  // The work was split: more than one board fetched.
  assert.ok(new Set(done.tasks.filter((task) => task.job === job && task.source).map((task) => task.runs.at(-1)!.worker)).size > 1);
  assert.ok((await asked()).every((request) => request.sid === SID));

  const collect = (source: string, headers = asker) => post(`/api/cluster/refresh/${job}/${source}`, headers);
  assert.deepEqual(await (await collect("slack")).json(), { messages: [{ text: "Can you review my PR?" }, { text: "Demo is at 2" }] });
  assert.deepEqual(await (await collect("jira")).json(), { issues: [{ key: "QT1S-46" }, { key: "QT1S-10" }, { key: "QT1S-53" }] });
  assert.equal((await collect("outlook")).status, 404);
  assert.equal((await collect("slack", { origin: APP, cookie: `sid=${"cd".repeat(32)}` })).status, 404);
  assert.equal((await collect("slack", { origin: "http://elsewhere.test", cookie: `sid=${SID}` })).status, 403);

  // What every page reads holds counts only: no sid, no handle, no item text.
  const seen = JSON.stringify(await state());
  assert.ok(!seen.includes(SID) && !seen.includes("asker") && !seen.includes("Can you review my PR?"));
});

test("a board that loses power mid-fetch: another board fetches the source again, the browser still collects it, and the board rejoins", { timeout: 300_000 }, async () => {
  const before = (await asked()).filter((request) => request.path === "/api/slack/messages").length;
  const job = await refresh();
  // Slack takes 4 s to answer, so once its request has reached Slack the board is mid-fetch.
  let busy: State;
  for (;;) {
    busy = await until((current) => current.tasks.some((task) => task.job === job && task.source === "slack" && task.status === "claimed"), "a board claims the Slack fetch");
    if ((await asked()).filter((request) => request.path === "/api/slack/messages").length > before) break;
    await sleep(200);
  }
  const board = busy.tasks.find((task) => task.job === job && task.source === "slack")!.worker!;
  execFileSync("docker", ["kill", `${PROJECT}-${board}-node-1`, `${PROJECT}-${board}-1`], { stdio: "ignore" });

  const done = await until((current) => current.jobs.some((entry) => entry.id === job && entry.doneAt !== null), "the refresh is done without the dead board", 180);
  const step = done.tasks.find((task) => task.job === job && task.source === "slack")!;
  assert.deepEqual(step.lostBy, [board]);
  assert.notEqual(step.runs.at(-1)!.worker, board);
  assert.equal(step.output?.summary, "Loaded 2 Slack messages");
  // Today stops waiting for a refresh after 30 s (REFRESH_WAIT_MS) and loads the sources itself.
  const { queuedAt, doneAt } = done.jobs.find((entry) => entry.id === job)!;
  assert.ok(doneAt! - queuedAt < 30_000, `the refresh took ${doneAt! - queuedAt} ms`);
  assert.equal((await asked()).filter((request) => request.path === "/api/slack/messages").length, before + 2);
  assert.deepEqual(await (await post(`/api/cluster/refresh/${job}/slack`, asker)).json(), { messages: [{ text: "Can you review my PR?" }, { text: "Demo is at 2" }] });

  // The hub notices the dead board's link at most 15 s after it went silent.
  await until((current) => current.nodes.find((node) => node.id === board)?.link?.connected === false, `${board} shows as not connected`, 60);

  // Power back on: the board comes back from its saved log and rejoins.
  docker("up", "-d", board);
  docker("up", "-d", "--force-recreate", `${board}-node`, `${board}-link`);
  const back = await until(allUp, `${board} rejoins`, 180);
  assert.equal(back.nodes.find((node) => node.id === board)?.link?.connected, true);
});
