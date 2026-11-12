import assert from "node:assert/strict";
import { test } from "node:test";
import { ownersOf, partitionOf, partitionsOf, PARTITIONS, REPLICAS, userKey } from "./partition.ts";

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
