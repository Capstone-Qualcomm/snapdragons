import { MAX_OBSERVATION } from "../agent.ts";
import type { ToolSpec } from "../agent.ts";
import type { Json } from "../plan.ts";

// What every app's tools are made with: how a tool calls its source, how a source's refusal or
// failure comes back, how ids are checked before they go into a path, and how a result is written
// for the model and given a part at a time when it is long. Each app's tools are in tools/<app>.ts;
// agentTools.ts gathers them and runs them.

export type { Json };

// How a tool reaches a source: a GET, or with a body a POST of it as JSON.
export type ToolContext = { fetchSource: (source: string, path: string, body?: Record<string, Json>) => Promise<Response> };
// check says why arguments of the right types are still not ones the source should be sent, or null.
export type Tool = ToolSpec & { run: (args: Record<string, Json>, ctx: ToolContext) => Promise<string>; check?: (args: Record<string, Json>) => string | null };

// Each source by name, as the person sees it.
export const TITLES: Record<string, string> = { jira: "Jira", github: "GitHub", slack: "Slack", outlook: "Outlook", teams: "Teams", notion: "Notion" };

// The most text a write may send, the same whether the Assistant's prepare route drafted it or the
// agent proposed it.
export const MAX_TEXT = 65_536;

// A check for text a write sends: not empty, so nothing is posted blank, and no longer than max, by
// default as long as the Assistant's prepare route lets a draft be. blank lets a field be emptied, like
// an issue's description; left out, the text is not checked at all.
export const textWithin = (name: string, { max = MAX_TEXT, blank = false }: { max?: number; blank?: boolean } = {}) => (args: Record<string, Json>) => {
  if (args[name] === undefined || args[name] === null) return null;
  const text = String(args[name]);
  if (!blank && !text.trim()) return `${name} must not be empty.`;
  return text.length > max ? `${name} must be at most ${max.toLocaleString("en-US")} characters.` : null;
};

// A source's refusal or failure, in its own words where it gave some, with the status to pass on.
// unknown is set when the request may have reached the source and no clear answer came back (no
// answer, a timeout, a 5xx, a body that could not be read): a write sent then may or may not have been
// made. A 4xx is the source refusing, so nothing was done.
export class SourceError extends Error {
  status: number;
  unknown: boolean;
  constructor(message: string, status: number, unknown = false) {
    super(message);
    this.status = status;
    this.unknown = unknown;
  }
}

// Errors fetch gives when the connection was never made, so nothing was sent.
const NOT_SENT = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"];

// The source's answer, or its own words for why not: "Slack is not connected. Connect Slack."
// A tool and a refresh's fetch both load a source this way.
export async function call(ctx: ToolContext, source: string, path: string, body?: Record<string, Json>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await ctx.fetchSource(source, path, body);
  } catch (cause) {
    const code = ((cause as Error).cause as { code?: unknown } | undefined)?.code;
    throw new SourceError(`The ${TITLES[source]} backend could not be reached.`, 502, !NOT_SENT.includes(code as string));
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const refused = response.status >= 400 && response.status < 500;
  if (!response.ok) throw new SourceError(typeof data?.error === "string" ? data.error : `${TITLES[source]} answered with HTTP ${response.status}.`, response.status, !refused);
  if (!data) throw new SourceError(`${TITLES[source]} answered with something other than JSON.`, 502, true);
  return data;
}

// A write's call. When it may have been made, the error says so in the tool's own words (unsure), so
// the person checks the app instead of asking again and having it made twice.
export async function send(ctx: ToolContext, source: string, path: string, body: Record<string, Json>, unsure: string): Promise<Record<string, unknown>> {
  try {
    return await call(ctx, source, path, body);
  } catch (cause) {
    if (cause instanceof SourceError && cause.unknown) throw new SourceError(`${unsure}: check ${TITLES[source]}. ${cause.message}`, cause.status, true);
    throw cause;
  }
}

export function listIn<T>(data: Record<string, unknown>, key: string, source: string): T[] {
  if (!Array.isArray(data[key])) throw new SourceError(`${TITLES[source]} answered without its ${key}.`, 502);
  return data[key] as T[];
}

// An id that goes into a source's path, checked against the shape that source gives its ids, so
// nothing the model read can point the call at another route. Encoded, since it goes in a path.
export function pathId(value: Json, shape: RegExp, what: string): string {
  if (typeof value !== "string" || !shape.test(value)) throw new Error(what);
  return encodeURIComponent(value);
}

// An item's link, parsed as a browser would read it, when it is https and on one of hosts: "slack.com"
// is that host only, ".slack.com" any host under it. null for anything else, so the caller treats the
// value as an id, whose shape check then refuses a link to anywhere else.
export function linkIn(value: Json | undefined, hosts: string[]): URL | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  const allowed = hosts.some((host) => (host.startsWith(".") ? url.hostname.endsWith(host) : url.hostname === host));
  return url.protocol === "https:" && allowed ? url : null;
}

