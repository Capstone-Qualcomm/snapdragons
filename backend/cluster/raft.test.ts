import assert from "node:assert/strict";
import { test } from "node:test";
import { createQueue } from "./queue.ts";
import { createRaft } from "./raft.ts";
import type { Persisted, Raft } from "./raft.ts";

// A whole cluster in one process: a clock the test moves by hand, a network
// that can drop a node, and storage that survives a node being restarted.
// Nodes in `older` answer as a node from before pre-votes did: every vote request is a real vote.
function testCluster(ids: string[], { snapshotEvery = 300, older = new Set<string>(), preferred = undefined as string | undefined } = {}) {
  let time = 0;
  const nodes = new Map<string, { raft: Raft; queue: ReturnType<typeof createQueue> }>();
  const disks = new Map<string, Persisted>();
  const cutOff = new Set<string>();
  // Set to drop some messages, such as real votes, while still delivering the rest.
  const drop = { when: (_type: string, _body: Record<string, unknown>) => false };

  function start(id: string, bootstrap: string[] | undefined = ids) {
    const queue = createQueue();
    const raft = createRaft({
      id,
      bootstrap,
      machine: queue,
      snapshotEvery,
      preferred,
      now: () => time,
      storage: { load: () => structuredClone(disks.get(id) ?? null), save: (data) => disks.set(id, structuredClone(data)) },
      send: async (to, type, body) => {
        const target = nodes.get(to);
        if (!target || cutOff.has(id) || cutOff.has(to)) throw new Error("unreachable");
        const copy = structuredClone(body) as never as Record<string, unknown>;
        if (drop.when(type, copy)) throw new Error("dropped");
        if (older.has(to)) delete copy.preVote;
        const reply = type === "vote" ? target.raft.handleVote(copy as never) : target.raft.handleAppend(copy as never);
        return structuredClone(reply);
      },
    });
    nodes.set(id, { raft, queue });
    return raft;
  }

  // Each 50 ms step ticks every node, then lets the replies land.
  async function run(ms: number, each?: () => void) {
    for (let elapsed = 0; elapsed < ms; elapsed += 50) {
      time += 50;
      for (const { raft } of nodes.values()) raft.tick();
      await new Promise((resolve) => setImmediate(resolve));
      each?.();
    }
  }

  function orchestrator(): Raft | undefined {
    return [...nodes.entries()]
      .filter(([id, { raft }]) => !cutOff.has(id) && raft.isOrchestrator())
      .map(([, { raft }]) => raft)
      .sort((a, b) => b.status().term - a.status().term)[0];
  }

  async function elect(): Promise<Raft> {
    for (let attempt = 0; attempt < 100 && !orchestrator(); attempt++) await run(100);
    assert.ok(orchestrator(), "no orchestrator was elected");
    return orchestrator()!;
  }

  for (const id of ids) start(id);
  return { nodes, disks, cutOff, drop, start, run, orchestrator, elect, kill: (id: string) => nodes.delete(id), at: () => time };
}

const job = (name: string) => ({ type: "job", name, steps: ["a", "b"], at: 0 });
const jobNames = (queue: ReturnType<typeof createQueue>) => queue.state().jobs.map((entry) => entry.name);

test("one orchestrator per term, and the others follow it", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestratorsByTerm = new Map<number, Set<string>>();
  await cluster.run(8000, () => {
    for (const { raft } of cluster.nodes.values()) {
      const { role, term, id } = raft.status();
      if (role === "orchestrator") orchestratorsByTerm.set(term, (orchestratorsByTerm.get(term) ?? new Set()).add(id));
    }
  });

  assert.ok(orchestratorsByTerm.size >= 1);
  for (const orchestrators of orchestratorsByTerm.values()) assert.equal(orchestrators.size, 1);
  const orchestrator = cluster.orchestrator()!.status();
  for (const { raft } of cluster.nodes.values()) assert.equal(raft.status().orchestrator, orchestrator.id);
});

test("a command resolves once a majority has it, and every node applies it", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  const result = orchestrator.submit(job("refresh"));
  await cluster.run(400);

  assert.equal(((await result) as { name: string }).name, "refresh");
  for (const { queue } of cluster.nodes.values()) assert.deepEqual(jobNames(queue), ["refresh"]);
});

