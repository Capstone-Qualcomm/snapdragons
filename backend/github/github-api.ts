import { apiAnswer, apiPath } from "../source-server.mts";
import type { ApiRule } from "../source-server.mts";
export type GitHubWorkItem = {
  id: string;
  kind: "issue" | "pull_request";
  repository: string;
  number: number;
  title: string;
  state: "open";
  updatedAt: string;
  url: string;
};

type GitHubApiIssue = {
  number?: number;
  title?: string;
  state?: string;
  updated_at?: string;
  html_url?: string;
  repository?: { full_name?: string };
  pull_request?: { html_url?: string };
};

// An issue or pull request in a search result, or the head of one read whole.
export type GitHubIssueSummary = {
  repository: string;
  number: number;
  kind: "issue" | "pull_request";
  title: string;
  // "merged" when GitHub gives the pull request a merged_at time; otherwise GitHub's open or closed.
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string | null;
  assignees: string[];
  labels: string[];
  comments: number;
  updatedAt: string;
  url: string;
};

// One issue or pull request whole. Comments, reviews and files are each GitHub's first 100;
// files are names and line counts, without their changes.
export type GitHubItem = GitHubIssueSummary & {
  body: string;
  stateReason: string | null;
  milestone: string | null;
  createdAt: string;
  closedAt: string | null;
  thread: Array<{ author: string | null; createdAt: string; body: string; url: string }>;
  pullRequest: {
    merged: boolean;
    mergedAt: string | null;
    base: string;
    head: string;
    requestedReviewers: string[];
    requestedTeams: string[];
    additions: number;
    deletions: number;
    changedFiles: number;
    // GitHub's review states: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or PENDING.
    reviews: Array<{ author: string | null; state: string; body: string; submittedAt: string | null }>;
    files: Array<{ filename: string; status: string; additions: number; deletions: number; previousFilename: string | null }>;
  } | null;
};

export type GitHubRepository = {
  fullName: string;
  private: boolean;
  archived: boolean;
  description: string;
  defaultBranch: string;
  pushedAt: string | null;
  url: string;
};

// Issues as /search/issues and /repos/{owner}/{repo}/issues/{number} give them.
type ApiIssue = {
  number?: number;
  title?: string;
  state?: string;
  draft?: boolean;
  user?: { login?: string } | null;
  assignees?: Array<{ login?: string }> | null;
  labels?: Array<string | { name?: string }>;
  comments?: number;
  updated_at?: string;
  html_url?: string;
  repository_url?: string;
  pull_request?: { merged_at?: string | null };
  body?: string | null;
  state_reason?: string | null;
  milestone?: { title?: string } | null;
  created_at?: string;
  closed_at?: string | null;
};

type ApiUser = { login?: string } | null;
type ApiComment = { user?: ApiUser; created_at?: string; body?: string | null; html_url?: string };
type ApiPull = {
  merged?: boolean;
  merged_at?: string | null;
  base?: { ref?: string };
  head?: { label?: string };
  requested_reviewers?: ApiUser[];
  requested_teams?: Array<{ name?: string }>;
  additions?: number;
  deletions?: number;
  changed_files?: number;
};
type ApiRepository = { full_name?: string; private?: boolean; archived?: boolean; description?: string | null; default_branch?: string; pushed_at?: string | null; html_url?: string };
type ApiReview = { user?: ApiUser; state?: string; body?: string | null; submitted_at?: string | null };
type ApiFile = { filename?: string; status?: string; additions?: number; deletions?: number; previous_filename?: string };

type GitHubApiOptions = {
  fetchImpl?: typeof fetch;
};

// GitHub's refusal or failure in words the person can act on, with the status to answer.
export type Failure = { status: number; error: string };

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH";
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  // How a successful answer is read, in place of reading it whole as JSON.
  read?: (response: Response) => Promise<Failure | { data: unknown }>;
};

