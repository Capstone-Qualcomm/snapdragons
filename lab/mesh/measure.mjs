// Run inside a board's node container (so it uses the same network and proxy settings as node.ts):
//   node measure.mjs <port> <id> [<id> ...]
// For each id: one cold GET /status (name lookup, connect, and any tunnel set-up) and WARM more on the
// same keep-alive connection. Prints one JSON line per id. ONCE=1 does a single 3 s attempt per id.
const [portText, ...ids] = process.argv.slice(2);
const warm = Number(process.env.WARM ?? 10);
const once = process.env.ONCE === "1";
const get = async (url, timeoutMs) => {
  const start = performance.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`status ${response.status}`);
  return performance.now() - start;
};
await Promise.all(ids.map(async (id) => {
  const url = `http://${id}:${portText}/status`;
  const result = { to: id };
  try {
    result.coldMs = Math.round(await get(url, once ? 3000 : 15000));
    if (!once) {
      const times = [];
      for (let i = 0; i < warm; i++) times.push(await get(url, 15000));
      times.sort((a, b) => a - b);
      Object.assign(result, { minMs: Math.round(times[0]), medianMs: Math.round(times[Math.floor(times.length / 2)]), maxMs: Math.round(times.at(-1)) });
    }
  } catch (cause) {
    result.error = String(cause.cause?.code || cause.cause?.message || cause.message || "failed");
  }
  console.log(JSON.stringify(result));
}));
