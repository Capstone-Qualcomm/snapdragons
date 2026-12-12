// A lab on one machine with Docker for ways to connect the cluster's boards without Tailscale and without
// port forwarding. Every board sits behind its own NAT router; orsat's stand-in has the only public address.
//
//   node lab/mesh/lab.mjs <relay|nebula> [campus mode] [steps]      (run from the repo root)
//
// Networks (all Docker bridges; nothing reaches a real machine):
//   wan     203.0.113.0/24  the internet: orsat stand-in .10, each router's public side
//   home1-3 172.31.1x.0/24  one board each behind a home router (MASQUERADE, outbound anything allowed)
//   campus  10.130.0.0/24   two boards behind one campus router. Campus modes:
//             tcp443     only TCP to port 443 goes out; everything else, all UDP included, is dropped
//             noudp      TCP goes out, all UDP is dropped both ways
//             symmetric  everything goes out, with a fresh random source port per flow (symmetric NAT)
// Latency (tc netem, egress): orsat 140 ms +/- 20 (Frankfurt), each router 5 ms +/- 2; the "today" step adds
// 80 ms +/- 40 on every router, so board to board direct is about 160 ms and board to orsat about 220 ms.
//
// Overlays:
//   relay   backend/cluster/relay.ts: an agent next to each node dials one WebSocket to the hub on orsat (through
//           the front door on :443, standing in for Cloudflare and Caddy); node.ts and the gateway reach
//           peers through it as an HTTP CONNECT proxy (NODE_USE_ENV_PROXY). node.ts is unchanged.
//   nebula  nebulaoss/nebula: lighthouse and relay on orsat (UDP 4242), one host per board, names from
//           /etc/hosts. Certificates come from a lab CA made in build/lab/work and deleted with it.
//   netbird netbirdio/netbird-server (management, signal, relay, STUN) self-hosted at 203.0.113.11:443 and
//           UDP 3478, and a netbirdio/netbird client next to each node and next to the gateway. The lab
//           server's owner user and setup key are made through its own setup API and deleted with the lab.
//
// The boards run the node code the gateway serves at /api/cluster/code.tgz, with join.sh's settings. The
// gateway (server.ts in boards mode) and stub sources run on the orsat stand-in, as on orsat.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";

const run = promisify(execFile);
const LAB = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(LAB, "../..");
const overlay = process.argv[2];
if (!["relay", "nebula", "netbird"].includes(overlay)) {
  console.error("Usage: node lab/mesh/lab.mjs <relay|nebula|netbird> [tcp443|noudp|symmetric] [steps,...|all|up|down]");
  process.exit(1);
}
const campus = process.argv[3] ?? (overlay === "nebula" ? "symmetric" : "tcp443");
const steps = (process.argv[4] ?? "all").split(",");
const NAME = `${overlay}-${campus}`;
const WORK = join(ROOT, "build/lab/work", NAME);
const OUT = join(ROOT, "build/lab/out");
const PROJECT = "snaplab";
const GW = "http://127.0.0.1:13003";
const APP = "http://localhost:5173";
const SID = "ab".repeat(32);
const ORSAT = "203.0.113.10";
// orsat's addresses in the lab: .10 for orsat itself, .11 for the self-hosted NetBird server.
const ORSAT_NET = "203.0.113.0/28";
const NB = "203.0.113.11";
const NB_SERVER = "netbirdio/netbird-server:latest";
const NB_CLIENT = "netbirdio/netbird:latest";
const NET_IMAGE = "snaplab-net:latest";
const NEBULA = "nebulaoss/nebula:1.12.0";
const platform = `linux/${process.arch === "arm64" ? "arm64" : "amd64"}`;
const BASE_ROUTER_DELAY = "5ms 2ms";
const ORSAT_DELAY = "140ms 20ms";
const TODAY_ROUTER_DELAY = "80ms 40ms";

const LANS = {
  home1: { subnet: "172.31.11.0/24", router: "172.31.11.254", wan: "203.0.113.21", mode: "home" },
  home2: { subnet: "172.31.12.0/24", router: "172.31.12.254", wan: "203.0.113.22", mode: "home" },
  home3: { subnet: "172.31.13.0/24", router: "172.31.13.254", wan: "203.0.113.23", mode: "home" },
  campus: { subnet: "10.130.0.0/24", router: "10.130.0.254", wan: "203.0.113.30", mode: campus },
};
const BOARDS = [
  { id: "q-ann", lan: "home1", ip: "172.31.11.10", ov: "100.64.200.11" },
  { id: "q-bo", lan: "home2", ip: "172.31.12.10", ov: "100.64.200.12" },
  { id: "q-ed", lan: "home3", ip: "172.31.13.10", ov: "100.64.200.13" },
  { id: "q-cy", lan: "campus", ip: "10.130.0.10", ov: "100.64.200.21" },
  { id: "q-di", lan: "campus", ip: "10.130.0.11", ov: "100.64.200.22" },
];
const ORSAT_OV = "100.64.200.1";
const IDS = BOARDS.map((board) => board.id);