// Who the person is in an app, for a tool whose queries need their id there. The prompt's "About the
// person" block already names them in each app, but not by these ids.
export const youAre = (name: string, idName: string, id: string) => `You are ${name} (${idName} ${id}).`;

// A write's outcome: what was done, to what by its human name, and the link last when there is one.
export const outcome = (said: string, url?: unknown) => (typeof url === "string" && url ? `${said}: ${url}` : `${said}.`);

// Only the arguments given, so a field left out is left as it is.
export const given = (args: Record<string, Json>, names: string[]): Record<string, Json> => Object.fromEntries(names.filter((name) => args[name] !== undefined).map((name) => [name, args[name]]));

// A date or time the model wrote, like 2026-12-01 (midnight UTC) or 2026-12-01T09:00:00Z, as
// milliseconds since 1970. A time needs its zone, so it means the same to every app.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
export function timeIn(value: Json, name: string): number {
  const ms = typeof value === "string" && DATE_TIME.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) throw new Error(`${name} must be a date like 2026-12-01 or a time like 2026-12-01T09:00:00Z.`);
  return ms;
}

// An item's link at the end of its line, when it has one.
export const withLink = (url: unknown) => (typeof url === "string" && url ? ` | ${url}` : "");

// Whitespace folded, for text shown on one line.
export const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

// The longest query a tool sends, by kind: a search in the app's own language (JQL, GitHub's or
// Slack's search syntax, Outlook's or Microsoft Search's), words matched against titles or names,
// and a person's name to look up. No app's backend takes less than these.
export const QUERY_MAX = { search: 500, words: 200, name: 100 } as const;
export type QueryKind = keyof typeof QUERY_MAX;
const QUERY_NOUN: Record<QueryKind, string> = { search: "a search", words: "words", name: "a name" };

// A query as it is sent: on one line, trimmed, and for a name without a leading @.
export function queryIn(args: Record<string, Json>, name: string, kind: QueryKind): string {
  const query = oneLine(args[name]);
  return kind === "name" ? query.replace(/^@/, "") : query;
}

// A check for the query argument called name: there (when required) and within its kind's limit.
export const queryWithin = (name: string, kind: QueryKind, required = true) => (args: Record<string, Json>) => {
  const length = queryIn(args, name, kind).length;
  const max = QUERY_MAX[kind];
  if (required && (!length || length > max)) return `${name} must be ${QUERY_NOUN[kind]} of 1 to ${count(max)} characters.`;
  return length > max ? `${name} must be at most ${count(max)} characters.` : null;
};