test("a command the queue refuses rejects its client, and the next one still commits everywhere", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  let outcome = "pending";
  orchestrator.submit({ type: "plan", scenario: "none", prompt: "", at: 0 }).then(() => (outcome = "resolved"), (cause) => (outcome = cause.message));
  await cluster.run(400);
  assert.equal(outcome, "No scenario none.");

  const result = orchestrator.submit(job("refresh"));
  await cluster.run(400);
  assert.equal(((await result) as { name: string }).name, "refresh");
  for (const { queue } of cluster.nodes.values()) assert.deepEqual(jobNames(queue), ["refresh"]);
});

test("nothing commits without a majority", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  for (const { raft } of cluster.nodes.values()) if (raft !== orchestrator) cluster.cutOff.add(raft.status().id);
  let committed = false;
  orchestrator.submit(job("lonely")).then(() => (committed = true), () => {});
  await cluster.run(1000);

  assert.equal(committed, false);
  assert.equal(orchestrator.status().commitIndex < orchestrator.status().lastIndex, true);
});

test("an orchestrator whose workers all die steps down once the longest election timeout passes, and one is elected when a worker is back", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  const id = orchestrator.status().id;
  const workers = ["Q-01", "Q-02", "Q-03"].filter((node) => node !== id);
  for (const worker of workers) cluster.kill(worker);

  // It last heard from them at most one 300 ms heartbeat ago, and waits 3000 ms.
  await cluster.run(2500);
  assert.equal(orchestrator.isOrchestrator(), true);
  await cluster.run(600);
  assert.equal(orchestrator.isOrchestrator(), false);
  assert.equal(orchestrator.status().orchestrator, null);
  let rejected = false;
  await orchestrator.submit(job("too late")).catch(() => (rejected = true));
  assert.equal(rejected, true);

  // Restarted from its saved log, one worker makes a majority again.
  cluster.start(workers[0]);
  await cluster.elect();
  await cluster.run(500);
  const leader = cluster.orchestrator()!;
  await leader.submit(job("after"));
  await cluster.run(500);
  assert.ok([...cluster.nodes.values()].every(({ queue }) => jobNames(queue).includes("after")));
});

test("an orchestrator cut off from the others steps down, and the others' new orchestrator leads it once it is back", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const old = await cluster.elect();
  const id = old.status().id;
  cluster.cutOff.add(id);
  await cluster.run(3500);
  assert.equal(old.isOrchestrator(), false);
  const fresh = cluster.orchestrator()!;
  assert.notEqual(fresh.status().id, id);

  cluster.cutOff.delete(id);
  await cluster.run(1000);
  assert.equal(old.status().orchestrator, fresh.status().id);
  assert.equal(fresh.isOrchestrator(), true);
});

test("a node cut off from the others keeps its term, and once it is back the orchestrator stays", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  await cluster.run(500);
  const { id, term } = orchestrator.status();
  const cut = ["Q-01", "Q-02", "Q-03"].find((node) => node !== id)!;
  cluster.cutOff.add(cut);
  // Many election timeouts (1.5 to 3 s each) on its own.
  await cluster.run(30_000);
  assert.equal(cluster.nodes.get(cut)!.raft.status().term, term);

  cluster.cutOff.delete(cut);
  await cluster.run(2000);
  assert.deepEqual([orchestrator.isOrchestrator(), orchestrator.status().term], [true, term]);
  assert.equal(cluster.nodes.get(cut)!.raft.status().orchestrator, id);
});

test("two nodes of five keep their term while the other three are down, and elect one once a third is back", async () => {
  const ids = ["Q-01", "Q-02", "Q-03", "Q-04", "Q-05"];
  const cluster = testCluster(ids);
  await cluster.elect();
  await cluster.run(500);
  for (const id of ids.slice(2)) cluster.kill(id);
  await cluster.run(4000);
  const terms = ids.slice(0, 2).map((id) => cluster.nodes.get(id)!.raft.status().term);
  await cluster.run(60_000);
  assert.deepEqual(ids.slice(0, 2).map((id) => cluster.nodes.get(id)!.raft.status().term), terms);
  assert.equal(cluster.orchestrator(), undefined);

  cluster.start("Q-03");
  const orchestrator = await cluster.elect();
  assert.ok(orchestrator.status().term <= Math.max(...terms) + 2, `term ${orchestrator.status().term} after ${terms}`);
});

