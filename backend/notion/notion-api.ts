import type { NotionConnection } from "./notion-auth.ts";

const notionVersion = "2026-03-11";
const pageSize = 100;

export type NotionPage = {
  id: string;
  title: string;
  updatedAt: string;
  url: string;
};

export type NotionPageContent = NotionPage & { content: string };

type SearchPage = {
  object?: string;
  id?: string;
  url?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  properties?: Record<string, unknown>;
};

type SearchResponse = {
  results?: SearchPage[];
  has_more?: boolean;
  next_cursor?: string | null;
};

type NotionApiOptions = {
  notionConnection: NotionConnection;
  fetchImpl: typeof fetch;
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
};

export function createNotionApi({ notionConnection, fetchImpl, getAccessToken }: NotionApiOptions) {
  async function search(cursor?: string): Promise<SearchResponse> {
    const request = async (forceRefresh = false) => {
      const accessToken = await getAccessToken(forceRefresh);
      return fetchImpl("https://api.notion.com/v1/search?filter_properties=title", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Notion-Version": notionVersion,
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          filter: { property: "object", value: "page" },
          page_size: pageSize,
          sort: { direction: "descending", timestamp: "last_edited_time" },
          ...(cursor ? { start_cursor: cursor } : {}),
        }),
      });
    };

    let response = await request();
    if (response.status === 401) response = await request(true);
    if (!response.ok) {
      if (response.status === 401) throw new Error("Notion authorization expired. Reconnect Notion.");
      if (response.status === 403) throw new Error("Notion denied access to shared pages. Check the pages shared with this connection.");
      if (response.status === 429) throw new Error("Notion is busy. Wait a moment and refresh the report.");
      throw new Error(`Notion could not load shared pages (${response.status}).`);
    }
    return await response.json() as SearchResponse;
  }

  function pageTitle(properties: Record<string, unknown> = {}): string {
    for (const property of Object.values(properties)) {
      if (!property || typeof property !== "object") continue;
      const value = property as { type?: string; title?: Array<{ plain_text?: string; text?: { content?: string } }> };
      if (value.type !== "title" && !Array.isArray(value.title)) continue;
      const title = (value.title ?? []).map((part) => part.plain_text ?? part.text?.content ?? "").join("").trim();
      if (title) return title;
    }
    return "Untitled";
  }

  async function getPages(): Promise<NotionPage[]> {
    if (!notionConnection.connected || !notionConnection.token) {
      throw new Error("Notion is not connected. Connect Notion.");
    }

    const pages: NotionPage[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await search(cursor);
      for (const page of result.results ?? []) {
        if (page.object !== "page" || !page.id || !page.url || page.in_trash) continue;
        pages.push({
          id: page.id,
          title: pageTitle(page.properties),
          updatedAt: page.last_edited_time ?? "",
          url: page.url,
        });
      }
      if (result.has_more && !result.next_cursor) throw new Error("Notion indicated more pages without returning a page cursor.");
      const next = result.has_more ? result.next_cursor ?? undefined : undefined;
      if (!next) break;
      if (seen.has(next)) throw new Error("Notion returned a repeated page cursor. Try refreshing again.");
      seen.add(next);
      cursor = next;
    } while (cursor);

    return pages;
  }

  // Read the blocks in a shared page for Assistant actions. Content is fetched on
  // demand and is never added to the Documents listing response.
  async function getPageContent(pageId: string): Promise<NotionPageContent> {
    if (!notionConnection.connected || !notionConnection.token) {
      throw new Error("Notion is not connected. Connect Notion.");
    }
    const pages = await getPages();
    const page = pages.find((candidate) => candidate.id === pageId);
    if (!page) throw new Error("That Notion page is not shared with this connection. Refresh Documents and try again.");

    async function readBlocks(parentId: string, depth: number): Promise<string[]> {
      if (depth > 5) return [];
      const lines: string[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const request = async (forceRefresh = false) => {
          const accessToken = await getAccessToken(forceRefresh);
          const query = new URLSearchParams({ page_size: String(pageSize), ...(cursor ? { start_cursor: cursor } : {}) });
          return fetchImpl(`https://api.notion.com/v1/blocks/${encodeURIComponent(parentId)}/children?${query}`, {
            headers: { Accept: "application/json", "Notion-Version": notionVersion, Authorization: `Bearer ${accessToken}` },
          });
        };
        let response = await request();
        if (response.status === 401) response = await request(true);
        if (!response.ok) {
          if (response.status === 401) throw new Error("Notion authorization expired. Reconnect Notion.");
          if (response.status === 403) throw new Error("Notion denied access to this page. Check the pages shared with this connection.");
          throw new Error(`Notion could not read this page (${response.status}).`);
        }
        const result = await response.json() as { results?: Array<Record<string, unknown>>; has_more?: boolean; next_cursor?: string | null };
        for (const block of result.results ?? []) {
          const type = typeof block.type === "string" ? block.type : "";
          const value = block[type] as { rich_text?: Array<{ plain_text?: string; text?: { content?: string } }>; title?: Array<{ plain_text?: string; text?: { content?: string } }> } | undefined;
          const text = [...(value?.rich_text ?? []), ...(value?.title ?? [])].map((part) => part.plain_text ?? part.text?.content ?? "").join("").trim();
          if (text) lines.push(text);
          if (block.has_children === true && typeof block.id === "string") lines.push(...await readBlocks(block.id, depth + 1));
          if (lines.join("\n").length >= 50_000) break;
        }
        if (lines.join("\n").length >= 50_000) break;
        if (result.has_more && !result.next_cursor) throw new Error("Notion indicated more page content without returning a cursor.");
        const next = result.has_more ? result.next_cursor ?? undefined : undefined;
        if (!next) break;
        if (seen.has(next)) throw new Error("Notion returned a repeated content cursor. Try again.");
        seen.add(next);
        cursor = next;
      } while (cursor);
      return lines;
    }

    return { ...page, content: (await readBlocks(pageId, 0)).join("\n").slice(0, 50_000) };
  }

  return { getPages, getPageContent };
}
