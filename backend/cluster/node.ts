import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PARTITIONS, createPartitionStore } from "./partition.ts";
import { createQueue } from "./queue.ts";
import { NotOrchestrator, createRaft } from "./raft.ts";
import type { Command, Persisted } from "./raft.ts";
import { runWorker } from "./worker.ts";

// One node is one process: a Raft peer, its copy of the queue, and a worker.
// It stands in for one Uno Q board, or runs on one, and only talks to the others over HTTP.

type NodeOptions = {
  id: string;
  // Where nodes can be reached, by name. A name missing here is reached as http://<name>:<port>,
  // which on a board the relay (relay.ts, through HTTP_PROXY) carries to that board.
  peers: Record<string, string>;
  port?: number;
  // 127.0.0.1 on one laptop, and on a board too: other boards arrive through the relay, on loopback.
  host?: string;
  // Members of a running cluster to ask for a place in it, for a node starting with nothing saved;
  // or a way to ask again each round, so a board told to join a founder that died finds another.
  join?: string[] | (() => Promise<string[]>);
  dataDir: string;
  bootstrap?: string[];
  workMs?: number;
  // How long the orchestrator waits without hearing from a node before handing its step to another.
  leaseMs?: number;
  heartbeatMs?: number;
  electionMs?: [number, number];
  // How long a Raft message to a peer may take. Loopback answers at once; boards, whose traffic goes
  // through the relay on orsat, take about 300 ms a round trip, two for a new connection.
  sendTimeoutMs?: number;
  // RAFT_PREFERRED: the node that leads whenever it is up (raft.ts).
  preferred?: string;
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function fileStorage(file: string) {
  return {
    // Only a missing file means a new node. A damaged one stops the node instead of being replaced by an empty log.
    load: (): Persisted | null => {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as Persisted;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new Error(`Cannot read the saved log ${file}: ${(cause as Error).message}`);
      }
    },
    // Written to a temporary file and renamed, so a node killed mid-write keeps the old copy. Both are
    // forced to disk: after a power cut, a rename that got there ahead of the data left a file of zeros.
    save: (data: Persisted) => {
      const flush = (path: string, flags: string, write?: (fd: number) => void) => {
        const fd = openSync(path, flags);
        try {
          write?.(fd);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      };
      flush(`${file}.tmp`, "w", (fd) => writeFileSync(fd, JSON.stringify(data)));
      renameSync(`${file}.tmp`, file);
      // Windows does not allow opening and fsyncing a directory (EPERM). The
      // file itself is already flushed before rename; keep the directory flush
      // on platforms that support it so a power cut preserves the rename too.
      if (process.platform !== "win32") flush(dirname(file), "r");
    },
  };
}

// A board whose saved log is damaged gets its copy back from the cluster instead of failing every restart.
// Only once a majority of the other members answer: a committed entry is on a majority of all the
// members, so those members hold it even without this board, and it can vote again without losing any.
// Until then it waits, since this may be the last copy anyone can reach. The damaged file is kept.
export async function setAsideDamagedLog(
  file: string,
  members: () => Promise<string[]>,
  answers: (member: string) => Promise<boolean>,
  wait: () => Promise<unknown>,
): Promise<void> {
  for (;;) {
    try {
      fileStorage(file).load();
      return;
    } catch (cause) {
      console.error((cause as Error).message);
    }
    const others = await members().catch(() => []);
    const answered = (await Promise.all(others.map(answers))).filter(Boolean).length;
    if (others.length && answered > others.length / 2) {
      const kept = `${file}.damaged-${Date.now()}`;
      renameSync(file, kept);
      console.error(`Kept the damaged log as ${kept}. ${answered} of ${others.length} other members answered, so this board rejoins from them.`);
      return;
    }
    console.error(`Waiting: ${answered} of ${others.length} other members answered, and rejoining needs a majority of them.`);
    await wait();
  }
}

export function startNode({ id, peers, port: givenPort, host = "127.0.0.1", join: seeds = [], dataDir, bootstrap, workMs = 3000, leaseMs = 2000, heartbeatMs = 300, electionMs = [1500, 3000], sendTimeoutMs = 500, preferred }: NodeOptions) {
  const port = givenPort ?? Number(new URL(peers[id]).port);
  const peer = (name: string) => peers[name] ?? `http://${name}:${port}`;
  mkdirSync(dataDir, { recursive: true });
  const queue = createQueue();
  const partitions = createPartitionStore();

  async function post<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
    const response = await fetch(url, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const data = await response.json();
    if (!response.ok) throw new HttpError(response.status, data.error ?? `${url} returned ${response.status}`);
    return data as T;
  }

  const raft = createRaft({
    id,
    bootstrap,
    machine: queue,
    storage: fileStorage(join(dataDir, `${id}.json`)),
    heartbeatMs,
    electionMs,
    send: (to, type, body) => post(`${peer(to)}/raft/${type}`, body, sendTimeoutMs),
    onRemoved: () => setTimeout(() => process.exit(0), 200),
    preferred,
  });

  // Orchestrator only: when each node last asked for anything. This is not in the
  // log; a new orchestrator starts everyone's clock again when it takes over.
  const lastSeen = new Map<string, number>();
  let orchestratorTerm = -1;
  let sweeping = false;

  function checkLeases(): void {
    if (off) return;
    const { role, term } = raft.status();
    if (role !== "orchestrator") return;
    if (term !== orchestratorTerm) {
      orchestratorTerm = term;
      lastSeen.clear();
    }
    for (const worker of queue.state().workers) {
      if (!lastSeen.has(worker.id)) lastSeen.set(worker.id, Date.now());
      if (!worker.alive || Date.now() - lastSeen.get(worker.id)! <= leaseMs) continue;
      lastSeen.set(worker.id, Infinity);
      raft.submit({ type: "expire", worker: worker.id, at: Date.now() }).catch(() => lastSeen.delete(worker.id));
    }
    // Applying the log never reads a clock, so an agent job past its deadline, or a write left waiting
    // too long, ends only when the orchestrator sends a sweep. One at a time; one that fails is sent
    // again on a later tick.
    if (!sweeping && queue.agentDue(Date.now())) {
      sweeping = true;
      raft.submit({ type: "sweep", at: Date.now() }).catch(() => {}).finally(() => (sweeping = false));
    }
  }

  // Every queue change goes through the orchestrator. Any other node passes it on.
  async function request(body: Record<string, unknown>): Promise<unknown> {
    if (!raft.isOrchestrator()) {
      const { orchestrator } = raft.status();
      if (!orchestrator || orchestrator === id) throw new HttpError(503, new NotOrchestrator(null).message);
      return (await post<{ result: unknown }>(`${peer(orchestrator)}/client`, body, 4000)).result;
    }
    if (body.members) return raft.changeMembers(body.members as { add?: string; remove?: string });
    const command = { ...body, at: Date.now() } as unknown as Command;
    if (typeof command.worker === "string") {
      lastSeen.set(command.worker, Date.now());
      if (command.type === "claim" && !queue.claimChangesState(command.worker)) return { task: null };
    }
    return raft.submit(command);
  }

  function send(res: ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    return JSON.parse(raw || "{}");
  }

  // The gateway writes each person's list from a source to both boards that own its partition,
  // and reads it back from either. GET /partitions/:p alone lists the partition, for catching up.
  async function partitionRoute(req: IncomingMessage, [, p, user, source]: RegExpExecArray): Promise<[number, unknown]> {
    const number = Number(p);
    if (number >= PARTITIONS) return [404, { error: "No such partition." }];
    if (!user) return req.method === "GET" ? [200, { entries: partitions.partition(number) }] : [405, { error: "Only GET." }];
    if (req.method === "GET") {
      const entry = partitions.get(number, user, source);
      return entry ? [200, entry] : [404, { error: "Not held here." }];
    }
    if (req.method !== "PUT") return [405, { error: "Only GET or PUT." }];
    const body: unknown = await readBody(req).catch(() => null);
    const { items, at } = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (!Array.isArray(items) || typeof at !== "number" || !partitions.plausible(at)) return [400, { error: "Send items as a list and at as a time that has passed." }];
    if (!partitions.put({ partition: number, user, source, items, at })) return [507, { error: "This board holds as many lists as it can." }];
    return [200, { stored: true }];
  }

  // Powered off from the dashboard: the board stops answering and stops working, like losing power.
  // Unlike a reboot it keeps what it had in memory, so an orchestrator powered on before another was
  // elected is still the orchestrator. It heard from nobody while off, so it starts every node's lease again.
  let off = false;

  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/power" && req.method === "POST") {
        const on = Boolean((await readBody(req)).on);
        if (on && off) {
          orchestratorTerm = -1;
          startWorker();
        }
        if (!on && !off) worker.abort();
        off = !on;
        return send(res, 200, { on });
      }
      // A board without power does not answer at all, so callers time out as they would.
      if (off) return void req.socket.destroy();
      // The gateway reads these to draw the cluster.
      if (path === "/status") return send(res, 200, raft.status());
      if (path === "/state") return send(res, 200, queue.state());
      // An agent job's whole run, which /state leaves out, for the gateway to show the job's owner.
      const agentJob = path.match(/^\/agent\/(J-\d+)$/);
      if (agentJob) {
        const detail = queue.agentJob(agentJob[1]);
        return detail ? send(res, 200, detail) : send(res, 404, { error: "No such agent job." });
      }
      if (path === "/reminders" && req.method === "GET") {
        const sid = new URL(req.url ?? "/", "http://localhost").searchParams.get("sid") ?? "";
        if (!/^[0-9a-f]{64}$/.test(sid)) return send(res, 400, { error: "A valid session is required." });
        return send(res, 200, { reminders: queue.reminders(sid) });
      }
      const partition = /^\/partitions\/(\d+)(?:\/([0-9a-f]{32})\/([a-z]+))?$/.exec(path);
      if (partition) return send(res, ...(await partitionRoute(req, partition)));
      if (path === "/raft/vote") return send(res, 200, raft.handleVote((await readBody(req)) as never));
      if (path === "/raft/append") return send(res, 200, raft.handleAppend((await readBody(req)) as never));
      if (path === "/client") return send(res, 200, { result: await request(await readBody(req)) });
      send(res, 404, { error: "Not found." });
    } catch (cause) {
      const status = cause instanceof HttpError ? cause.status : cause instanceof NotOrchestrator ? 503 : 500;
      send(res, status, { error: cause instanceof Error ? cause.message : "Node error." });
    }
  });
  // /client changes the members, /power turns the board off, and /state and /agent show what people's jobs
  // read in their apps (the gateway shows those only to their owners), so only peers and the gateway may reach a node:
  // loopback, on one laptop and on a board (where peers and the gateway arrive through the relay).
  server.listen(port, host);

  const timers = [setInterval(() => off || raft.tick(), 50), setInterval(checkLeases, 250), setInterval(partitions.prune, 60_000)];
  let worker = new AbortController();
  let stopped = false;

  // The worker runs until a Remove; then this node takes itself out of the members and stops.
  // Powering off aborts it mid-step, so its step goes back to the queue as a crash would.
  function startWorker(): void {
    const controller = (worker = new AbortController());
    // A board without power sends nothing, not even the heartbeats of a step it was on.
    const call = (body: Record<string, unknown>) => (off ? Promise.reject(new Error("Powered off.")) : request(body));
    void runWorker({ id, call, workMs, heartbeatMs: 500, signal: controller.signal }).then(async () => {
      if (controller.signal.aborted) return;
      while (!stopped) {
        try {
          await request({ members: { remove: id } });
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
      // An orchestrator removing itself has stepped down by the time its change commits, so it exits here too.
      // onRemoved is for one that commits its own removal some other way, say replaying it after a restart.
      process.exit(0);
    });
  }
  startWorker();

  // A new board asks the cluster's members for a place, until the orchestrator has added it.
  void (async () => {
    while (!stopped && !raft.status().members.length) {
      const others = (typeof seeds === "function" ? await seeds().catch(() => []) : seeds).filter((seed) => seed !== id);
      if (!others.length && typeof seeds !== "function") return;
      for (const seed of others) {
        try {
          await post(`${peer(seed)}/client`, { members: { add: id } }, 4000);
          return;
        } catch {
          // That member is down, or another board is joining. Ask the next one.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  })();

  return {
    raft,
    stop: () => {
      stopped = true;
      worker.abort();
      for (const timer of timers) clearInterval(timer);
      server.close();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const env = process.env;
  const id = env.NODE_ID ?? process.argv[2];
  if (!id || !(env.CLUSTER_PEERS || env.NODE_PORT)) {
    console.error("Usage: NODE_ID=Q-01 CLUSTER_PEERS=Q-01=http://127.0.0.1:4101,... node node.ts\n   or, on a board: NODE_ID=q-name NODE_PORT=4101 NODE_HOST=0.0.0.0 CLUSTER_JOIN_URL=<app>/api/cluster/join node node.ts");
    process.exit(1);
  }
  const ms = (name: string, fallback: number) => Number(env[name] ?? fallback);
  const list = (value?: string) => (value ? value.split(",").filter(Boolean) : undefined);
  const dataDir = env.CLUSTER_DATA ?? "data";
  // A board starting with nothing saved asks the gateway where to go: the cluster's members to
  // join, or, when there is no cluster yet and it asked first, to start one. While it waits to be
  // added it asks again each round; told to start a cluster after all (the founder it was sent to
  // never did), it restarts so it can. A board with a saved log rejoins as it was.
  let seeds: string[] | (() => Promise<string[]>) | undefined = list(env.CLUSTER_JOIN);
  let bootstrap = list(env.CLUSTER_BOOTSTRAP);
  const joinUrl = env.CLUSTER_JOIN_URL;
  if (joinUrl) {
    const others = async () => {
      const { join: members } = (await (await fetch(`${joinUrl}?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) })).json()) as { join?: string[] };
      return (members ?? []).filter((member) => member !== id);
    };
    const answers = (member: string) => fetch(`http://${member}:${env.NODE_PORT}/status`, { signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false);
    await setAsideDamagedLog(join(dataDir, `${id}.json`), others, answers, () => new Promise((resolve) => setTimeout(resolve, 10_000)));
  }
  // A board is in a cluster only if its saved log names members. One that heard from the
  // orchestrator while waiting to be added has saved a log without any, and still has to ask.
  const saved = fileStorage(join(dataDir, `${id}.json`)).load();
  const member = !!saved && (saved.snapshot.members.length > 0 || saved.log.some((entry) => entry.command.type === "config"));
  if (joinUrl && !member) {
    const target = async () => (await (await fetch(`${joinUrl}?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) })).json()) as { join?: string[]; bootstrap?: boolean };
    for (;;) {
      try {
        const first = await target();
        if (first.bootstrap) {
          // Raft only starts a new cluster from nothing, so a log without members is cleared first.
          rmSync(join(dataDir, `${id}.json`), { force: true });
          bootstrap = [id];
        }
        else if (!first.join?.length) throw new Error("no answer");
        break;
      } catch (cause) {
        console.error(`Cannot reach ${joinUrl} (${(cause as Error).message}). Trying again.`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    if (!bootstrap) {
      seeds = async () => {
        const next = await target();
        if (next.bootstrap) {
          // It was never a member, so its log holds nothing; cleared, the restart starts the cluster.
          console.log(`${id} is to start the cluster after all; restarting to do it.`);
          rmSync(join(dataDir, `${id}.json`), { force: true });
          process.exit(75);
        }
        return next.join ?? [];
      };
    }
    console.log(bootstrap ? `${id} starts a new cluster.` : `${id} asks the cluster for a place.`);
  }
  startNode({
    id,
    peers: Object.fromEntries((env.CLUSTER_PEERS ?? "").split(",").filter(Boolean).map((pair) => pair.split("="))),
    port: env.NODE_PORT ? Number(env.NODE_PORT) : undefined,
    host: env.NODE_HOST,
    join: seeds,
    dataDir,
    bootstrap,
    workMs: ms("WORK_MS", 3000),
    leaseMs: ms("LEASE_MS", 2000),
    heartbeatMs: ms("RAFT_HEARTBEAT_MS", 300),
    electionMs: [ms("RAFT_ELECTION_MIN_MS", 1500), ms("RAFT_ELECTION_MAX_MS", 3000)],
    sendTimeoutMs: ms("RAFT_SEND_TIMEOUT_MS", 500),
    preferred: env.RAFT_PREFERRED || undefined,
  });
}