mkdirSync(WORK, { recursive: true });
mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logFile = join(OUT, `${NAME}-${stamp}.log`);
const results = { overlay, campus, started: new Date().toISOString(), delays: { orsat: ORSAT_DELAY, router: BASE_ROUTER_DELAY, today: TODAY_ROUTER_DELAY } };
const save = () => writeFileSync(join(OUT, `${NAME}-${stamp}.json`), JSON.stringify(results, null, 2));
const log = (...args) => {
  const line = `${new Date().toISOString()} ${args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")}`;
  console.log(line);
  appendFileSync(logFile, line + "\n");
};

// --- the topology as a compose file ---

const routerScript = `set -e
WAN=$(ip -o -4 addr show | awk -v ip="$WAN_IP" 'index($4, ip"/")==1 {print $2}')
LAN=$(ip -o -4 addr show | awk -v ip="$LAN_IP" 'index($4, ip"/")==1 {print $2}')
iptables -P FORWARD DROP
# Unsolicited packets to the router itself are dropped without an answer, as home routers do. Rejecting
# them would leave a conntrack entry that makes MASQUERADE pick another port and spoils hole punching.
iptables -A INPUT -i $WAN -m conntrack --ctstate NEW,INVALID -j DROP
iptables -N COUNT
iptables -A COUNT -d ${ORSAT_NET} -p udp
iptables -A COUNT -d ${ORSAT_NET} -p tcp
iptables -A COUNT ! -d ${ORSAT_NET} -p udp
iptables -A COUNT ! -d ${ORSAT_NET} -p tcp
iptables -A FORWARD -o $WAN -j COUNT
iptables -A FORWARD -i $WAN -o $LAN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
case "$MODE" in
  tcp443) iptables -A FORWARD -i $LAN -o $WAN -p tcp --dport 443 -j ACCEPT ;;
  noudp) iptables -A FORWARD -p udp -j DROP; iptables -A FORWARD -i $LAN -o $WAN -j ACCEPT ;;
  *) iptables -A FORWARD -i $LAN -o $WAN -j ACCEPT ;;
esac
if [ "$MODE" = symmetric ]; then iptables -t nat -A POSTROUTING -o $WAN -j MASQUERADE --random-fully
else iptables -t nat -A POSTROUTING -o $WAN -j MASQUERADE; fi
tc qdisc replace dev $WAN root netem delay $DELAY
echo "router $MODE wan=$WAN lan=$LAN"
exec sleep infinity`;

