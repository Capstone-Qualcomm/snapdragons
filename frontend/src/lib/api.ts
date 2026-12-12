import { apiPath } from "./urls";

// What api() throws: the server's sentence as the message, so it can be shown on the page as it is,
// with the HTTP status (0 when the server could not be reached at all) and the server's code for a
// refusal the page acts on, such as "no_source", so the page never has to read the sentence.
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// GETs, or POSTs body as JSON, to one of the backends. Any failure becomes an
// ApiError whose message can be shown on the page as it is.
export async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(apiPath(path), body === undefined ? { cache: "no-store" } : {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Could not reach the app server. Check that it is running.");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) throw new ApiError(response.status, result?.error ?? `The app server answered with HTTP ${response.status}.`, typeof result?.code === "string" ? result.code : null);
  return result as T;
}
