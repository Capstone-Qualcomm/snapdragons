import { createSign } from "node:crypto";

// One chat completion from the model this process is set up with (see configuredModel). A board has none, so
// it asks the gateway's services (SERVICES_URL), which call the model for it.
// With onText, the reply streams in and onText gets all of it so far after each piece.
export type Message = { role: "system" | "user" | "assistant"; content: string };

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

// GCP's org policy forbids static API keys, so GCP_AI_KEY is a service account's JSON, base64-encoded,
// traded here for an hour-long token. No error may quote the key or the signed request.
async function mintToken(key: string): Promise<{ token: string; expiresAt: number }> {
  let assertion: string;
  let tokenUri: string;
  try {
    const account = JSON.parse(Buffer.from(key, "base64").toString("utf8")) as { client_email: string; private_key: string; token_uri: string };
    tokenUri = account.token_uri;
    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = { iss: account.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: tokenUri, iat: issuedAt, exp: issuedAt + 3600 };
    const unsigned = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url(claims)}`;
    assertion = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(account.private_key, "base64url")}`;
  } catch {
    throw new Error("GCP_AI_KEY is not a usable base64-encoded service account JSON.");
  }
  let response: Response;
  try {
    response = await fetch(tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Could not reach GCP for a model token.");
  }
  const result = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!response.ok || !result.access_token) throw new Error(`GCP refused the model token (HTTP ${response.status}).`);
  return { token: result.access_token, expiresAt: Date.now() + Number(result.expires_in ?? 0) * 1000 };
}

let cached: { key: string; token: string; expiresAt: number } | null = null;
let refreshing: { key: string; token: Promise<string> } | null = null;

// One token per key, refreshed a minute before it expires, and callers during a refresh share it.
function accessToken(key: string): Promise<string> {
  if (cached?.key === key && Date.now() < cached.expiresAt - 60_000) return Promise.resolve(cached.token);
  if (refreshing?.key === key) return refreshing.token;
  const token = mintToken(key)
    .then((minted) => {
      cached = { key, ...minted };
      return minted.token;
    })
    .finally(() => {
      refreshing = null;
    });
  refreshing = { key, token };
  return token;
}

// GCP_AI_ARMOR names a Model Armor template, and each prompt and reply must pass it. If it can't answer, the call
// fails, so a Model Armor outage stops model calls until it's back. Errors never quote the text being checked.
// It applies to whichever model is used. It only takes a Google token, so with your own model it still needs
// GCP_AI_KEY, and without one every call fails rather than going out unchecked.
async function screen(kind: "UserPrompt" | "ModelResponse", text: string, signal?: AbortSignal): Promise<void> {
  const armor = process.env.GCP_AI_ARMOR;
  if (!armor) return;
  const what = kind === "UserPrompt" ? "prompt" : "reply";
  if (!process.env.GCP_AI_KEY) throw new Error(`Model Armor could not check the ${what}: GCP_AI_ARMOR is set, but GCP_AI_KEY is not.`);
  const token = await accessToken(process.env.GCP_AI_KEY);
  const response = await fetch(`${armor.replace(/\/$/, "")}:sanitize${kind}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ [kind === "UserPrompt" ? "userPromptData" : "modelResponseData"]: { text } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Model Armor could not check the ${what} (HTTP ${response.status}).`);
  const state = ((await response.json()) as { sanitizationResult?: { filterMatchState?: string } }).sanitizationResult?.filterMatchState;
  if (state === "MATCH_FOUND") throw new Error(`Model Armor blocked the ${what}.`);
  if (state !== "NO_MATCH_FOUND") throw new Error(`Model Armor could not check the ${what}.`);
}

