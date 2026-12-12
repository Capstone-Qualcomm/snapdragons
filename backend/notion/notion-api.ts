import { apiAnswer, apiPath, mustReconnect } from "../source-server.mts";
import type { ApiRule } from "../source-server.mts";
import type { NotionConnection } from "./notion-auth.ts";

const notionVersion = "2026-03-11";
// What an agent's last-resort read may ask Notion for: any path under /v1, where every GET is a read.
// Notion's search and database queries are POSTs, so they are not reached this way.
const readable: ApiRule = (path) => (path.startsWith("/v1/") ? null : "Only paths under /v1/ can be read, like /v1/blocks/<id>/children.");
const pageSize = 100;
const maxContent = 50_000;
const maxDepth = 5;
const maxQuery = 200;
// Notion takes at most 2,000 characters in one piece of rich text and 100 blocks in one request.
const maxRichText = 2_000;
const maxBlocks = 100;
const maxText = 65_536;

// A failure with the status the route should answer with.
export class NotionError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export type NotionPage = {
  id: string;
  title: string;
  updatedAt: string;
  url: string;
};

// parent reads like "page <id>", "database <id>" or "workspace", and is empty when Notion did not say.
// cutAtLength and cutAtDepth say the content stopped at 50,000 characters or left out deeper blocks.
export type NotionPageContent = NotionPage & { parent: string; properties: string[]; content: string; cutAtLength: boolean; cutAtDepth: boolean };
export type NotionSearchResult = NotionPage & { kind: "page" | "database"; parent: string };
export type NotionRow = NotionPage & { properties: string[] };
export type NotionRows = {
  id: string;
  title: string;
  url: string;
  rows: NotionRow[];
  hasMore: boolean;
  // The database's other data sources, when it has more than the one listed.
  otherSources: Array<{ id: string; name: string }>;
};
export type NotionChange = { id: string; url: string };

type RichText = { plain_text?: string; href?: string | null; text?: { content?: string } };
type Property = { type?: string; has_more?: boolean; [key: string]: unknown };
type Parent = { type?: string; page_id?: string; data_source_id?: string; database_id?: string; block_id?: string };
type PageObject = {
  object?: string;
  id?: string;
  url?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  parent?: Parent;
  properties?: Record<string, Property>;
};
type DataSourceObject = {
  object?: string;
  id?: string;
  url?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  title?: RichText[];
  database_parent?: Parent;
  properties?: Record<string, { id?: string; name?: string; type?: string }>;
};
type Block = { id?: string; type?: string; has_children?: boolean; [key: string]: unknown };
type List<T> = { results?: T[]; has_more?: boolean; next_cursor?: string | null };
type NewBlock = { object: "block"; type: string; [type: string]: unknown };

type NotionApiOptions = {
  notionConnection: NotionConnection;
  fetchImpl: typeof fetch;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
};

type CallOptions = {
  body?: unknown;
  // What the call does, for messages: "read this page".
  action: string;
  // Set on a change, with the integration capability Notion asks for it.
  capability?: string;
  // How a successful answer is read, in place of reading it whole as JSON.
  read?: (response: Response) => Promise<unknown>;
};