const apiRoot = "https://api.github.com";
// What an agent's last-resort read may ask GitHub for: any path in its REST API, where every GET is a
// read. The token goes in the header only, never in the query.
const readable: ApiRule = (_path, query) => (query.has("access_token") ? "The token is sent for you: leave access_token out." : null);
const apiVersion = "2026-03-10";
// GitHub names have no slashes, and a repository cannot be called "." or "..", which a URL would read as a step up.
const OWNER = /^[A-Za-z0-9_-]{1,100}$/;
const REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export function createGitHubApi({ fetchImpl = globalThis.fetch }: GitHubApiOptions = {}) {
  // Every call to GitHub. doing finishes "could not ..." and "is not allowed to ...", like "post the comment".
  // A call that got no answer is a 502, so a write sent then is never reported as refused.
  async function request<T>(accessToken: string, path: string, doing: string, { method = "GET", query = {}, body, read }: RequestOptions = {}): Promise<Failure | { data: T; link: string | null }> {
    if (!accessToken) throw new Error("GitHub is not connected. Connect GitHub.");
    const url = new URL(path, apiRoot);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${accessToken}`,
          "X-GitHub-Api-Version": apiVersion,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body && JSON.stringify(body),
      });
    } catch {
      return { status: 502, error: `GitHub could not be reached to ${doing}. Please try again.` };
    }
    if (!response.ok) return failure(response, doing);
    if (read) {
      const answer = await read(response);
      return "error" in answer ? answer : { data: answer.data as T, link: response.headers.get("Link") };
    }
    const data = await response.json().catch(() => undefined) as T | undefined;
    if (data === undefined) return { status: 502, error: `GitHub answered with something unexpected while trying to ${doing}.` };
    return { data, link: response.headers.get("Link") };
  }

  async function postComment(accessToken: string, repository: string, issueNumber: number, body: unknown): Promise<Failure | { ok: true; url: string | null }> {
    const path = issuePath(repository, issueNumber);
    if (typeof body !== "string" || !body.trim()) throw new Error("Comment cannot be empty.");
    if (body.length > 65_536) throw new Error("Comment must be 65,536 characters or fewer.");
    const result = await request<{ html_url?: string }>(accessToken, `${path}/comments`, "post the comment", { method: "POST", body: { body } });
    if ("error" in result) return result;
    return { ok: true, url: result.data.html_url ?? null };
  }

  // Requests open issues assigned to signed-in user. Each result converted into small, consistent item.
  async function getAssignedOpenIssues(accessToken: string): Promise<GitHubWorkItem[]> {
    const items: GitHubWorkItem[] = [];
    let next: string | null = "/issues?filter=assigned&state=open&per_page=100";

    while (next) {
      const result: Failure | { data: unknown; link: string | null } = await request(accessToken, next, "load assigned issues");
      if ("error" in result) throw new Error(result.error);
      if (!Array.isArray(result.data)) throw new Error("GitHub returned an unexpected response while loading issues.");
      items.push(...(result.data as GitHubApiIssue[]).filter(isOpenAssignedItem).map(toWorkItem));
      next = getNextPageUrl(result.link);
    }

    return items;
  }

  // Issues and pull requests matching GitHub's search syntax, best match first: the first 100.
  async function search(accessToken: string, query: unknown): Promise<Failure | { total: number; incomplete: boolean; results: GitHubIssueSummary[] }> {
    if (typeof query !== "string" || !query.trim()) throw new Error("Give a search query.");
    if (query.length > 1000) throw new Error("A search query must be 1,000 characters or fewer.");
    const result = await request<{ total_count?: number; incomplete_results?: boolean; items?: ApiIssue[] }>(accessToken, "/search/issues", "search issues and pull requests", { query: { q: query, per_page: "100" } });
    if ("error" in result) return result;
    const items = Array.isArray(result.data.items) ? result.data.items : [];
    return {
      total: result.data.total_count ?? items.length,
      incomplete: result.data.incomplete_results === true,
      results: items.filter((item) => typeof item.number === "number" && typeof item.html_url === "string").map(toSummary),
    };
  }

  async function getItem(accessToken: string, repository: string, issueNumber: number): Promise<Failure | GitHubItem> {
    const path = issuePath(repository, issueNumber);
    const first100 = { query: { per_page: "100" } };
    const [issue, comments] = await Promise.all([
      request<ApiIssue>(accessToken, path, "load the issue or pull request"),
      request<ApiComment[]>(accessToken, `${path}/comments`, "load the comments", first100),
    ]);
    if ("error" in issue) return issue;
    if ("error" in comments) return comments;
    const item = {
      ...toSummary(issue.data),
      body: issue.data.body ?? "",
      stateReason: issue.data.state_reason ?? null,
      milestone: issue.data.milestone?.title ?? null,
      createdAt: issue.data.created_at ?? "",
      closedAt: issue.data.closed_at ?? null,
      thread: listOf(comments.data).map((comment) => ({ author: comment.user?.login ?? null, createdAt: comment.created_at ?? "", body: comment.body ?? "", url: comment.html_url ?? "" })),
    };
    if (!issue.data.pull_request) return { ...item, pullRequest: null };

    const pullPath = `${repositoryPath(repository)}/pulls/${issueNumber}`;
    const [pull, reviews, files] = await Promise.all([
      request<ApiPull>(accessToken, pullPath, "load the pull request"),
      request<ApiReview[]>(accessToken, `${pullPath}/reviews`, "load the pull request's reviews", first100),
      request<ApiFile[]>(accessToken, `${pullPath}/files`, "load the pull request's changed files", first100),
    ]);
    if ("error" in pull) return pull;
    if ("error" in reviews) return reviews;
    if ("error" in files) return files;
    return {
      ...item,
      pullRequest: {
        merged: pull.data.merged === true,
        mergedAt: pull.data.merged_at ?? null,
        base: pull.data.base?.ref ?? "",
        head: pull.data.head?.label ?? "",
        requestedReviewers: logins(pull.data.requested_reviewers),
        requestedTeams: (pull.data.requested_teams ?? []).map((team) => team.name ?? "").filter(Boolean),
        additions: pull.data.additions ?? 0,
        deletions: pull.data.deletions ?? 0,
        changedFiles: pull.data.changed_files ?? 0,
        reviews: listOf(reviews.data).map((review) => ({ author: review.user?.login ?? null, state: review.state ?? "", body: review.body ?? "", submittedAt: review.submitted_at ?? null })),
        files: listOf(files.data).map((file) => ({ filename: file.filename ?? "", status: file.status ?? "", additions: file.additions ?? 0, deletions: file.deletions ?? 0, previousFilename: file.previous_filename ?? null })),
      },
    };
  }

  // The repositories the app is installed on that this person can see, most recently pushed first:
  // the first 100 of each of the first 10 installations. total counts them all.
  async function getRepositories(accessToken: string): Promise<Failure | { total: number; repositories: GitHubRepository[] }> {
    const installations = await request<{ installations?: Array<{ id?: number }> }>(accessToken, "/user/installations", "list where the app is installed", { query: { per_page: "10" } });
    if ("error" in installations) return installations;
    const ids = (installations.data.installations ?? []).map((installation) => installation.id).filter((id) => Number.isSafeInteger(id));
    const pages = await Promise.all(ids.map((id) => request<{ total_count?: number; repositories?: ApiRepository[] }>(accessToken, `/user/installations/${id}/repositories`, "list the repositories", { query: { per_page: "100" } })));
    const failed = pages.find((page): page is Failure => "error" in page);
    if (failed) return failed;
    const answered = pages.flatMap((page) => ("error" in page ? [] : [page.data]));
    const repositories = answered.flatMap((page) => page.repositories ?? []).filter((repository) => typeof repository.full_name === "string").map((repository) => ({
      fullName: repository.full_name!,
      private: repository.private === true,
      archived: repository.archived === true,
      description: repository.description ?? "",
      defaultBranch: repository.default_branch ?? "",
      pushedAt: repository.pushed_at ?? null,
      url: repository.html_url ?? `https://github.com/${repository.full_name}`,
    }));
    repositories.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
    return { total: answered.reduce((sum, page) => sum + (page.total_count ?? page.repositories?.length ?? 0), 0), repositories };
  }

  // A new issue. GitHub drops labels and assignees the person may not set without saying so, so
  // the answer is the issue as GitHub made it.
  async function createIssue(accessToken: string, repository: string, fields: Record<string, unknown>): Promise<Failure | GitHubIssueSummary> {
    const path = `${repositoryPath(repository)}/issues`;
    if (fields.title === undefined) throw new Error("Give the issue a title.");
    const result = await request<ApiIssue>(accessToken, path, "create the issue", { method: "POST", body: issueFields(fields, ["title", "body", "labels", "assignees"]) });
    return "error" in result ? result : toSummary(result.data);
  }

  // Only the fields given change; labels and assignees given replace the old ones.
  async function updateIssue(accessToken: string, repository: string, issueNumber: number, changes: Record<string, unknown>): Promise<Failure | GitHubIssueSummary> {
    const path = issuePath(repository, issueNumber);
    const body = issueFields(changes, ["state", "title", "body", "labels", "assignees"]);
    if (!Object.keys(body).length) throw new Error("Give at least one change: state, title, body, labels or assignees.");
    const result = await request<ApiIssue>(accessToken, path, "change the issue", { method: "PATCH", body });
    return "error" in result ? result : toSummary(result.data);
  }

  // Anything else on GitHub the person's connection can read: a GET of one path in GitHub's REST API,
  // checked first, and GitHub's JSON answer as it is, or its refusal in its own words.
  async function read(accessToken: string, path: unknown): Promise<Failure | { answer: unknown }> {
    const checked = apiPath(path, apiRoot, readable);
    if ("error" in checked) throw new Error(checked.error);
    const result = await request<unknown>(accessToken, checked.path, "read that", { read: (response) => apiAnswer(response, "GitHub") });
    return "error" in result ? result : { answer: result.data };
  }

  return { read, createIssue, getAssignedOpenIssues, getItem, getRepositories, postComment, search, updateIssue };
}