test("a pre-vote changes nothing on the node asked, and is refused while it hears from an orchestrator or has a newer log", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  await cluster.run(500);
  const worker = [...cluster.nodes.values()].map(({ raft }) => raft).find((raft) => raft !== orchestrator)!;
  const before = worker.status();
  const ask = (lastIndex = before.lastIndex) => worker.handleVote({ term: before.term + 1, candidate: "Q-09", lastIndex, lastTerm: before.term, preVote: true });
  assert.equal(ask().granted, false, "it heard from the orchestrator moments ago");

  for (const id of ["Q-01", "Q-02", "Q-03"]) cluster.cutOff.add(id);
  await cluster.run(1600);
  const quiet = worker.status();
  assert.equal(ask(quiet.lastIndex).granted, true);
  assert.equal(ask(quiet.lastIndex - 1).granted, false, "its log is newer than the candidate's");
  const after = worker.status();
  assert.deepEqual([after.term, after.votedFor], [quiet.term, quiet.votedFor]);
});

test("boards left as candidates after a failed election still elect an orchestrator", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const first = await cluster.elect();
  await cluster.run(500);
  cluster.kill(first.status().id);
  // Pre-votes get through, real votes are lost: every election fails and both boards stay candidates.
  cluster.drop.when = (type, body) => type === "vote" && !body.preVote;
  await cluster.run(20_000);
  assert.equal(cluster.orchestrator(), undefined);
  assert.ok([...cluster.nodes.values()].some(({ raft }) => raft.status().role === "candidate"));

  cluster.drop.when = () => false;
  const orchestrator = await cluster.elect();
  assert.notEqual(orchestrator.status().id, first.status().id);
});

test("a node from before pre-votes still helps elect an orchestrator: its real vote counts", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"], { older: new Set(["Q-02", "Q-03"]) });
  const orchestrator = await cluster.elect();
  await cluster.run(500);
  await orchestrator.submit(job("mixed"));
  await cluster.run(500);
  for (const { queue } of cluster.nodes.values()) assert.deepEqual(jobNames(queue), ["mixed"]);
});

test("a node with an out-of-date log cannot become orchestrator", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const first = await cluster.elect();
  const [behind, other] = ["Q-01", "Q-02", "Q-03"].filter((id) => id !== first.status().id);
  cluster.cutOff.add(behind);
  const result = first.submit(job("only on two"));
  await cluster.run(400);
  await result;

  // The orchestrator dies and the node that missed the entry comes back. Only the
  // node that has the entry can win, because the other will not vote for a shorter log.
  cluster.kill(first.status().id);
  cluster.cutOff.delete(behind);
  const second = await cluster.elect();
  assert.equal(second.status().id, other);
  await cluster.run(500);
  assert.deepEqual(jobNames(cluster.nodes.get(behind)!.queue), ["only on two"]);
});

test("the vote check compares the last term first, then length", () => {
  const raft = createRaft({
    id: "Q-01",
    bootstrap: ["Q-01", "Q-02"],
    machine: createQueue(),
    storage: { load: () => null, save: () => {} },
    send: async () => ({}),
  });
  // Q-01 has one entry from term 0.
  assert.equal(raft.handleVote({ term: 1, candidate: "Q-02", lastIndex: 0, lastTerm: 0 }).granted, false);
  assert.equal(raft.handleVote({ term: 1, candidate: "Q-02", lastIndex: 1, lastTerm: 0 }).granted, true);
  // Already voted in term 1.
  assert.equal(raft.handleVote({ term: 1, candidate: "Q-03", lastIndex: 5, lastTerm: 0 }).granted, false);
});