// A Notion id, with or without dashes, as Notion writes it with dashes. Anything else is refused
// before it goes into a path.
function notionId(value: unknown, what = "id"): string {
  const hex = typeof value === "string" && /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(value) ? value.replace(/-/g, "").toLowerCase() : "";
  if (!hex) throw new NotionError(`${what} must be a Notion id.`, 400);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const pageUrl = (id: string) => `https://www.notion.so/${id.replace(/-/g, "")}`;

const plain = (parts: RichText[] = []) => parts.map((part) => part.plain_text ?? part.text?.content ?? "").join("");

// Rich text with each link's address kept after its text.
const linked = (parts: RichText[] = []) => parts.map((part) => {
  const text = part.plain_text ?? part.text?.content ?? "";
  return part.href && part.href !== text ? `${text} (${part.href})` : text;
}).join("");

function pageTitle(properties: Record<string, Property> = {}): string {
  for (const property of Object.values(properties)) {
    if (property?.type !== "title") continue;
    const title = plain(property.title as RichText[]).trim();
    if (title) return title;
  }
  return "Untitled";
}

const userName = (user: unknown) => {
  const { name, id } = (user ?? {}) as { name?: string | null; id?: string };
  return name || id || "";
};

// A property value as one line of text, or "" when it is empty. A formula's result and a rollup's
// items have the same shape as a property, so they are read the same way.
function propertyValue(property: Property): string {
  const type = property.type ?? "";
  const value = property[type];
  switch (type) {
    case "title":
    case "rich_text":
      return linked(value as RichText[]);
    case "select":
    case "status":
      return (value as { name?: string } | null)?.name ?? "";
    case "multi_select":
    case "files":
      return ((value ?? []) as Array<{ name?: string }>).map((option) => option.name ?? "").join(", ");
    case "date": {
      const date = value as { start?: string; end?: string | null } | null;
      return [date?.start, date?.end].filter(Boolean).join(" to ");
    }
    case "people":
      return ((value ?? []) as unknown[]).map(userName).join(", ");
    case "created_by":
    case "last_edited_by":
      return userName(value);
    case "checkbox":
    case "boolean":
      return value ? "yes" : "no";
    case "relation":
      return [...((value ?? []) as Array<{ id?: string }>).map((page) => page.id ?? ""), ...(property.has_more ? ["and more"] : [])].join(", ");
    case "unique_id": {
      const id = value as { prefix?: string | null; number?: number | null } | null;
      return id?.number == null ? "" : [id.prefix, id.number].filter((part) => part != null).join("-");
    }
    case "formula":
    case "rollup":
      return value ? propertyValue(value as Property) : "";
    case "array":
      return ((value ?? []) as Property[]).map(propertyValue).filter(Boolean).join(", ");
    case "verification":
      return (value as { state?: string } | null)?.state ?? "";
    case "place": {
      const place = value as { name?: string | null; address?: string | null } | null;
      return place?.name ?? place?.address ?? "";
    }
    default:
      return typeof value === "string" || typeof value === "number" ? String(value) : "";
  }
}

// "name: value" for each property but the title, leaving out empty ones.
function propertyLines(properties: Record<string, Property> = {}): string[] {
  return Object.entries(properties).flatMap(([name, property]) => {
    if (property?.type === "title") return [];
    const value = propertyValue(property).replace(/\s+/g, " ").trim();
    return value ? [`${name}: ${value}`] : [];
  });
}

function parentOf(parent?: Parent): string {
  switch (parent?.type) {
    case "page_id": return `page ${parent.page_id}`;
    case "data_source_id": return `database ${parent.data_source_id}`;
    case "database_id": return `database ${parent.database_id}`;
    case "block_id": return `block ${parent.block_id}`;
    case "workspace": return "workspace";
    default: return "";
  }
}

// One block as a line of text: headings with "#", list items with "-" or their number, to-dos
// with [x] or [ ], links with their address, and child pages and databases with their ids.
function blockLine(block: Block, number: number): string {
  const type = block.type ?? "";
  const value = (block[type] ?? {}) as { rich_text?: RichText[]; caption?: RichText[]; checked?: boolean; title?: string; url?: string; language?: string; type?: string; expression?: string; cells?: RichText[][]; [key: string]: unknown };
  const text = linked(value.rich_text);
  const heading = /^heading_(\d)$/.exec(type);
  if (heading) return `${"#".repeat(Number(heading[1]))} ${text}`;
  switch (type) {
    case "bulleted_list_item": return `- ${text}`;
    case "numbered_list_item": return `${number}. ${text}`;
    case "to_do": return `[${value.checked ? "x" : " "}] ${text}`;
    case "quote": return `> ${text}`;
    case "code": return `\`\`\`${value.language ?? ""}\n${plain(value.rich_text)}\n\`\`\``;
    case "child_page": return `Page "${value.title ?? "Untitled"}" (id ${block.id})`;
    case "child_database": return `Database "${value.title ?? "Untitled"}" (id ${block.id})`;
    case "link_to_page": return `Link to ${value.type === "page_id" ? "page" : "database"} ${value[value.type ?? ""]}`;
    case "bookmark":
    case "embed":
    case "link_preview": return [linked(value.caption), value.url].filter(Boolean).join(" ");
    case "divider": return "---";
    case "equation": return value.expression ?? "";
    case "table_row": return (value.cells ?? []).map((cell) => linked(cell)).join(" | ");
    case "image":
    case "file":
    case "pdf":
    case "video":
    case "audio": return `(${type}${value.caption?.length ? `: ${linked(value.caption)}` : ""})`;
    default: return text;
  }
}

// Text cut into the pieces of rich text Notion takes. A piece that would end on the first half of an
// emoji or other two-part character ends one before it, so neither piece holds half a character.
function richText(text: string) {
  const pieces = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(text.length, at + maxRichText);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
    pieces.push({ type: "text", text: { content: text.slice(at, end) } });
    at = end;
  }
  return pieces;
}