// The API path of a repository's issue, checked so nothing can point the call elsewhere.
function issuePath(repository: string, issueNumber: number): string {
  return `${repositoryPath(repository)}/issues/${checkedNumber(issueNumber)}`;
}

function repositoryPath(repository: string): string {
  const [owner, repo, ...rest] = repository.split("/");
  if (rest.length || !OWNER.test(owner) || !REPO.test(repo ?? "")) throw new Error("Choose a valid GitHub repository, as owner/name.");
  return `/repos/${owner}/${repo}`;
}

// The fields of an issue to send GitHub, each checked against what GitHub takes.
function issueFields(fields: Record<string, unknown>, allowed: string[]): Record<string, unknown> {
  const unknown = Object.keys(fields).find((name) => !allowed.includes(name));
  if (unknown) throw new Error(`An issue has no field ${unknown}. Use ${allowed.join(", ")}.`);
  const { state, title, body, labels, assignees } = fields;
  if (state !== undefined && state !== "open" && state !== "closed") throw new Error("state must be open or closed.");
  if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 256)) throw new Error("A title must be 1 to 256 characters.");
  if (body !== undefined && (typeof body !== "string" || body.length > 65_536)) throw new Error("A body must be text of 65,536 characters or fewer.");
  if (labels !== undefined && !listWithin(labels, 100, (label) => label.trim().length > 0 && label.length <= 50)) throw new Error("labels must be a list of up to 100 label names, each 1 to 50 characters.");
  if (assignees !== undefined && !listWithin(assignees, 10, (login) => OWNER.test(login))) throw new Error("assignees must be a list of up to 10 GitHub logins.");
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