// The node service as join.sh writes it, with its settings read from join.sh itself.
function joinShNode() {
  const script = readFileSync(join(ROOT, "backend/cluster/join.sh"), "utf8").replaceAll("\r\n", "\n");
  const node = script.split("cat > compose.yaml <<EOF")[1].split("\nEOF")[0].split("\n  node:\n")[1].split("\nvolumes:")[0];
  const field = (name) => node.match(new RegExp(`^ {4}${name}: (.+)$`, "m"))[1];
  const environment = Object.fromEntries([...node.matchAll(/^ {6}([A-Z_]+): "?([^"\n]*?)"?$/gm)].map(([, key, value]) => [key, value]));
  return { image: field("image"), command: field("command"), working_dir: field("working_dir"), restart: field("restart"), environment };
}

function compose(key) {
  const networks = { wan: { ipam: { config: [{ subnet: "203.0.113.0/24" }] } } };
  for (const [name, lan] of Object.entries(LANS)) networks[name] = { ipam: { config: [{ subnet: lan.subnet }] } };
  const services = {};
  for (const [name, lan] of Object.entries(LANS)) {
    services[`r-${name}`] = {
      image: NET_IMAGE, cap_add: ["NET_ADMIN"], sysctls: { "net.ipv4.ip_forward": "1" },
      environment: { WAN_IP: lan.wan, LAN_IP: lan.router, MODE: lan.mode, DELAY: BASE_ROUTER_DELAY },
      // $$ so compose leaves the shell variables alone.
      command: ["sh", "-c", routerScript.replaceAll("$", () => "$$")],
      networks: { wan: { ipv4_address: lan.wan }, [name]: { ipv4_address: lan.router } },
    };
  }
  const hosts = (self) => overlay === "nebula" ? [`q-orsat:${ORSAT_OV}`, ...BOARDS.filter((b) => b.id !== self).map((b) => `${b.id}:${b.ov}`)] : [];
  services.orsat = {
    image: NET_IMAGE, cap_add: ["NET_ADMIN"],
    command: ["sh", "-c", `tc qdisc replace dev eth0 root netem delay ${ORSAT_DELAY} && exec sleep infinity`],
    networks: { wan: { ipv4_address: ORSAT } },
    ports: ["127.0.0.1:13003:443", "127.0.0.1:13099:3099"],
    extra_hosts: hosts("q-orsat"),
  };
  const relayEnv = overlay === "relay" ? { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:4180", NO_PROXY: "127.0.0.1,localhost" } : {};
  services.gateway = {
    image: "node:24-slim", platform, network_mode: "service:orsat", working_dir: "/repo/backend/cluster", command: "node server.ts",
    environment: { CLUSTER_BOARDS: IDS.join(","), APP_URL: APP, CLUSTER_DATA: "/data", ...relayEnv },
    volumes: [`${ROOT}:/repo:ro`, `${LAB}:/lab:ro`],
  };
  services.front = { image: "node:24-slim", platform, network_mode: "service:orsat", command: "node /lab/front.mjs", environment: { LAB_SID: SID }, volumes: [`${LAB}:/lab:ro`] };
  if (overlay === "relay") {
    services.hub = { image: "node:24-slim", platform, network_mode: "service:orsat", command: "node /relay/relay.ts hub", environment: { RELAY_KEY: key, RELAY_PORT: "8443", RELAY_ID: "q-orsat" }, volumes: [`${join(ROOT, "backend/cluster")}:/relay:ro`] };
  } else if (overlay === "nebula") {
    services["orsat-nebula"] = nebulaService("orsat", "q-orsat");
  } else {
    services.nbhost = {
      image: NET_IMAGE, cap_add: ["NET_ADMIN"],
      command: ["sh", "-c", `tc qdisc replace dev eth0 root netem delay ${ORSAT_DELAY} && exec sleep infinity`],
      networks: { wan: { ipv4_address: NB } },
      ports: ["127.0.0.1:13080:443"],
    };
    services["nb-server"] = {
      image: NB_SERVER, network_mode: "service:nbhost", environment: { NB_SETUP_PAT_ENABLED: "true" },
      volumes: [`${join(WORK, "netbird", "config.yaml")}:/etc/netbird/config.yaml:ro`, "nb-data:/var/lib/netbird"],
    };
    services["orsat-netbird"] = netbirdService("orsat", "q-orsat");
  }
  const node = joinShNode();
  for (const board of BOARDS) {
    const lan = LANS[board.lan];
    services[board.id] = {
      image: NET_IMAGE, cap_add: ["NET_ADMIN"],
      command: ["sh", "-c", `ip route replace default via ${lan.router} && exec sleep infinity`],
      networks: { [board.lan]: { ipv4_address: board.ip } },
      extra_hosts: hosts(board.id),
    };
    const environment = {
      ...node.environment,
      NODE_ID: board.id,
      CLUSTER_JOIN_URL: node.environment.CLUSTER_JOIN_URL.replace("$APP", `http://${ORSAT}:443`),
    };
    if (overlay === "relay") Object.assign(environment, { NODE_HOST: "127.0.0.1", NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:4180", NO_PROXY: `${ORSAT},127.0.0.1,localhost` });
    else {
      // join.sh now sets the node up for the relay; an overlay network instead listens on it and needs no proxy.
      environment.NODE_HOST = "0.0.0.0";
      for (const name of ["NODE_USE_ENV_PROXY", "HTTP_PROXY", "NO_PROXY"]) delete environment[name];
    }
    services[`${board.id}-node`] = {
      image: node.image, platform, working_dir: node.working_dir, command: node.command, restart: node.restart,
      network_mode: `service:${board.id}`, environment,
      volumes: [`${join(WORK, "code")}:/code:ro`, `${board.id}-data:/data`, `${LAB}:/lab:ro`],
    };
    if (overlay === "relay") {
      services[`${board.id}-agent`] = {
        image: "node:24-slim", platform, network_mode: `service:${board.id}`, restart: "unless-stopped",
        command: "node /relay/relay.ts agent",
        environment: { NODE_ID: board.id, RELAY_URL: `ws://${ORSAT}:443/snapdragons/relay`, RELAY_KEY: key },
        volumes: [`${join(ROOT, "backend/cluster")}:/relay:ro`],
      };
    } else if (overlay === "nebula") {
      services[`${board.id}-nebula`] = nebulaService(board.id, board.id);
    } else {
      services[`${board.id}-netbird`] = netbirdService(board.id, board.id);
    }
  }
  const volumes = Object.fromEntries([...IDS, "nb"].map((id) => [`${id}-data`, {}]));
  for (const id of overlay === "netbird" ? ["q-orsat", ...IDS] : []) volumes[`${id}-nbstate`] = {};
  return { name: PROJECT, services, networks, volumes };
}

// The client as NetBird's Docker guide runs it, with the setup key from an env file written after the lab
// server's setup. Kernel WireGuard is used when the kernel has it, as on a board.
function netbirdService(of, id) {
  return {
    image: NB_CLIENT, network_mode: `service:${of}`, cap_add: ["NET_ADMIN", "SYS_ADMIN", "SYS_RESOURCE"], devices: ["/dev/net/tun:/dev/net/tun"], restart: "unless-stopped",
    environment: { NB_MANAGEMENT_URL: `http://${NB}:443`, NB_HOSTNAME: id, NB_LOG_LEVEL: "info" },
    env_file: [{ path: join(WORK, "netbird", "client.env"), required: false }],
    volumes: [`${id}-nbstate:/var/lib/netbird`],
  };
}

function netbirdConfig() {
  const dir = join(WORK, "netbird");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const config = {
    server: {
      listenAddress: ":443", exposedAddress: `http://${NB}:443`, stunPorts: [3478], metricsPort: 9090, healthcheckAddress: ":9000",
      logLevel: "info", logFile: "console", authSecret: randomBytes(24).toString("hex"), dataDir: "/var/lib/netbird/",
      auth: { issuer: `http://${NB}:443/oauth2`, localAuthDisabled: false, signKeyRefreshEnabled: false, dashboardRedirectURIs: [], cliRedirectURIs: ["http://localhost:53000/"] },
      store: { engine: "sqlite", dsn: "", encryptionKey: randomBytes(32).toString("base64") },
    },
  };
  writeFileSync(join(dir, "config.yaml"), JSON.stringify(config, null, 2));
}

// The lab server's first owner and a reusable setup key, through the server's own API from this machine.
async function netbirdSetupKey() {
  const api = "http://127.0.0.1:13080/api";
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${api}/setup`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "owner@lab.invalid", name: "lab owner", password: randomBytes(18).toString("base64url") + "aA1!", create_pat: true, pat_expire_in: 1 }),
    }).catch(() => null);
    if (response?.ok) {
      const { personal_access_token: pat } = await response.json();
      if (!pat) throw new Error("The NetBird server made no access token at setup.");
      const keyResponse = await fetch(`${api}/setup-keys`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Token ${pat}` },
        body: JSON.stringify({ name: "boards", type: "reusable", expires_in: 86400, auto_groups: [], usage_limit: 0, ephemeral: false }),
      });
      if (!keyResponse.ok) throw new Error(`setup-keys answered ${keyResponse.status}: ${await keyResponse.text()}`);
      writeFileSync(join(WORK, "netbird", "client.env"), `NB_SETUP_KEY=${(await keyResponse.json()).key}\n`, { mode: 0o600 });
      log("netbird: lab server set up; setup key written to the lab's client.env (not printed)");
      return;
    }
    if (attempt > 90) throw new Error(`The NetBird server never accepted setup (${response?.status}: ${await response?.text().catch(() => "")}).`);
    await sleep(1000);
  }
}

