import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeOrders, rankRows, rowOf } from "./rankList.ts";
import type { Row } from "./rankList.ts";

const rows = (count: number): Row[] => Array.from({ length: count }, (_, index) => ({ id: String(index), source: "slack" }));
// A model that ranks every prompt's rows by id, highest first, and counts its calls.
function reversing() {
  const prompts: string[][] = [];
  const complete = async (messages: Array<{ content: string }>) => {
    const ids = (JSON.parse(messages[1].content) as Row[]).map((row) => row.id);
    prompts.push(ids);
    return JSON.stringify({ order: [...ids].sort((a, b) => Number(b) - Number(a)) });
  };
  return { prompts, complete };
}

test("a list of up to 100 rows is one prompt", async () => {
  const model = reversing();
  assert.deepEqual(await rankRows(rows(3), model.complete), ["2", "1", "0"]);
  assert.equal(model.prompts.length, 1);
});

test("a longer list is ranked in batches, then its leaders are compared across batches", async () => {
  const model = reversing();
  const order = await rankRows(rows(250), model.complete);
  assert.equal(model.prompts.length, 4);
  assert.deepEqual(model.prompts.map((prompt) => prompt.length), [100, 100, 50, 99]);
  assert.equal(new Set(order).size, 250);
  // The model put the last batch's leaders first when it compared them.
  assert.equal(order[0], "249");
});

test("merging puts the leaders first and interleaves the rest by place in their batch", () => {
  assert.deepEqual(mergeOrders([["a", "b", "c"]], []), ["a", "b", "c"]);
  const orders = [Array.from({ length: 60 }, (_, index) => `a${index}`), Array.from({ length: 60 }, (_, index) => `b${index}`)];
  const merged = mergeOrders(orders, [...orders[1].slice(0, 50), ...orders[0].slice(0, 50)]);
  assert.equal(merged[0], "b0");
  assert.deepEqual(merged.slice(100, 104), ["a50", "b50", "a51", "b51"]);
});

test("a row from a source's own list keeps Today's key, and never the source's id or link", () => {
  const { row, key } = rowOf("jira", { key: "APP-1", summary: "Fix it", status: "In Progress", issueType: "Bug", updated: "2026-12-01T00:00:00Z", url: "https://x", sprints: ["S1"], labels: [] }, "7");
  assert.equal(key, "jira:APP-1");
  assert.deepEqual(row, { id: "7", source: "jira", updatedAt: Date.parse("2026-12-01T00:00:00Z"), summary: "Fix it", status: "In Progress", type: "Bug", sprints: ["S1"], labels: [] });
});