test("a node that falls behind is brought up to date", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  const behind = ["Q-01", "Q-02", "Q-03"].find((id) => id !== orchestrator.status().id)!;
  cluster.cutOff.add(behind);
  for (let n = 1; n <= 5; n++) void orchestrator.submit(job(`refresh ${n}`));
  await cluster.run(500);
  assert.deepEqual(jobNames(cluster.nodes.get(behind)!.queue), []);

  cluster.cutOff.delete(behind);
  await cluster.run(1000);
  assert.equal(cluster.nodes.get(behind)!.raft.status().lastIndex, orchestrator.status().lastIndex);
  assert.equal(jobNames(cluster.nodes.get(behind)!.queue).length, 5);
});

test("entries an old orchestrator never committed are replaced by the new orchestrator's", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const old = await cluster.elect();
  const oldId = old.status().id;
  cluster.cutOff.add(oldId);
  void old.submit(job("never committed")).catch(() => {});
  const fresh = await cluster.elect();
  assert.notEqual(fresh.status().id, oldId);
  const result = fresh.submit(job("committed"));
  await cluster.run(400);
  await result;

  cluster.cutOff.delete(oldId);
  await cluster.run(1000);
  assert.equal(old.isOrchestrator(), false);
  assert.deepEqual(jobNames(cluster.nodes.get(oldId)!.queue), ["committed"]);
});

test("committed work survives the orchestrator dying", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const first = await cluster.elect();
  const result = first.submit(job("refresh"));
  await cluster.run(400);
  await result;

  cluster.kill(first.status().id);
  const second = await cluster.elect();
  const queue = cluster.nodes.get(second.status().id)!.queue;
  assert.deepEqual(jobNames(queue), ["refresh"]);
  assert.equal(queue.state().tasks.length, 2);
});

test("the whole cluster restarts from what each node saved", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  const result = orchestrator.submit(job("before the restart"));
  await cluster.run(400);
  await result;
  const term = orchestrator.status().term;

  for (const id of ["Q-01", "Q-02", "Q-03"]) cluster.kill(id);
  for (const id of ["Q-01", "Q-02", "Q-03"]) cluster.start(id);
  const next = await cluster.elect();
  await cluster.run(500);

  assert.ok(next.status().term > term);
  for (const { queue } of cluster.nodes.values()) assert.deepEqual(jobNames(queue), ["before the restart"]);
});

test("a node is added and removed through the log, one change at a time", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const orchestrator = await cluster.elect();
  await cluster.run(300);
  cluster.start("Q-04", undefined);

  const adding = orchestrator.changeMembers({ add: "Q-04" });
  await assert.rejects(orchestrator.changeMembers({ add: "Q-05" }), /Another membership change/);
  await cluster.run(500);
  await adding;
  assert.deepEqual(orchestrator.status().members, ["Q-01", "Q-02", "Q-03", "Q-04"]);
  assert.deepEqual(cluster.nodes.get("Q-04")!.raft.status().members, ["Q-01", "Q-02", "Q-03", "Q-04"]);

  // The orchestrator removes itself: once that commits it steps down and the rest elect a new one.
  const oldId = orchestrator.status().id;
  const removing = orchestrator.changeMembers({ remove: oldId });
  await cluster.run(500);
  await removing;
  assert.equal(orchestrator.isOrchestrator(), false);
  cluster.kill(oldId);
  const next = await cluster.elect();
  assert.equal(next.status().members.includes(oldId), false);
  assert.equal(next.status().members.length, 3);
});

test("a removed orchestrator restarted by hand cannot unseat the one that replaced it", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"]);
  const old = await cluster.elect();
  const oldId = old.status().id;
  await cluster.run(300);
  const removing = old.changeMembers({ remove: oldId });
  await cluster.run(500);
  await removing;
  cluster.kill(oldId);
  const next = await cluster.elect();
  const { id, term } = next.status();

  // Its saved log removes it, so nobody sends it heartbeats and it keeps asking for votes.
  cluster.start(oldId, undefined);
  await cluster.run(5000);
  assert.equal(next.isOrchestrator(), true);
  assert.deepEqual([next.status().id, next.status().term], [id, term]);
});