// Folded and cut to n characters, for a snippet.
export function snip(value: unknown, n: number): string {
  const text = oneLine(value);
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

export function when(value: unknown): string {
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? "unknown time" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const count = (n: number) => n.toLocaleString("en-US");

// A chat message as the Slack and Teams backends list one, and its line for the model.
export type ChatMessage = { id: string; kind?: string; from: string; where?: string; text: string; sentAt: string };

export const chatLine = (message: ChatMessage) => `${message.id} | ${message.kind === "dm" ? "direct message" : "mention"} from ${message.from} in ${message.where} | ${when(message.sentAt)} | ${snip(message.text, 300)}`;

// A result longer than the model is shown is given a part at a time. The model reads on by calling
// again with skip, so the source is asked the same thing each time and the gateway drops what was
// already shown. skip counts items in a list and characters in one long text.
export type Unit = "items" | "characters";
// A list of more than 10,000 items is not read through; a text can be long, but not without end.
const SKIP_MAX: Record<Unit, number> = { items: 10_000, characters: 1_000_000 };

// The last line of a part: which part this is and, if there is more, exactly how to read on.
function partLine(unit: Unit, first: number, last: number, total: number): string {
  const range = `Showing ${unit} ${count(first)}–${count(last)} of ${count(total)}`;
  return last < total ? `${range}. Call again with "skip": ${last} to read on.` : `${range}: the end.`;
}

// Room kept for the last line, so the cut the loop and the queue make at MAX_OBSERVATION never takes
// it: no number in it can be longer than total + 1, and the "read on" form is the longer one.
const partLineRoom = (unit: Unit, total: number) => partLine(unit, total, total, total + 1).length + 1;

// A read tool whose result can be long: it takes skip, checked before the source is asked.
export function paged(unit: Unit, tool: Tool): Tool {
  return {
    ...tool,
    description: `${tool.description} Long results come in parts: the last line says how to read on.`,
    params: { ...tool.params, skip: { type: "number", description: `How many ${unit} to skip, as the last result's last line says. Leave out for the start.` } },
    run(args, ctx) {
      const skip = args.skip ?? 0;
      if (!Number.isInteger(skip) || (skip as number) < 0 || (skip as number) > SKIP_MAX[unit]) throw new Error(`skip must be a whole number from 0 to ${count(SKIP_MAX[unit])}.`);
      return tool.run(args, ctx);
    },
  };
}

// What a list the app cut short says under its count: which items these are, and how to reach the
// rest. total is how many there are in all, or null when the app says only that there are more.
export function moreThan(shown: number, total: number | null, reach: string, which = "first"): string {
  return `These are only the ${which} ${count(shown)}${total === null ? "; there are more" : ` of ${count(total)}`}: ${reach}.`;
}

// How a search cut short reaches the rest.
export const NARROW = "narrow the search to see the others";

// What a time-paged read says when there are older messages than it gave.
export const older = (before: string) => `There are older messages: call again with "before": "${before}" to read them.`;

// One entry per item from skip on, as many as fit in what the model is shown, under the count and any
// notes (like moreThan's). When it stops short, or starts past the first, the last line says which
// items these are and how to read on.
export function entries<T>(items: T[], entry: (item: T) => string, noun: string, skip: Json = 0, notes: string[] = []): string {
  const from = Number(skip);
  if (!items.length) return [`No ${noun}.`, ...notes].join("\n");
  if (from >= items.length) return [`There are only ${count(items.length)} ${noun}.`, ...notes].join("\n");
  const header = [from ? `${count(items.length)} ${noun}, from item ${count(from + 1)}:` : `${count(items.length)} ${noun}:`, ...notes].join("\n");
  let room = MAX_OBSERVATION - header.length - partLineRoom("items", items.length);
  const shown: string[] = [];
  let read = 0;
  for (const item of items.slice(from)) {
    const text = entry(item);
    if (text.length + 1 > room) {
      // An item too long to show even alone is shown cut, and counted as read, so reading on moves
      // past it instead of asking for it again and again.
      if (!read) {
        const note = `(Item ${count(from + 1)} is too long to show whole: only its start is shown.)`;
        shown.push(`${text.slice(0, room - note.length - 3)}…`, note);
        read = 1;
      }
      break;
    }
    shown.push(text);
    room -= text.length + 1;
    read += 1;
  }
  const last = from + read;
  const whole = !from && last === items.length && shown.length === read;
  return [header, ...shown, ...(whole ? [] : [partLine("items", from + 1, last, items.length)])].join("\n");
}

// Every entry under its count, as one text: a conversation is read as a whole, a part at a time.
export const listed = <T>(items: T[], entry: (item: T) => string, noun: string) => (items.length ? [`${count(items.length)} ${noun}:`, ...items.map(entry)] : [`No ${noun}.`]).join("\n");

// Keys in an app's raw answer that are API plumbing, not facts about the item: links back to the API,
// expansion hints, ids for other APIs, avatar and icon maps, rich-text duplicates of a message's text.
const PLUMBING = new Set(["self", "expand", "node_id", "gravatar_id", "avatarUrls", "avatar_hash", "iconUrl", "icons", "blocks", "annotations", "request_id", "client_msg_id", "user_view_type", "cover"]);
// The *_url keys that are links a person opens: a page, a file to download, a published page.
const LINKS = new Set(["html_url", "download_url", "browser_download_url", "public_url"]);
const isPlumbing = (key: string, value: unknown) =>
  PLUMBING.has(key)
  || (key.endsWith("_url") && !LINKS.has(key))
  || (key.startsWith("@odata.") && key !== "@odata.nextLink")
  || /^image_(\d+|original)$/.test(key)
  // Only a value that is nothing but a link back to GitHub's API: text that starts with one is kept.
  || (typeof value === "string" && /^https:\/\/api\.github\.com\/\S*$/.test(value));
// The longest single value shown; anything longer is cut, with a mark saying so. Text with spaces (a long
// paragraph, an issue's description) is kept to a much larger bound, since the model reads the answer a
// part at a time with skip and may need all of it; a long value with no spaces is an encoded file or a token.
const API_VALUE_MAX = 300;
const API_TEXT_MAX = 20_000;

function apiValue(value: unknown): string {
  const text = oneLine(value);
  const max = /\s/.test(text) ? API_TEXT_MAX : API_VALUE_MAX;
  return text.length > max ? `${text.slice(0, max)}… (cut from ${count(text.length)} characters)` : text;
}

// The value with nulls, empty strings, empty lists and empty objects left out, and plumbing keys too,
// or undefined when nothing is left.
function apiKept(value: unknown): unknown {
  if (value === null || value === undefined || value === "") return undefined;
  if (Array.isArray(value)) {
    const kept = value.map(apiKept).filter((item) => item !== undefined);
    return kept.length ? kept : undefined;
  }
  if (typeof value === "object") {
    const kept = Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      if (isPlumbing(key, item)) return [];
      const left = apiKept(item);
      return left === undefined ? [] : [[key, left] as const];
    });
    return kept.length ? Object.fromEntries(kept) : undefined;
  }
  return value;
}

