import { apiTool, call, entries, linkIn, listIn, moreThan, outcome, paged, part, pathId, queryIn, queryWithin, send, snip, textWithin, when, withLink } from "./shared.ts";
import type { Param } from "../agent.ts";
import type { Json, Tool } from "./shared.ts";

const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;
// Notion takes a title of at most 2,000 characters.
const MAX_TITLE = 2_000;

type NotionPage = { id: string; title: string; updatedAt: string; url?: string; parent?: string; properties?: string[]; content?: string; cutAtLength?: boolean; cutAtDepth?: boolean };
type NotionFound = { id: string; kind: string; title: string; updatedAt: string; url: string; parent: string };
type NotionRow = { id: string; title: string; updatedAt: string; url: string; properties: string[] };

// The id in a Notion id or link, checked like any id before it goes into a path. A notion.so or
// notion.site link ends its last part with the id, or names a page opened over a database with ?p=.
// For a database, the link's own id is the one wanted, not that of a row opened over it.
function notionId(value: Json, what: string, database = false): string {
  const link = linkIn(value, ["notion.so", ".notion.so", ".notion.site"]);
  if (!link) return pathId(value, NOTION_ID, what);
  const opened = database ? null : link.searchParams.get("p");
  const last = /[0-9a-f]{32}$/i.exec(link.pathname.split("/").filter(Boolean).at(-1) ?? "")?.[0];
  return pathId((opened ?? last ?? "").toLowerCase(), NOTION_ID, what);
}

const PAGE_ID = "id must be a Notion page id or notion.so link, from notion.pages, notion.search or notion.rows.";
// What notion.page says when the backend did not read the whole page, and how to read the rest.
function pageCut(page: NotionPage): string {
  const cuts = [page.cutAtLength && "its text stops at 50,000 characters", page.cutAtDepth && "blocks nested more than five levels deep are left out"].filter(Boolean);
  if (!cuts.length) return "";
  return `This is not the whole page: ${cuts.join(", and ")}. Read the rest with notion.api, path /v1/blocks/<id>/children?page_size=100, where <id> is ${page.id} for the page's top level or a block's id for what is inside that block; add &start_cursor= with an answer's next_cursor to go on.\n`;
}

// The page a tool takes, as the model is told to give it.
const pageParam: Param = { type: "string", description: "A page id from notion.pages, notion.search or notion.rows, or a notion.so link to the page." };

