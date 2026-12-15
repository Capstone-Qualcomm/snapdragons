import assert from "node:assert/strict";
import { test } from "node:test";
import { createPartitionStore, ownersOf, partitionOf, partitionsOf, PARTITIONS, REPLICAS, userKey } from "./partition.ts";

const four = ["Q-01", "Q-02", "Q-03", "Q-04"];
const sources = ["jira", "slack", "github", "outlook", "teams"];

test("a person and source always map to the same partition, in range", () => {
  for (const source of sources) {
    const partition = partitionOf("user-a", source);
    assert.equal(partitionOf("user-a", source), partition);
    assert.ok(Number.isInteger(partition) && partition >= 0 && partition < PARTITIONS);
  }
});

test("each partition has two different owners, primary first, the same in any member order", () => {
  for (let partition = 0; partition < PARTITIONS; partition++) {
    const owners = ownersOf(partition, four);
    assert.equal(owners.length, REPLICAS);
    assert.notEqual(owners[0], owners[1]);
    assert.deepEqual(ownersOf(partition, [...four].reverse()), owners);
  }
});

test("with fewer members than replicas, every member keeps the partition", () => {
  assert.deepEqual(ownersOf(3, ["Q-01"]), ["Q-01"]);
  assert.deepEqual(ownersOf(3, []), []);
});

test("adding a board only moves copies onto that board", () => {
  const five = [...four, "Q-05"];
  for (let partition = 0; partition < PARTITIONS; partition++) {
    const before = ownersOf(partition, four);
    const after = ownersOf(partition, five);
    for (const owner of after.filter((member) => !before.includes(member))) assert.equal(owner, "Q-05");
  }
});

test("removing a board only moves the copies it had", () => {
  const three = four.filter((member) => member !== "Q-02");
  for (let partition = 0; partition < PARTITIONS; partition++) {
    const before = ownersOf(partition, four);
    const after = ownersOf(partition, three);
    if (!before.includes("Q-02")) assert.deepEqual(after, before);
  }
});

test("every board keeps some partitions, and together they hold each one twice", () => {
  const held = four.map((member) => partitionsOf(member, four));
  for (const partitions of held) assert.ok(partitions.length > 0);
  assert.equal(held.flat().length, PARTITIONS * REPLICAS);
});

test("a user key is stable for a sid and secret, and does not contain the sid", () => {
  const sid = "a".repeat(64);
  assert.equal(userKey(sid, "secret"), userKey(sid, "secret"));
  assert.notEqual(userKey(sid, "secret"), userKey(sid, "other"));
  assert.ok(!userKey(sid, "secret").includes(sid.slice(0, 8)));
});

const user = "b".repeat(32);
const entry = (at: number, items: unknown[] = ["JIRA-1"]) => ({ partition: 4, user, source: "jira", items, at });

test("a store gives back what was put, and lists it under its partition", () => {
  const store = createPartitionStore({ now: () => 1000 });
  assert.equal(store.put(entry(1000)), true);
  assert.deepEqual(store.get(4, user, "jira"), entry(1000));
  assert.equal(store.get(4, user, "slack"), undefined);
  assert.deepEqual(store.partition(4), [entry(1000)]);
  assert.deepEqual(store.partition(5), []);
});

test("a store keeps the newer copy when an older one arrives late", () => {
  const store = createPartitionStore({ now: () => 2000 });
  store.put(entry(2000, ["new"]));
  store.put(entry(1500, ["old"]));
  assert.deepEqual(store.get(4, user, "jira")?.items, ["new"]);
});

test("a store drops a list once it is older than keepMs", () => {
  let now = 0;
  const store = createPartitionStore({ keepMs: 100, now: () => now });
  store.put(entry(0));
  now = 101;
  assert.equal(store.get(4, user, "jira"), undefined);
  assert.deepEqual(store.partition(4), []);
});

test("a full store refuses a new list but still takes a newer copy of one it holds", () => {
  const store = createPartitionStore({ maxEntries: 1, now: () => 10 });
  assert.equal(store.put(entry(5)), true);
  assert.equal(store.put({ ...entry(5), source: "slack" }), false);
  assert.equal(store.put(entry(10, ["fresh"])), true);
  assert.deepEqual(store.get(4, user, "jira")?.items, ["fresh"]);
});

test("changing what a store returned does not change what it holds", () => {
  const store = createPartitionStore({ now: () => 0 });
  store.put(entry(0));
  store.get(4, user, "jira")!.items.push("changed");
  assert.deepEqual(store.get(4, user, "jira")?.items, ["JIRA-1"]);
});

test("a store ignores a list timed further ahead than its clock allows, so it cannot pin a key", () => {
  const store = createPartitionStore({ maxAheadMs: 50, now: () => 1000 });
  assert.equal(store.plausible(1040), true);
  assert.equal(store.plausible(2000), false);
  store.put(entry(1_000_000, ["future"]));
  assert.equal(store.get(4, user, "jira"), undefined);
  store.put(entry(1000, ["now"]));
  assert.deepEqual(store.get(4, user, "jira")?.items, ["now"]);
});

test("a list already older than the store keeps is not one it will take, so a board with a wrong clock refuses it", () => {
  const store = createPartitionStore({ keepMs: 100, now: () => 1000 });
  assert.equal(store.plausible(900), true);
  assert.equal(store.plausible(899), false);
});