const isScalar = (value: unknown) => value === null || typeof value !== "object";

function apiLines(value: unknown, pad: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (isScalar(item)) return [`${pad}- ${apiValue(item)}`];
      const lines = apiLines(item, `${pad}  `);
      return [`${pad}- ${lines[0].slice(pad.length + 2)}`, ...lines.slice(1)];
    });
  }
  if (isScalar(value)) return [`${pad}${apiValue(value)}`];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
    if (isScalar(item)) return [`${pad}${key}: ${apiValue(item)}`];
    // A short list of plain values, like labels, on its key's line.
    if (Array.isArray(item) && item.every(isScalar)) {
      const inline = item.map(apiValue).join(", ");
      if (inline.length <= 200) return [`${pad}${key}: ${inline}`];
    }
    return [`${pad}${key}:`, ...apiLines(item, `${pad}  `)];
  });
}

// Any JSON an app's API answered, as compact text for the model: nulls, empty values and API plumbing
// left out, long values cut with a mark, objects as indented "key: value" lines and lists as "- "
// items. The same answer always gives the same text, so reading on with skip moves through it exactly.
export function apiText(data: unknown): string {
  const kept = apiKept(data);
  return kept === undefined ? "The answer is empty." : apiLines(kept, "").join("\n");
}

// What a last-resort read tool is made from: the app, what its API is called, how to ask it for few
// fields and a small page, two real paths it takes, and, for an app whose answers link to their next
// page by full address, the start of that address (the API's own origin and base) to take off.
export type ApiReach = { source: string; api: string; small: string; examples: [string, string]; base?: RegExp; note?: string };

// The path to send: as given, or a full address on the app's own API with its origin and base taken
// off. null when it is neither, so nothing is sent; the backend checks the rest.
function apiPathIn(value: Json | undefined, base?: RegExp): string | null {
  if (typeof value !== "string") return null;
  const path = base ? value.replace(base, "") : value;
  return path.startsWith("/") && path.length <= 2000 ? path : null;
}

// One app's last-resort read: any GET path in its API that the app's backend allows, fetched as the
// person, the answer trimmed by apiText and given a part at a time. note is anything the model
// should know about which paths answer, added to the path's description.
export function apiTool({ source, api, small, examples, base, note }: ApiReach): Tool {
  const title = TITLES[source];
  const owns = title.endsWith("s") ? `${title}'` : `${title}'s`;
  const next = base ? " A next-page link from an answer can be given as it is." : "";
  return paged("characters", {
    name: `${source}.api`,
    source,
    write: false,
    description: `Last resort, when no other ${source} tool has it: GET a path in ${owns} ${api}, the answer trimmed to its facts. Only reads. Ask for little (${small}), like "${examples[0]}" or "${examples[1]}".${next} A wrong path gets ${owns} own error.`,
    params: { path: { type: "string", description: `The path and query in the ${api}, starting with /.${note ? ` ${note}` : ""}` } },
    required: ["path"],
    check: (args) => (apiPathIn(args.path, base) ? null : `path must start with / and be at most 2,000 characters${base ? ", or be a next-page link from an answer" : ""}.`),
    async run(args, ctx) {
      const data = await call(ctx, source, `/api/${source}/api?${new URLSearchParams({ path: apiPathIn(args.path, base)! })}`);
      return part(apiText(data.answer), args.skip);
    },
  });
}

// The text from skip characters on, as much as fits in what the model is shown. A part ends at a
// line break near the cut if there is one, else between words, so no word or id is split, and its
// last line names exactly the characters shown, so reading on neither skips nor repeats any.
export function part(text: string, skip: Json = 0): string {
  const from = Number(skip);
  if (!from && text.length <= MAX_OBSERVATION) return text;
  if (from >= text.length) return `There are only ${count(text.length)} characters.`;
  let end = Math.min(text.length, from + MAX_OBSERVATION - partLineRoom("characters", text.length));
  if (end < text.length) {
    const nearest = Math.max(from + 1, end - 300);
    const lineBreak = text.lastIndexOf("\n", end - 1);
    const space = text.lastIndexOf(" ", end - 1);
    if (lineBreak >= nearest) end = lineBreak + 1;
    else if (space >= nearest) end = space + 1;
  }
  return `${text.slice(from, end)}\n${partLine("characters", from + 1, end, text.length)}`;
}