export const NOTION_TOOLS: Tool[] = [
  paged("items", {
    name: "notion.pages",
    source: "notion",
    write: false,
    description: "Every Notion page shared with this app, newest edited first: id, title, last edit and link. Use an id with notion.page to read one; to find a page or database by its title, notion.search is quicker.",
    params: {},
    required: [],
    async run(args, ctx) {
      const pages = listIn<NotionPage>(await call(ctx, "notion", "/api/notion/pages"), "pages", "notion");
      return entries(pages, (page) => `${page.id} | ${snip(page.title, 200)} | edited ${when(page.updatedAt)}${withLink(page.url)}`, "Notion pages", args.skip);
    },
  }),
  paged("items", {
    name: "notion.search",
    source: "notion",
    write: false,
    description: "Find Notion pages and databases shared with this app by words in their titles, like \"roadmap\" or \"Q3 planning\": each one's id, kind, title, last edit, where it is and link. It matches titles only, not page text: read a page with notion.page and a database's rows with notion.rows. Leave query out for the most recently edited. Gives Notion's first 100. It cannot see pages not shared with this app.",
    params: { query: { type: "string", description: "Words from the title, like \"roadmap\"." } },
    required: [],
    check: queryWithin("query", "words", false),
    async run(args, ctx) {
      const query = queryIn(args, "query", "words");
      const data = await call(ctx, "notion", `/api/notion/search${query ? `?query=${encodeURIComponent(query)}` : ""}`);
      const found = listIn<NotionFound>(data, "results", "notion");
      return entries(found, (item) => `${item.id} | ${item.kind} | ${snip(item.title, 200)} | edited ${when(item.updatedAt)}${item.parent ? ` | in ${item.parent}` : ""}${withLink(item.url)}`, `Notion pages and databases${query ? ` with "${snip(query, 60)}" in the title` : ""}`, args.skip, data.hasMore === true ? [moreThan(found.length, null, "use more words to narrow it")] : []);
    },
  }),
  paged("characters", {
    name: "notion.page",
    source: "notion",
    write: false,
    description: "One Notion page: its title, last edit, link, where it is, its properties as \"name: value\" lines when it is a row of a database, and its text, with headings marked \"#\", list items \"-\" or numbered, to-dos \"[x]\" or \"[ ]\", and links followed by their address. Child pages and databases are named with their ids: open them with notion.page or notion.rows. Reads at most 50,000 characters and five levels of nesting, and says when the page has more.",
    params: { id: pageParam },
    required: ["id"],
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const page = (await call(ctx, "notion", `/api/notion/pages/${id}/content`)) as NotionPage;
      const properties = page.properties?.length ? `Properties:\n${page.properties.join("\n")}\n` : "";
      return part(`${snip(page.title, 200)} (edited ${when(page.updatedAt)})${withLink(page.url)}\n${page.parent ? `In ${page.parent}\n` : ""}${properties}${pageCut(page)}${page.content || "The page is empty."}`, args.skip);
    },
  }),
  paged("items", {
    name: "notion.rows",
    source: "notion",
    write: false,
    description: "The rows of one Notion database, the 100 most recently edited: each row's page id, title, last edit, link and its properties (status, people, dates, tags and so on) as \"name: value\" lines. query keeps the rows whose title contains it, like \"login\". Use it for questions like \"what's in the roadmap\" or \"which tasks are blocked\". Open a row with notion.page to read its text.",
    params: {
      id: { type: "string", description: "A database id from notion.search, a database id named in a page from notion.page, or a notion.so link to the database." },
      query: { type: "string", description: "Words the row's title must contain. Leave out for every row." },
    },
    required: ["id"],
    check: queryWithin("query", "words", false),
    async run(args, ctx) {
      const id = notionId(args.id, "id must be a Notion database id or notion.so link, from notion.search or notion.page.", true);
      const query = queryIn(args, "query", "words");
      const data = await call(ctx, "notion", `/api/notion/databases/${id}/rows${query ? `?query=${encodeURIComponent(query)}` : ""}`);
      const rows = listIn<NotionRow>(data, "rows", "notion");
      const otherSources = Array.isArray(data.otherSources) ? data.otherSources as Array<{ id: string; name: string }> : [];
      const others = otherSources.length ? `; the database also holds ${otherSources.map((source) => `"${snip(source.name, 60)}" (id ${source.id})`).join(", ")}` : "";
      return entries(rows, (row) => [`${row.id} | ${snip(row.title, 200)} | edited ${when(row.updatedAt)}${withLink(row.url)}`, ...row.properties.map((line) => `  ${snip(line, 300)}`)].join("\n"),
        `rows in Notion database "${snip(data.title, 100)}"${query ? ` with "${snip(query, 60)}" in the title` : ""}${others}`, args.skip, data.hasMore === true ? [moreThan(rows.length, null, "give a query to narrow them", "most recently edited")] : []);
    },
  }),
  apiTool({
    source: "notion",
    api: "API (/v1/...)",
    small: "page_size=",
    examples: ["/v1/blocks/1f2e3d4c-5b6a-4789-8abc-def012345678/children?page_size=50", "/v1/data_sources/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],
  }),
  {
    name: "notion.create_page",
    source: "notion",
    write: true,
    description: "Create a Notion page inside a page, or a new row in a database, with a title and a body. In text, lines starting \"# \" or \"## \" become headings, \"- \" bullets and \"[ ] \" to-dos; other lines, split at blank lines, become paragraphs; at most 100 of them. Notion may not allow this app to write: then nothing is made and the answer says so.",
    params: {
      parent: { type: "string", description: "The id of the page or database to create it in, from notion.search or notion.page, or its notion.so link." },
      parentKind: { type: "string", description: "Whether parent is a page or a database.", enum: ["page", "database"] },
      title: { type: "string", description: "The new page's title." },
      text: { type: "string", description: "The page's body as plain text. Leave out for an empty page." },
    },
    required: ["parent", "parentKind", "title"],
    check: (args) => (String(args.title).trim() && String(args.title).length <= MAX_TITLE ? textWithin("text", { blank: true })(args) : `title must be 1 to ${MAX_TITLE.toLocaleString("en-US")} characters.`),
    async run(args, ctx) {
      const parentId = notionId(args.parent, "parent must be a Notion page or database id, or a notion.so link, from notion.search or notion.page.", args.parentKind === "database");
      const where = args.parentKind === "database" ? "row" : "page";
      const created = await send(ctx, "notion", "/api/notion/pages", { parentId, parentKind: args.parentKind, title: args.title, text: args.text ?? "" }, `Whether the Notion ${where} "${snip(args.title, 100)}" was created is unknown`);
      return outcome(`Created the Notion ${where} "${snip(args.title, 100)}"`, created.url);
    },
  },
  {
    name: "notion.append",
    source: "notion",
    write: true,
    description: "Add text to the end of a Notion page, after what is there. In text, lines starting \"# \" or \"## \" become headings, \"- \" bullets and \"[ ] \" to-dos; other lines, split at blank lines, become paragraphs; at most 100 of them. It cannot change or remove what the page already has. Notion may not allow this app to write: then nothing is added and the answer says so.",
    params: {
      id: pageParam,
      text: { type: "string", description: "The text to add." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const added = await send(ctx, "notion", `/api/notion/pages/${id}/append`, { text: args.text }, "Whether the text was added to the Notion page is unknown");
      return outcome("Added the text to the end of the Notion page", added.url);
    },
  },
  {
    name: "notion.comment",
    source: "notion",
    write: true,
    description: "Comment on a Notion page, as plain text. Notion may not allow this app to comment: then nothing is posted and the answer says so.",
    params: {
      id: pageParam,
      text: { type: "string", description: "The comment." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const comment = await send(ctx, "notion", `/api/notion/pages/${id}/comments`, { text: args.text }, "Whether the comment was posted on the Notion page is unknown");
      return outcome("Commented on the Notion page", comment.url);
    },
  },
];