function nebulaService(of, id) {
  return {
    image: NEBULA, network_mode: `service:${of}`, cap_add: ["NET_ADMIN"], devices: ["/dev/net/tun:/dev/net/tun"], restart: "unless-stopped",
    volumes: [`${join(WORK, "nebula", id)}:/config:ro`],
  };
}

// A lab CA and one certificate per host, made with nebula-cert inside the image. They stay in build/lab/work.
function nebulaCerts() {
  const dir = join(WORK, "nebula");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cert = (...args) => execFileSync("docker", ["run", "--rm", "--user", `${process.getuid()}:${process.getgid()}`, "-v", `${dir}:/w`, "--entrypoint", "/nebula-cert", NEBULA, ...args], { stdio: "pipe" });
  cert("ca", "-name", "snaplab lab CA", "-duration", "48h", "-out-crt", "/w/ca.crt", "-out-key", "/w/ca.key");
  const all = [{ id: "q-orsat", ov: ORSAT_OV, groups: "gateway" }, ...BOARDS.map((b) => ({ ...b, groups: "board" }))];
  for (const host of all) {
    mkdirSync(join(dir, host.id));
    cert("sign", "-ca-crt", "/w/ca.crt", "-ca-key", "/w/ca.key", "-name", host.id, "-networks", `${host.ov}/24`, "-groups", host.groups, "-out-crt", `/w/${host.id}/host.crt`, "-out-key", `/w/${host.id}/host.key`);
    writeFileSync(join(dir, host.id, "ca.crt"), readFileSync(join(dir, "ca.crt")));
    const lighthouse = host.id === "q-orsat";
    const config = {
      pki: { ca: "/config/ca.crt", cert: "/config/host.crt", key: "/config/host.key" },
      static_host_map: lighthouse ? {} : { [ORSAT_OV]: [`${ORSAT}:4242`] },
      lighthouse: lighthouse ? { am_lighthouse: true, serve_dns: true, dns: { host: ORSAT_OV, port: 53 } } : { am_lighthouse: false, interval: 10, hosts: [ORSAT_OV] },
      listen: { host: "0.0.0.0", port: lighthouse ? 4242 : 0 },
      punchy: { punch: true, respond: true },
      relay: lighthouse ? { am_relay: true, use_relays: false } : { am_relay: false, use_relays: true, relays: [ORSAT_OV] },
      tun: { dev: "nebula1", mtu: 1300 },
      logging: { level: "info", format: "text" },
      firewall: {
        outbound: [{ port: "any", proto: "any", host: "any" }],
        inbound: [
          { port: "any", proto: "icmp", host: "any" },
          ...(lighthouse ? [{ port: 4100, proto: "tcp", group: "board" }, { port: 53, proto: "udp", host: "any" }] : [{ port: 4101, proto: "tcp", group: "board" }, { port: 4101, proto: "tcp", group: "gateway" }]),
        ],
      },
    };
    writeFileSync(join(dir, host.id, "config.yml"), JSON.stringify(config, null, 2));
  }
  rmSync(join(dir, "ca.key"));
}

