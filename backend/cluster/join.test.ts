// join.sh run on a pretend board: a temporary home, a docker that only notes what it was asked, and a
// stand-in for the app serving the code. Running it again must keep the board's log, refuse a new name,
// and change nothing when the download fails.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const work = mkdtempSync(join(tmpdir(), "join-test-"));
const home = join(work, "home");
const bin = join(work, "bin");
const dir = join(home, "continuum");
const dockerLog = join(work, "docker.log");
let version = "one";
let failing = false;
let app = "";

const server = createServer((req, res) => {
  if (req.url !== "/api/cluster/code.tgz" || failing) return void res.writeHead(500).end();
  const code = join(work, `code-${version}`);
  mkdirSync(code, { recursive: true });
  writeFileSync(join(code, "node.ts"), `// ${version}\n`);
  writeFileSync(join(code, "relay.ts"), `// ${version}\n`);
  res.end(execFileSync("tar", ["-czf", "-", "-C", code, "."]));
});

before(async () => {
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(dockerLog)}\n`);
  chmodSync(join(bin, "docker"), 0o755);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  app = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(work, { recursive: true, force: true });
});

// Run as a board runs it, curl ... | sh -s -- <name> <key>. Not spawnSync: the stand-in app is in this process.
async function runJoin(...args: string[]) {
  const script = readFileSync(new URL("./join.sh", import.meta.url), "utf8").replaceAll("__APP_URL__", app);
  writeFileSync(dockerLog, "");
  const child = spawn("sh", ["-s", "--", ...args], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.resume();
  child.stdin.end(script);
  const [status] = (await once(child, "close")) as [number | null];
  return { status, stderr, docker: readFileSync(dockerLog, "utf8") };
}
const read = (file: string) => readFileSync(join(dir, file), "utf8");

test("a board set up with Tailscale is signed out of it and moved to the relay", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "compose.yaml"), "services:\n  ts:\n    image: tailscale/tailscale:stable\n  node:\n    environment:\n      NODE_ID: q-ann\n");
  writeFileSync(join(dir, "ts.env"), "TS_AUTHKEY=old\n");
  const run = await runJoin("Ann", "key-one");
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.docker, /compose exec -T ts tailscale logout/);
  assert.match(run.docker, /compose down --remove-orphans/);
  assert.match(run.docker, /compose up -d --force-recreate --remove-orphans/);
  assert.ok(!existsSync(join(dir, "ts.env")));
  assert.match(read("compose.yaml"), /NODE_ID: q-ann/);
  assert.doesNotMatch(read("compose.yaml"), /tailscale/);
  assert.equal(read("relay.env"), "RELAY_KEY=key-one\n");
  assert.equal(statSync(join(dir, "relay.env")).mode & 0o777, 0o600);
  assert.equal(read("code/node.ts"), "// one\n");
});

test("run again with the same name, it updates the code and the key and keeps the log", async () => {
  version = "two";
  const run = await runJoin("ann", "key-two");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(read("code/node.ts"), "// two\n");
  assert.equal(read("relay.env"), "RELAY_KEY=key-two\n");
  for (const left of ["code.old", "code.new", "code.tgz.new"]) assert.ok(!existsSync(join(dir, left)), `${left} is left behind`);
  // Nothing removes the node's saved log, and there is no Tailscale container left to sign out.
  assert.doesNotMatch(run.docker, /down -v|volume rm continuum_node-data|tailscale/);
  assert.match(run.docker, /compose up -d --force-recreate --remove-orphans/);
});

test("run with another name, it changes nothing, since the saved log belongs to the first", async () => {
  const compose = read("compose.yaml");
  const run = await runJoin("bo", "key-two");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /already runs as q-ann/);
  assert.doesNotMatch(run.docker, /compose|volume/, "docker was not asked to change anything");
  assert.equal(read("compose.yaml"), compose);
});

test("when the download fails, the board keeps running the code and settings it had", async () => {
  failing = true;
  const compose = read("compose.yaml");
  const run = await runJoin("ann", "key-three");
  failing = false;
  assert.notEqual(run.status, 0);
  assert.doesNotMatch(run.docker, /compose|volume/, "docker was not asked to change anything");
  assert.equal(read("code/node.ts"), "// two\n");
  assert.equal(read("relay.env"), "RELAY_KEY=key-two\n");
  assert.equal(read("compose.yaml"), compose);
});