function newBlock(type: string, text: string): NewBlock {
  return { object: "block", type, [type]: { rich_text: richText(text), ...(type === "to_do" ? { checked: false } : {}) } };
}

const marks: Record<string, string> = { "# ": "heading_1", "## ": "heading_2", "- ": "bulleted_list_item", "[ ] ": "to_do" };

// Plain text as Notion blocks: lines starting "# ", "## ", "- " and "[ ] " become headings, bullets and
// to-dos, and the other lines, split at blank lines, become paragraphs.
export function textBlocks(text: string): NewBlock[] {
  const blocks: NewBlock[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length) blocks.push(newBlock("paragraph", paragraph.join("\n")));
    paragraph = [];
  };
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const marked = /^(# |## |- |\[ \] )(.*)$/.exec(line);
    if (marked) {
      endParagraph();
      blocks.push(newBlock(marks[marked[1]], marked[2]));
    } else if (line.trim()) {
      paragraph.push(line);
    } else {
      endParagraph();
    }
  }
  endParagraph();
  return blocks;
}

// Text for a change, checked against what Notion takes in one request.
function changeBlocks(text: unknown, required: boolean): NewBlock[] {
  if (typeof text !== "string" || text.length > maxText) throw new NotionError(`text must be at most ${maxText.toLocaleString("en-US")} characters.`, 400);
  const blocks = textBlocks(text);
  if (required && !blocks.length) throw new NotionError("text must not be empty.", 400);
  if (blocks.length > maxBlocks) throw new NotionError(`That text makes ${blocks.length} paragraphs, headings and list items; Notion takes at most ${maxBlocks} at once.`, 400);
  return blocks;
}

function queryText(value: unknown): string {
  const query = typeof value === "string" ? value.trim() : "";
  if (query.length > maxQuery) throw new NotionError(`query must be at most ${maxQuery} characters.`, 400);
  return query;
}

// Every page of a list Notion hands out a page at a time.
async function* everyPage<T>(load: (cursor?: string) => Promise<List<T>>): AsyncGenerator<T[]> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const result = await load(cursor);
    yield result.results ?? [];
    if (!result.has_more) return;
    if (!result.next_cursor) throw new NotionError("Notion said there was more without saying where it continues.", 502);
    if (seen.has(result.next_cursor)) throw new NotionError("Notion returned a repeated page cursor. Try again.", 502);
    seen.add(result.next_cursor);
    cursor = result.next_cursor;
  }
}