// The model this process calls itself, or null if it has none. Any server that speaks OpenAI's chat completions
// (AI_ENDPOINT and AI_MODEL, with AI_KEY sent as a Bearer token if the server wants one) wins over the team's
// model on GCP (GCP_AI_ENDPOINT, GCP_AI_KEY and GCP_AI_MODEL) when both are set, so trying your own model
// doesn't mean deleting the team's settings. AI_ENDPOINT without AI_MODEL is an error, not GCP, so prompts meant
// for your own server never go to GCP unnoticed; AI_MODEL alone points nowhere, so GCP is still used.
export function configuredModel(): { endpoint: string; model: string; authorization: () => Promise<string | undefined> } | null {
  const env = process.env;
  if (env.AI_ENDPOINT && !env.AI_MODEL) throw new Error("AI_ENDPOINT is set, but AI_MODEL is not. Set AI_MODEL to the name your server expects, or remove AI_ENDPOINT to use the GCP_AI_* model.");
  if (env.AI_ENDPOINT && env.AI_MODEL) return { endpoint: env.AI_ENDPOINT, model: env.AI_MODEL, authorization: async () => env.AI_KEY && `Bearer ${env.AI_KEY}` };
  if (env.GCP_AI_ENDPOINT && env.GCP_AI_KEY && env.GCP_AI_MODEL) {
    const key = env.GCP_AI_KEY;
    return { endpoint: env.GCP_AI_ENDPOINT, model: env.GCP_AI_MODEL, authorization: async () => `Bearer ${await accessToken(key)}` };
  }
  return null;
}

export async function complete(messages: Message[], maxTokens = 800, onText?: (text: string) => void, signal?: AbortSignal): Promise<string> {
  const services = process.env.SERVICES_URL;
  const proxy = services && `${services.replace(/\/$/, "")}/llm`;
  const stream = Boolean(onText);
  const setup = configuredModel();
  if (!setup) {
    if (!proxy) throw new Error("The model is not configured. Set AI_ENDPOINT and AI_MODEL, or GCP_AI_ENDPOINT, GCP_AI_KEY and GCP_AI_MODEL, or SERVICES_URL on a board.");
    const response = await fetch(proxy, { method: "POST", body: JSON.stringify({ messages, maxTokens, stream }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? `The model call failed (HTTP ${response.status}).`);
    if (!stream) return ((await response.json()) as { text?: string }).text ?? "";
    // The gateway streams the reply as plain text.
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      text += decoder.decode(chunk, { stream: true });
      onText!(text);
    }
    return text;
  }
  const authorization = await setup.authorization();
  // Only what came from outside: the system prompts are ours.
  await screen("UserPrompt", messages.filter((message) => message.role !== "system").map((message) => message.content).join("\n\n"), signal);
  const response = await fetch(`${setup.endpoint.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { ...(authorization && { Authorization: authorization }), "Content-Type": "application/json" },
    body: JSON.stringify({ model: setup.model, messages, max_tokens: maxTokens, stream }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`The model call failed (HTTP ${response.status}).`);
  if (!stream) {
    const result = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const reply = result.choices?.[0]?.message?.content ?? "";
    await screen("ModelResponse", reply, signal);
    return reply;
  }
  // Server-sent events: one "data: {json}" line per piece, then "data: [DONE]".
  let text = "";
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body!) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const piece = (JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> }).choices?.[0]?.delta?.content;
      if (piece) {
        text += piece;
        onText!(text);
      }
    }
  }
  // shortcut: a streamed reply is checked once it has finished, so a blocked one has already been shown. Hold it back if a stream ever shows more than a demo invite.
  await screen("ModelResponse", text, signal);
  return text;
}

// The first JSON object in a reply, since models sometimes wrap it in prose or a code fence.
export function jsonFrom<T>(text: string): T {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("The model did not answer in JSON.");
  return JSON.parse(text.slice(start, end + 1)) as T;
}

// A reply read whole when it is JSON alone, perhaps in a code fence, so a bare list or a value
// with braces inside its strings comes through as it was; otherwise its first JSON object.
export function jsonIn<T>(reply: string): T {
  try {
    return JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")) as T;
  } catch {
    return jsonFrom<T>(reply);
  }
}