// --- helpers ---

const composeFile = join(WORK, "compose.json");
const dc = (...args) => execFileSync("docker", ["compose", "-p", PROJECT, "-f", composeFile, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const container = (service) => `${PROJECT}-${service}-1`;
const exec = async (service, args, env = {}) => {
  const flags = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  try {
    const { stdout } = await run("docker", ["exec", ...flags, container(service), ...args], { timeout: 120_000 });
    return stdout;
  } catch (cause) {
    return cause.stdout ?? "";
  }
};
const state = async () => {
  const response = await fetch(`${GW}/api/cluster/state`, { signal: AbortSignal.timeout(8000) });
  return response.json();
};
async function until(check, what, seconds) {
  const start = Date.now();
  for (const deadline = start + seconds * 1000; Date.now() < deadline; await sleep(500)) {
    const current = await state().catch(() => null);
    if (current && check(current)) return { state: current, seconds: (Date.now() - start) / 1000 };
  }
  log(`timed out after ${seconds} s waiting until ${what}`);
  return { state: await state().catch(() => null), seconds: null };
}
const upIds = (s) => s.nodes.filter((node) => node.up).map((node) => node.id);
const allUp = (expected) => (s) => s.orchestrator !== null && expected.every((id) => s.members.includes(id) && s.nodes.some((node) => node.id === id && node.up));
const summary = (s) => s && { orchestrator: s.orchestrator, members: s.members, up: upIds(s) };
const boardServices = (id) => [id, `${id}-node`, `${id}-${{ relay: "agent", nebula: "nebula", netbird: "netbird" }[overlay]}`];
const orsatServices = () => ["orsat", "gateway", "front", ...{ relay: ["hub"], nebula: ["orsat-nebula"], netbird: ["nbhost", "nb-server", "orsat-netbird"] }[overlay]];

async function matrix(label, from = IDS) {
  const rows = {};
  await Promise.all([...from.map((id) => [id, `${id}-node`, IDS.filter((other) => other !== id)]), ["q-orsat", "gateway", IDS]].map(async ([id, service, targets]) => {
    if (!from.includes(id) && id !== "q-orsat") return;
    const out = await exec(service, ["node", "/lab/measure.mjs", "4101", ...targets]);
    rows[id] = out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }));
  results[`matrix_${label}`] = rows;
  for (const [id, row] of Object.entries(rows)) log(`rtt ${label} ${id}:`, row.map((r) => `${r.to} ${r.error ?? `cold ${r.coldMs} warm ${r.minMs}/${r.medianMs}/${r.maxMs}`}`).join("; "));
  if (overlay === "nebula") {
    const pings = {};
    await Promise.all([...from, "orsat"].map(async (id) => {
      const targets = [...BOARDS.filter((b) => b.id !== id).map((b) => [b.id, b.ov]), ...(id === "orsat" ? [] : [["q-orsat", ORSAT_OV]])];
      pings[id] = {};
      for (const [to, ip] of targets) {
        const out = await exec(id, ["ping", "-c", "5", "-i", "0.2", "-W", "2", "-q", ip]);
        const m = out.match(/= ([\d.]+)\/([\d.]+)\/([\d.]+)/);
        const loss = out.match(/(\d+)% packet loss/)?.[1];
        pings[id][to] = m ? { min: +m[1], avg: +m[2], max: +m[3], loss: +loss } : { loss: 100 };
      }
    }));
    results[`ping_${label}`] = pings;
    for (const [id, row] of Object.entries(pings)) log(`ping ${label} ${id}:`, Object.entries(row).map(([to, p]) => `${to} ${p.avg ?? "lost"}`).join("; "));
  }
  if (overlay === "netbird") {
    const peers = {};
    await Promise.all([...from, "orsat"].map(async (id) => {
      const out = await exec(`${id}-netbird`, ["netbird", "status", "--json"]);
      try {
        const json = JSON.parse(out);
        peers[id] = (json.peers?.details ?? []).map((p) => ({ to: p.fqdn?.split(".")[0], status: p.status, type: p.connectionType, relay: p.relayAddress, latencyMs: p.latency ? Math.round(Number(p.latency) / 1e6) : null }));
        peers[id].kernel = json.usesKernelInterface;
        peers[id].ip = json.netbirdIp;
      } catch { peers[id] = { error: out.slice(0, 200) }; }
    }));
    results[`netbird_${label}`] = peers;
    for (const [id, row] of Object.entries(peers)) log(`netbird ${label} ${id} (${row.ip}, kernel ${row.kernel}):`, Array.isArray(row) ? row.map((p) => `${p.to} ${p.status} ${p.type}`).join("; ") : row);
  }
  results[`counters_${label}`] = await counters();
  save();
}

// Bytes each router sent out to orsat and to anywhere else, by protocol.
async function counters() {
  const out = {};
  for (const lan of Object.keys(LANS)) {
    const text = await exec(`r-${lan}`, ["iptables", "-L", "COUNT", "-v", "-x", "-n"]);
    const lines = text.split("\n").filter((line) => /^\s*\d+\s+\d+\s+(udp|tcp|17|6)\s/.test(line));
    out[lan] = lines.map((line) => {
      const parts = line.trim().split(/\s+/);
      return { bytes: +parts[1], proto: { 17: "udp", 6: "tcp" }[parts[2]] ?? parts[2], to: line.includes(`!${ORSAT_NET}`) ? "elsewhere" : "orsat" };
    });
  }
  return out;
}

async function refresh(label) {
  const response = await fetch(`${GW}/api/cluster/refresh`, { method: "POST", body: "{}", headers: { origin: APP, cookie: `sid=${SID}` }, signal: AbortSignal.timeout(15_000) }).catch((cause) => ({ status: 0, cause }));
  if (response.status !== 201) {
    log(`refresh ${label}: gateway answered ${response.status}`);
    results[`job_${label}`] = { error: `gateway answered ${response.status}` };
    return;
  }
  const job = (await response.json()).job.id;
  const { state: done, seconds } = await until((s) => s.jobs.some((entry) => entry.id === job && entry.doneAt !== null), `refresh ${label} is done`, 120);
  const entry = done?.jobs.find((e) => e.id === job);
  const tasks = done?.tasks.filter((t) => t.job === job && t.source) ?? [];
  const result = {
    waitedS: seconds, ms: entry?.doneAt ? entry.doneAt - entry.queuedAt : null,
    outputs: Object.fromEntries(tasks.map((t) => [t.source, t.output?.summary])),
    workers: [...new Set(tasks.map((t) => t.runs.at(-1)?.worker))],
    lostBy: tasks.flatMap((t) => t.lostBy),
  };
  results[`job_${label}`] = result;
  log(`refresh ${label}:`, result);
  save();
}

async function boardStatus(id) {
  const out = await exec(`${id}-node`, ["node", "-e", "fetch('http://127.0.0.1:4101/status',{signal:AbortSignal.timeout(3000)}).then(r=>r.json()).then(s=>console.log(JSON.stringify({role:s.role,term:s.term,orchestrator:s.orchestrator,commitIndex:s.commitIndex})),e=>console.log('{}'))"]);
  try { return JSON.parse(out.trim() || "{}"); } catch { return {}; }
}

// --- steps ---

async function up() {
  execFileSync("docker", ["build", "-q", "-t", NET_IMAGE, "-"], { input: "FROM alpine:3.20\nRUN apk add --no-cache iproute2 iproute2-tc iptables iputils bind-tools\n", stdio: ["pipe", "ignore", "inherit"] });
  const key = randomBytes(24).toString("hex");
  if (overlay === "nebula") nebulaCerts();
  if (overlay === "netbird") netbirdConfig();
  writeFileSync(composeFile, JSON.stringify(compose(key), null, 2));
  try { dc("down", "-v", "--remove-orphans"); } catch {}
  const infra = [...Object.keys(LANS).map((lan) => `r-${lan}`), ...orsatServices().filter((s) => s !== "orsat-netbird")];
  dc("up", "-d", ...infra);
  log("infrastructure up:", infra);
  if (overlay === "netbird") {
    await netbirdSetupKey();
    dc("up", "-d", "orsat-netbird");
  }
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${GW}/api/cluster/code.tgz`).catch(() => null);
    if (response?.ok) {
      rmSync(join(WORK, "code"), { recursive: true, force: true });
      mkdirSync(join(WORK, "code"));
      writeFileSync(join(WORK, "code.tgz"), Buffer.from(await response.arrayBuffer()));
      execFileSync("tar", ["-xzf", "code.tgz", "-C", "code"], { cwd: WORK });
      break;
    }
    if (attempt > 120) throw new Error("The gateway never served the boards' code.");
    await sleep(500);
  }
  for (const lan of Object.keys(LANS)) log(`router ${lan}:`, execFileSync("docker", ["logs", container(`r-${lan}`)], { encoding: "utf8" }).trim());

  // All boards switched on at once.
  const t0 = Date.now();
  dc("up", "-d", ...BOARDS.flatMap((b) => boardServices(b.id)));
  log("boards started");
  const reached = {};
  for (const deadline = t0 + 180_000; Date.now() < deadline && Object.keys(reached).length < IDS.length;) {
    await Promise.all(IDS.filter((id) => !reached[id]).map(async (id) => {
      const out = await exec(`${id}-node`, ["node", "/lab/measure.mjs", "4101", ...IDS.filter((o) => o !== id)], { ONCE: "1" });
      const rows = out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (rows.length === IDS.length - 1 && rows.every((r) => !r.error)) reached[id] = (Date.now() - t0) / 1000;
    }));
    await sleep(1000);
  }
  results.connectS = reached;
  log("seconds from boards starting until each board reached every other board over the overlay:", reached);
  const expected = overlay === "relay" || campus === "symmetric" ? IDS : IDS.filter((id) => BOARDS.find((b) => b.id === id).lan !== "campus");
  const elected = await until(allUp(IDS), "every board is a member and an orchestrator is elected", 240);
  results.electionS = elected.seconds;
  results.afterStart = summary(elected.state);
  log("seconds from boards starting until all five are members with an orchestrator:", elected.seconds, summary(elected.state));
  if (elected.seconds === null) {
    const partial = await until(allUp(expected), "the reachable boards form a cluster", 5);
    results.partial = { expected, seconds: partial.seconds, state: summary(partial.state) };
  }
  save();
}

async function measureAll() {
  await matrix("base");
  await refresh("base");
}

async function killBoard() {
  const s = await state();
  const victim = s.orchestrator;
  if (!victim) return log("kill-board: no orchestrator to kill");
  log(`kill-board: killing ${victim} (the orchestrator): every container of the board`);
  const t = Date.now();
  execFileSync("docker", ["kill", ...boardServices(victim).map(container)], { stdio: "ignore" });
  const next = await until((c) => c.orchestrator && c.orchestrator !== victim, "a new orchestrator after the kill", 120);
  results.killBoard = { victim, newOrchestratorS: next.seconds, newOrchestrator: next.state?.orchestrator };
  log("kill-board:", results.killBoard);
  await refresh("without-board");
  const back = Date.now();
  dc("up", "-d", ...boardServices(victim));
  const rejoined = await until(allUp(IDS), `${victim} rejoins`, 180);
  results.killBoard.rejoinS = rejoined.seconds;
  results.killBoard.totalS = (Date.now() - t) / 1000;
  log("kill-board: seconds until it rejoined after power on:", rejoined.seconds, (Date.now() - back) / 1000);
  save();
}

async function killOrsat() {
  const before = await Promise.all(IDS.map(async (id) => [id, await boardStatus(id)]));
  log("kill-orsat: before:", Object.fromEntries(before));
  execFileSync("docker", ["kill", ...orsatServices().map(container)], { stdio: "ignore" });
  const t = Date.now();
  const series = [];
  while (Date.now() - t < 45_000) {
    const row = Object.fromEntries(await Promise.all(IDS.map(async (id) => [id, await boardStatus(id)])));
    series.push({ s: Math.round((Date.now() - t) / 1000), row });
    await sleep(3000);
  }
  // With orsat down, can boards still reach one another?
  const reach = {};
  await Promise.all(IDS.map(async (id) => {
    const out = await exec(`${id}-node`, ["node", "/lab/measure.mjs", "4101", ...IDS.filter((o) => o !== id)], { ONCE: "1" });
    reach[id] = out.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).map((r) => `${r.to}:${r.error ? "no" : r.coldMs}`);
  }));
  const last = series.at(-1).row;
  results.killOrsat = {
    series: series.map(({ s, row }) => ({ s, ...Object.fromEntries(Object.entries(row).map(([id, st]) => [id, `${st.role ?? "?"}/${st.term ?? "?"}/${st.commitIndex ?? "?"}`])) })),
    orchestratorAt45s: [...new Set(Object.values(last).map((st) => st.orchestrator ?? null))],
    reachWithoutOrsat: reach,
  };
  log("kill-orsat: 45 s with orsat down:", results.killOrsat);
  const back = Date.now();
  dc("up", "-d", ...orsatServices());
  const recovered = await until(allUp(IDS), "all boards up with an orchestrator after orsat returns", 240);
  results.killOrsat.recoverS = recovered.seconds;
  results.killOrsat.afterRecover = summary(recovered.state);
  log("kill-orsat: seconds from orsat back until all up with an orchestrator:", recovered.seconds, (Date.now() - back) / 1000);
  save();
  await refresh("after-orsat");
}

async function today() {
  for (const lan of Object.keys(LANS)) {
    await exec(`r-${lan}`, ["sh", "-c", `tc qdisc change dev $(ip -o -4 addr show | awk -v ip="${LANS[lan].wan}" 'index($4, ip"/")==1 {print $2}') root netem delay ${TODAY_ROUTER_DELAY}`]);
  }
  log(`today: routers now add ${TODAY_ROUTER_DELAY} each way`);
  await sleep(5000);
  await matrix("today");
  const terms = new Set();
  const leaders = new Set();
  let missing = 0;
  for (const t = Date.now(); Date.now() - t < 60_000; await sleep(2000)) {
    const s = await state().catch(() => null);
    if (!s) continue;
    leaders.add(s.orchestrator);
    missing += IDS.length - upIds(s).length;
    const st = await boardStatus(IDS[0]);
    terms.add(st.term);
  }
  results.todayStability = { orchestrators: [...leaders], termsSeenOnQann: [...terms], boardMissedChecks: missing };
  log("today: 60 s watch:", results.todayStability);
  await refresh("today");
}

async function down() {
  try { dc("down", "-v", "--remove-orphans"); } catch (cause) { log("down failed", cause.message); }
  rmSync(join(WORK, "nebula"), { recursive: true, force: true });
  rmSync(join(WORK, "netbird"), { recursive: true, force: true });
  rmSync(join(WORK, "code"), { recursive: true, force: true });
  rmSync(join(WORK, "code.tgz"), { force: true });
  log("lab down: containers, networks and volumes removed; lab CA, certificates, NetBird config and setup key deleted");
}

const all = ["up", "measure", "kill-board", "kill-orsat", "today", "logs", "down"];
const todo = steps[0] === "all" ? all : steps;
try {
  for (const step of todo) {
    log(`step ${step}`);
    if (step === "up") await up();
    if (step === "measure") await measureAll();
    if (step === "kill-board") await killBoard();
    if (step === "kill-orsat") await killOrsat();
    if (step === "today") await today();
    if (step === "logs") {
      const extra = { relay: ["hub", ...IDS.map((id) => `${id}-agent`)], nebula: ["orsat-nebula", ...IDS.map((id) => `${id}-nebula`)], netbird: ["nb-server", "orsat-netbird", ...IDS.map((id) => `${id}-netbird`)] }[overlay];
      for (const service of [...extra, ...IDS.map((id) => `${id}-node`), "gateway"]) {
        writeFileSync(join(OUT, `${NAME}-${stamp}-${service}.log`), execFileSync("sh", ["-c", `docker logs ${container(service)} 2>&1`], { encoding: "utf8", maxBuffer: 64 << 20 }));
      }
    }
    if (step === "down") await down();
  }
} finally {
  results.finished = new Date().toISOString();
  save();
}