const listWithin = (value: unknown, most: number, valid: (item: string) => boolean) => Array.isArray(value) && value.length <= most && value.every((item) => typeof item === "string" && valid(item));

function checkedNumber(issueNumber: number): number {
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) throw new Error("Choose a valid GitHub issue or pull request.");
  return issueNumber;
}

async function failure(response: Response, doing: string): Promise<Failure> {
  const message = await githubMessage(response);
  if (response.status === 401) return { status: 401, error: "GitHub authorization expired. Reconnect GitHub." };

  const remaining = response.headers.get("X-RateLimit-Remaining");
  const reset = response.headers.get("X-RateLimit-Reset");
  const retryAfter = response.headers.get("Retry-After");
  if (response.status === 429 || (response.status === 403 && (remaining === "0" || /rate limit|abuse detection/i.test(message)))) {
    if (retryAfter && Number.isFinite(Number(retryAfter))) return { status: response.status, error: `GitHub rate limit reached. Try again in ${retryAfter} seconds.` };
    if (remaining === "0" && reset && Number.isFinite(Number(reset))) return { status: response.status, error: `GitHub rate limit reached. Try again after ${new Date(Number(reset) * 1000).toUTCString()}.` };
    return { status: response.status, error: "GitHub rate limit reached. Wait a minute, then try again." };
  }

  const said = message ? ` GitHub said: ${message}` : "";
  const accepted = response.headers.get("X-Accepted-GitHub-Permissions");
  if (response.status === 403 && (/resource not accessible|insufficient|permission/i.test(message) || accepted)) {
    const required = accepted ? ` GitHub reports the required permission as ${accepted}.` : "";
    return { status: 403, error: `This app is not allowed to ${doing} there: the GitHub app is not installed on that repository, or its permissions there do not allow it.${required}${said}` };
  }
  if (response.status === 404) {
    return { status: 404, error: `GitHub could not ${doing}: it found no such repository, issue or pull request, or this app cannot see it.${said}` };
  }
  if (response.status >= 400 && response.status < 500) {
    return { status: response.status, error: message ? `GitHub refused to ${doing}: ${message}` : `GitHub refused to ${doing} (HTTP ${response.status}).` };
  }
  return { status: 502, error: `GitHub could not ${doing} (HTTP ${response.status}). Please try again.${said}` };
}