test("the last member cannot be removed, and the cluster keeps working", async () => {
  const cluster = testCluster(["Q-01"]);
  const orchestrator = await cluster.elect();
  await cluster.run(300);

  // Raced against the clock, so a removal that hangs fails the test instead of the run.
  const removal = orchestrator.changeMembers({ remove: "Q-01" }).then(() => "removed", (cause: Error) => cause.message);
  assert.match(await Promise.race([removal, cluster.run(300).then(() => "still waiting")]), /last node/);
  assert.deepEqual(orchestrator.status().members, ["Q-01"]);
  const queued = orchestrator.submit(job("after"));
  await cluster.run(100);
  await queued;
  assert.deepEqual(jobNames(cluster.nodes.get("Q-01")!.queue), ["after"]);
});

test("a node too far behind gets a snapshot instead of the whole log", async () => {
  const cluster = testCluster(["Q-01", "Q-02", "Q-03"], { snapshotEvery: 5 });
  const orchestrator = await cluster.elect();
  const behind = ["Q-01", "Q-02", "Q-03"].find((id) => id !== orchestrator.status().id)!;
  cluster.cutOff.add(behind);
  for (let n = 1; n <= 12; n++) void orchestrator.submit(job(`refresh ${n}`));
  await cluster.run(500);
  assert.ok(cluster.disks.get(orchestrator.status().id)!.snapshot.index > 0);

  cluster.cutOff.delete(behind);
  await cluster.run(1000);
  assert.equal(jobNames(cluster.nodes.get(behind)!.queue).length, 12);
  assert.equal(cluster.nodes.get(behind)!.raft.status().lastIndex, orchestrator.status().lastIndex);
});

test("the preferred node leads whenever it is up: another leads only while it is down, and hands back once it returns", async () => {
  const cluster = testCluster(["A", "B", "C", "D", "E"], { preferred: "E" });
  await cluster.elect();
  await cluster.run(3000);
  assert.equal(cluster.orchestrator()?.status().id, "E");
  assert.ok([...cluster.nodes.values()].every(({ raft }) => raft.status().orchestrator === "E"));
  await cluster.orchestrator()!.submit(job("before"));

  cluster.cutOff.add("E");
  await cluster.run(12_000);
  const stand = cluster.orchestrator()!;
  assert.notEqual(stand.status().id, "E");
  await stand.submit(job("while E was down"));
  await cluster.run(3000);
  assert.equal(cluster.orchestrator()?.status().id, stand.status().id, "no handover to a node that is down");

  cluster.cutOff.delete("E");
  await cluster.run(5000);
  assert.equal(cluster.orchestrator()?.status().id, "E");
  await cluster.orchestrator()!.submit(job("after"));
  await cluster.run(1000);
  for (const [id, { queue }] of cluster.nodes) assert.deepEqual(jobNames(queue), ["before", "while E was down", "after"], id);
});

test("without a preferred node nothing hands over", async () => {
  const cluster = testCluster(["A", "B", "C"]);
  const first = await cluster.elect();
  await cluster.run(5000);
  assert.equal(cluster.orchestrator(), first);
});

test("the handover to the preferred node succeeds while commands keep coming: one election, no gap", async () => {
  const cluster = testCluster(["A", "B", "C", "D", "E"], { preferred: "E" });
  await cluster.elect();
  await cluster.run(3000);
  cluster.cutOff.add("E");
  await cluster.run(12_000);
  assert.notEqual(cluster.orchestrator()?.status().id, "E");
  const termBefore = cluster.orchestrator()!.status().term;
  cluster.cutOff.delete("E");
  let leaderless = 0;
  let longest = 0;
  let n = 0;
  await cluster.run(6000, () => {
    const current = cluster.orchestrator();
    leaderless = current ? 0 : leaderless + 50;
    longest = Math.max(longest, leaderless);
    if (current && n % 2 === 0) current.submit(job(`load ${n}`)).catch(() => {});
    n++;
  });
  assert.equal(cluster.orchestrator()?.status().id, "E");
  assert.equal(cluster.orchestrator()!.status().term, termBefore + 1, "one election");
  assert.ok(longest < 1500, `no orchestrator for ${longest} ms`);
});