export function createNotionApi({ notionConnection, fetchImpl, getAccessToken }: NotionApiOptions) {
  // Every call to Notion. Refreshes the token once on a 401, and turns a failure into the status to
  // answer with: Notion's own refusal as a 4xx (nothing was done), and anything that leaves a change
  // unknown (no answer, a 5xx, an unreadable body) as a 502 that says it may have been made.
  async function call<T>(method: string, path: string, { body, action, capability, read }: CallOptions): Promise<T> {
    if (!notionConnection.connected || !notionConnection.token) throw new NotionError("Notion is not connected. Connect Notion.", 401);
    const unsure = `Notion did not confirm that it could ${action}, so the change may or may not have been made. Check Notion before trying again.`;
    const attempt = async (forceRefresh: boolean) => {
      // Notion refused the try before a refresh, and a failed refresh means the retry was never sent,
      // so nothing was done: not a 5xx that leaves a change unknown.
      const accessToken = await getAccessToken(forceRefresh).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Notion could not refresh the sign-in. Try again.";
        throw new NotionError(message, mustReconnect(message, "Notion") ? 401 : 424);
      });
      try {
        return await fetchImpl(`https://api.notion.com${path}`, {
          method,
          headers: {
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            "Notion-Version": notionVersion,
            Authorization: `Bearer ${accessToken}`,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new NotionError(capability ? unsure : `Notion could not be reached to ${action}.`, 502);
      }
    };

    let response = await attempt(false);
    if (response.status === 401) response = await attempt(true);
    if (read && response.ok) return await read(response) as T;
    const data = await response.json().catch(() => null) as (T & { message?: string }) | null;
    if (response.ok && data) return data;
    const said = data?.message ? ` Notion said: ${data.message}` : "";
    if (response.ok || response.status >= 500) throw new NotionError(capability ? `${unsure}${said}` : `Notion could not ${action} (${response.status}).${said}`, 502);
    if (response.status === 401) throw new NotionError("Notion authorization expired. Reconnect Notion.", 401);
    if (response.status === 429) throw new NotionError("Notion is busy. Wait a moment and try again.", 429);
    if (response.status === 403) {
      throw new NotionError(capability
        ? `This Notion connection is not allowed to ${action}: Notion has not given it the "${capability}" capability. Nothing was changed.${said}`
        : `This Notion connection is not allowed to ${action}.${said}`, 403);
    }
    throw new NotionError(`Notion refused to ${action}.${said}${capability ? " Nothing was changed." : ""}`, response.status);
  }

  async function getPages(): Promise<NotionPage[]> {
    const pages: NotionPage[] = [];
    const search = (cursor?: string) => call<List<PageObject>>("POST", "/v1/search?filter_properties=title", {
      action: "list the shared pages",
      body: {
        filter: { property: "object", value: "page" },
        page_size: pageSize,
        sort: { direction: "descending", timestamp: "last_edited_time" },
        ...(cursor ? { start_cursor: cursor } : {}),
      },
    });
    for await (const results of everyPage(search)) {
      for (const page of results) {
        if (page.object !== "page" || !page.id || !page.url || page.in_trash) continue;
        pages.push({ id: page.id, title: pageTitle(page.properties), updatedAt: page.last_edited_time ?? "", url: page.url });
      }
    }
    return pages;
  }

  // Pages and databases whose titles match, newest edited first when there is no query. One page of
  // Notion's results.
  async function search(queryValue: unknown): Promise<{ results: NotionSearchResult[]; hasMore: boolean }> {
    const query = queryText(queryValue);
    const result = await call<List<PageObject & DataSourceObject>>("POST", "/v1/search?filter_properties=title", {
      action: "search",
      body: { page_size: pageSize, ...(query ? { query } : { sort: { direction: "descending", timestamp: "last_edited_time" } }) },
    });
    const results: NotionSearchResult[] = [];
    for (const item of result.results ?? []) {
      if (!item.id || item.in_trash) continue;
      const found = { id: item.id, updatedAt: item.last_edited_time ?? "", url: item.url ?? "" };
      if (item.object === "page") results.push({ ...found, kind: "page", title: pageTitle(item.properties), parent: parentOf(item.parent) });
      if (item.object === "data_source") results.push({ ...found, kind: "database", title: plain(item.title).trim() || "Untitled", parent: parentOf(item.database_parent) });
    }
    return { results, hasMore: result.has_more === true };
  }

  // A page's properties and its blocks as text, up to 50,000 characters and five levels of nesting.
  // Notion itself refuses a page that is not shared with this connection.
  async function getPageContent(idValue: unknown): Promise<NotionPageContent> {
    const id = notionId(idValue);
    const page = await call<PageObject>("GET", `/v1/pages/${id}`, { action: "read this page" });
    const lines: string[] = [];
    let length = 0;
    let cutAtLength = false;
    let cutAtDepth = false;

    async function readBlocks(parentId: string, depth: number): Promise<void> {
      if (depth > maxDepth) {
        cutAtDepth = true;
        return;
      }
      let number = 0;
      const children = (cursor?: string) => {
        const query = new URLSearchParams({ page_size: String(pageSize), ...(cursor ? { start_cursor: cursor } : {}) });
        return call<List<Block>>("GET", `/v1/blocks/${encodeURIComponent(parentId)}/children?${query}`, { action: "read this page" });
      };
      for await (const blocks of everyPage(children)) {
        for (const block of blocks) {
          number = block.type === "numbered_list_item" ? number + 1 : 0;
          const line = blockLine(block, number);
          if (line.trim()) {
            lines.push("  ".repeat(depth) + line);
            length += line.length + depth * 2 + 1;
          }
          if (length >= maxContent) {
            cutAtLength = true;
            return;
          }
          // A child page or database is named with its id and opened on its own.
          if (block.has_children && block.id && block.type !== "child_page" && block.type !== "child_database") await readBlocks(block.id, depth + 1);
          if (length >= maxContent) return;
        }
      }
    }

    await readBlocks(id, 0);
    return {
      id: page.id ?? id,
      title: pageTitle(page.properties),
      updatedAt: page.last_edited_time ?? "",
      url: page.url ?? pageUrl(id),
      parent: parentOf(page.parent),
      properties: propertyLines(page.properties),
      content: lines.join("\n").slice(0, maxContent),
      cutAtLength,
      cutAtDepth,
    };
  }

  // The data source behind an id, which may be a data source's id or, as in a notion.so link or a
  // child database block, its database's. A database's first data source is used.
  async function dataSource(id: string, action: string): Promise<{ source: DataSourceObject; others: Array<{ id: string; name: string }> }> {
    try {
      return { source: await call<DataSourceObject>("GET", `/v1/data_sources/${id}`, { action }), others: [] };
    } catch (error) {
      if (!(error instanceof NotionError) || (error.status !== 404 && error.status !== 400)) throw error;
      const database = await call<{ data_sources?: Array<{ id?: string; name?: string }> }>("GET", `/v1/databases/${id}`, { action }).catch(() => { throw error; });
      const [first, ...others] = (database.data_sources ?? []).filter((source) => source.id);
      if (!first) throw error;
      return {
        source: await call<DataSourceObject>("GET", `/v1/data_sources/${notionId(first.id)}`, { action }),
        others: others.map((source) => ({ id: source.id!, name: source.name ?? "" })),
      };
    }
  }

  function titleProperty(source: DataSourceObject): { id?: string; name?: string } {
    const property = Object.values(source.properties ?? {}).find((candidate) => candidate.type === "title");
    if (!property) throw new NotionError("That Notion database has no title property.", 502);
    return property;
  }

  // The first 100 rows of a database, newest edited first, optionally only those whose title contains query.
  async function getRows(idValue: unknown, queryValue: unknown): Promise<NotionRows> {
    const id = notionId(idValue);
    const query = queryText(queryValue);
    const action = "read this database";
    const { source, others } = await dataSource(id, action);
    const sourceId = notionId(source.id);
    const result = await call<List<PageObject>>("POST", `/v1/data_sources/${sourceId}/query`, {
      action,
      body: {
        page_size: pageSize,
        sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
        ...(query ? { filter: { property: titleProperty(source).id, title: { contains: query } } } : {}),
      },
    });
    return {
      id: sourceId,
      title: plain(source.title).trim() || "Untitled",
      url: source.url ?? "",
      rows: (result.results ?? []).filter((row) => row.id && !row.in_trash).map((row) => ({
        id: row.id!,
        title: pageTitle(row.properties),
        updatedAt: row.last_edited_time ?? "",
        url: row.url ?? pageUrl(row.id!),
        properties: propertyLines(row.properties),
      })),
      hasMore: result.has_more === true,
      otherSources: others,
    };
  }

  // A new page under a page, or a new row in a database, with text as its body.
  async function createPage(input: { parentId?: unknown; parentKind?: unknown; title?: unknown; text?: unknown }): Promise<NotionChange> {
    const parentId = notionId(input.parentId, "parentId");
    if (input.parentKind !== "page" && input.parentKind !== "database") throw new NotionError('parentKind must be "page" or "database".', 400);
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > maxRichText) throw new NotionError(`title must be 1 to ${maxRichText.toLocaleString("en-US")} characters.`, 400);
    const children = changeBlocks(input.text ?? "", false);
    const action = input.parentKind === "page" ? "create a page there" : "add a row to this database";
    let parent: Record<string, string> = { type: "page_id", page_id: parentId };
    let titleKey = "title";
    if (input.parentKind === "database") {
      const { source } = await dataSource(parentId, action);
      parent = { type: "data_source_id", data_source_id: notionId(source.id) };
      titleKey = titleProperty(source).id ?? "title";
    }
    const page = await call<PageObject>("POST", "/v1/pages", {
      action,
      capability: "insert content",
      body: { parent, properties: { [titleKey]: { title: richText(title) } }, ...(children.length ? { children } : {}) },
    });
    if (!page.id) throw new NotionError("Notion created the page but did not say where. Check Notion.", 502);
    return { id: page.id, url: page.url ?? pageUrl(page.id) };
  }

  // text added to the end of a page.
  async function appendToPage(idValue: unknown, text: unknown): Promise<NotionChange & { added: number }> {
    const id = notionId(idValue);
    const children = changeBlocks(text, true);
    await call<List<Block>>("PATCH", `/v1/blocks/${id}/children`, { action: "add to this page", capability: "insert content", body: { children } });
    return { id, url: pageUrl(id), added: children.length };
  }

  async function addComment(idValue: unknown, text: unknown): Promise<NotionChange> {
    const id = notionId(idValue);
    if (typeof text !== "string" || !text.trim() || text.length > maxText) throw new NotionError(`text must be 1 to ${maxText.toLocaleString("en-US")} characters.`, 400);
    const comment = await call<{ id?: string }>("POST", "/v1/comments", {
      action: "comment on this page",
      capability: "insert comments",
      body: { parent: { page_id: id }, rich_text: richText(text) },
    });
    return { id: comment.id ?? "", url: pageUrl(id) };
  }

  // Anything else shared with this app: a GET of one path under /v1 in Notion's API, checked first,
  // and Notion's JSON answer as it is, or its refusal in its own words.
  async function read(path: unknown): Promise<{ answer: unknown }> {
    const checked = apiPath(path, "https://api.notion.com", readable);
    if ("error" in checked) throw new NotionError(checked.error, 400);
    const answer = await call<unknown>("GET", checked.path, {
      action: "read that",
      read: async (response) => {
        const read = await apiAnswer(response, "Notion");
        if ("error" in read) throw new NotionError(read.error, read.status);
        return read.data;
      },
    });
    return { answer };
  }

  return { read, getPages, search, getPageContent, getRows, createPage, appendToPage, addComment };
}
