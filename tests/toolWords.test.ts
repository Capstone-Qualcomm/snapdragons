import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOLS } from "../backend/cluster/agentTools.ts";
import { ARG_WORDS, CLEARED, EMPTIED, TOOL_WORDS } from "../frontend/src/pages/Assistant/toolWords.ts";

// The Assistant page shows the agent's tools in words. A tool added to the backend without words here
// would show its raw name to the person, so these fail and say what to add to toolWords.ts.

const missing = (what: string, names: string[]) => `${what} in frontend/src/pages/Assistant/toolWords.ts:\n  ${names.join("\n  ")}`;

test("every agent tool has words on the Assistant page", () => {
  const without = TOOLS.filter((tool) => !TOOL_WORDS[tool.name]).map((tool) => tool.name);
  assert.deepEqual(without, [], missing("Add these tools to TOOL_WORDS", without));
});

test("the Assistant page has no words for a tool the backend no longer has", () => {
  const names = new Set(TOOLS.map((tool) => tool.name));
  const stale = Object.keys(TOOL_WORDS).filter((name) => !names.has(name));
  assert.deepEqual(stale, [], missing("Remove these tools from TOOL_WORDS", stale));
});

test("every argument of every change has a label on the approval card", () => {
  const without = TOOLS.filter((tool) => tool.write).flatMap((tool) => Object.keys(tool.params).filter((arg) => !ARG_WORDS[tool.name]?.[arg]).map((arg) => `${tool.name} ${arg}`));
  assert.deepEqual(without, [], missing("Add labels for these arguments to ARG_WORDS", without));
});

test("every argument that takes null says what null removes", () => {
  const without = TOOLS.flatMap((tool) => Object.entries(tool.params).filter(([arg, param]) => param.nullable && !CLEARED[tool.name]?.[arg]).map(([arg]) => `${tool.name} ${arg}`));
  assert.deepEqual(without, [], missing("Say what null means for these arguments in CLEARED", without));
});

test("the words for emptied text are for arguments a change still takes", () => {
  const stale = Object.entries(EMPTIED).flatMap(([name, args]) => Object.keys(args).filter((arg) => !TOOLS.find((tool) => tool.name === name && tool.write)?.params[arg]).map((arg) => `${name} ${arg}`));
  assert.deepEqual(stale, [], missing("Remove these arguments from EMPTIED", stale));
});