// GitHub's message, with the details a validation failure lists ("Validation Failed: ...").
async function githubMessage(response: Response): Promise<string> {
  const result = await response.json().catch(() => null) as { message?: unknown; errors?: unknown } | null;
  const message = typeof result?.message === "string" ? result.message : "";
  const details = Array.isArray(result?.errors)
    ? result.errors.map((error: unknown) => (error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "")).filter(Boolean)
    : [];
  return [message, ...details].filter(Boolean).join(": ");
}

function isOpenAssignedItem(item: GitHubApiIssue): boolean {
  return typeof item.number === "number"
    && typeof item.title === "string"
    && item.state === "open"
    && typeof item.repository?.full_name === "string"
    && typeof item.html_url === "string"
    && typeof item.updated_at === "string";
}

function toWorkItem(item: GitHubApiIssue): GitHubWorkItem {
  const repository = item.repository!.full_name!;
  const number = item.number!;
  return {
    id: `github:${repository}#${number}`,
    kind: item.pull_request ? "pull_request" : "issue",
    repository,
    number,
    title: item.title!,
    state: "open",
    updatedAt: item.updated_at!,
    url: item.pull_request?.html_url ?? item.html_url!,
  };
}

function toSummary(issue: ApiIssue): GitHubIssueSummary {
  return {
    // repository_url is https://api.github.com/repos/{owner}/{repo}.
    repository: (issue.repository_url ?? "").split("/").slice(-2).join("/"),
    number: issue.number!,
    kind: issue.pull_request ? "pull_request" : "issue",
    title: issue.title ?? "",
    state: issue.pull_request?.merged_at ? "merged" : issue.state === "closed" ? "closed" : "open",
    draft: issue.draft === true,
    author: issue.user?.login ?? null,
    assignees: logins(issue.assignees),
    labels: (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name ?? "")).filter(Boolean),
    comments: issue.comments ?? 0,
    updatedAt: issue.updated_at ?? "",
    url: issue.html_url!,
  };
}

const listOf = <T>(value: T[]) => (Array.isArray(value) ? value : []);

const logins = (users: Array<{ login?: string } | null> | null | undefined) => (users ?? []).map((user) => user?.login ?? "").filter(Boolean);

function getNextPageUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const nextLink = linkHeader.split(",").find((link) => /rel="next"/.test(link));
  return nextLink?.match(/<([^>]+)>/)?.[1] ?? null;
}
