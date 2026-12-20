export interface TreeNode {
  name: string;
  path: string;
  kind: "directory" | "concept" | "reserved";
  type?: string;
  title?: string;
  description?: string;
  children?: TreeNode[];
}

export interface Concept {
  path: string;
  frontmatter: Record<string, unknown> & { type: string };
  body: string;
}

export interface SearchHit {
  path: string;
  type: string;
  title?: string;
  description?: string;
  snippet?: string;
}

export interface LogEntry {
  date: string;
  action: "Creation" | "Update" | "Deletion";
  summary: string;
}

export interface ConformanceReport {
  conformant: boolean;
  conceptCount: number;
  directoryCount: number;
  issues: { path: string; severity: "error" | "warning"; message: string }[];
}

export interface GraphNode {
  path: string;
  title?: string;
  type?: string;
  description?: string;
  links: number;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: { source: string; target: string }[];
}

export interface TraceStep {
  seq: number;
  tool: string;
  summary: string;
  paths: string[];
  write?: boolean;
}

export interface TraceSummary {
  id: string;
  kind: "query" | "mutation" | "chat";
  input: string;
  startedAt: string;
  durationMs: number;
  notation: string;
  stepCount: number;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface QueryTrace extends TraceSummary {
  steps: TraceStep[];
  answer: string;
}

/** Which memory this session is talking to. `profile` is null when the server hosts a single memory. */
export interface ProfileInfo {
  mode: "single" | "profiles";
  profile: string | null;
}

export interface AppConfig {
  model: string;
  format: "openai" | "anthropic" | string;
  fallbackConfigured: boolean;
}

/**
 * A change waiting on a dream/* branch for accept or reject: a dream run
 * (DREAM_MODE=review) or an agent's proposal (AUTH_TOKEN_PROPOSE).
 */
export interface DreamReview {
  id: string;
  branch: string;
  /** Missing from servers older than proposals; treat as "dream". */
  kind?: "dream" | "proposal";
  createdAt: string;
  title: string;
  summary: string;
  filesChanged: string[];
  base: string;
  liveCommitsSince: number;
  /** A proposal made by Redo: the id of the original, archived at refs/thelibrary/replaced/<id>. */
  redoOf?: string;
  /** With redoOf: the first original of the redo chain. */
  redoRoot?: string;
  /** With redoOf: the original is still pending (the redo was cut short), not archived. */
  redoOfPending?: boolean;
  /** The review's tip commit; sent back with accept/reject/redo/Merge all so only the review shown is acted on. */
  sha?: string;
  /** A pending proposal that redoes this one: check it, then reject this (it cannot be accepted meanwhile). */
  replacedBy?: string;
  /** replacedBy is the commit of a redo already accepted: reject this. */
  replacedMerged?: boolean;
}

/** The parts of /api/dream/status the UI uses. */
export interface DreamStatus {
  enabled: boolean;
  interval: string | null;
  mode: string;
  running: boolean;
  nextRunAt: string | null;
  reviews: DreamReview[];
  /** Dream commits in the live memory, newest first (survive restarts). */
  commits?: { commit: string; date: string; message: string }[];
  /** This process's recent runs, newest first (reset on restart). */
  history?: DreamRun[];
}

/** One dream run as the server recorded it. */
export interface DreamRun {
  startedAt: string;
  durationMs: number;
  ran: boolean;
  outcome?: string;
  reason?: string;
  summary?: string;
  filesChanged: string[];
  error?: string;
  reviewBranch?: string;
}

export type UndoResult =
  | { ok: true; commit: string; undone: string; filesChanged: string[] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "already_undone"; by: string }
  | { ok: false; reason: "conflict"; conflicts: string[] }
  | { ok: false; reason: "forgotten"; files: string[]; message: string }
  | { ok: false; reason: "nothing_to_undo" }
  | { ok: false; reason: "error"; message: string };

export type AcceptResult =
  | { ok: true; commit: string; filesChanged: string[]; revertCommand: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; conflicts: string[] }
  | { ok: false; reason: "forgotten"; files: string[]; message: string }
  /** A redo of this proposal is running. */
  | { ok: false; reason: "busy"; message: string }
  /** A pending review redoes this one. */
  | { ok: false; reason: "replaced"; by: string; message: string }
  /** Not the review that was shown (the id now names another one). */
  | { ok: false; reason: "changed"; message: string }
  /** Already merged earlier; its leftover branch was removed. */
  | { ok: false; reason: "already_merged"; message: string }
  | { ok: false; reason: "error"; message: string };

/** One review's outcome in Merge all. */
export type AcceptAllItem = { id: string; kind?: "dream" | "proposal"; title?: string } & (
  | { status: "accepted"; commit: string; filesChanged: string[] }
  | { status: "skipped"; message: string }
  | { status: "conflict"; conflicts: string[] }
  | { status: "forgotten"; files: string[]; message: string }
  | { status: "error"; message: string }
);

export type AcceptAllResult =
  | { ok: true; results: AcceptAllItem[]; accepted: number; conflicts: number; forgotten: number; skipped: number; errors: number }
  | { ok?: false; reason?: string; message?: string; error?: string };

export type RedoResult =
  | { ok: true; id: string; branch: string; redoOf: string; archived?: string; landed?: true }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: string; message: string };

const TOKEN_KEY = "thelibrary-token";
/** Where the token was saved before the rename to theLibrary; moved once on first read. */
const LEGACY_TOKEN_KEY = "understory-token";

export function getAuthToken(): string {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token !== null) return token;
  const legacy = localStorage.getItem(LEGACY_TOKEN_KEY);
  if (legacy === null) return "";
  localStorage.setItem(TOKEN_KEY, legacy);
  localStorage.removeItem(LEGACY_TOKEN_KEY);
  return legacy;
}

export function setAuthToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** Headers for API calls — includes the bearer token when one is stored. */
export function authHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** On a 401: whether the server wants a profile key or its single AUTH_TOKEN. */
    public readonly authMode?: ProfileInfo["mode"]
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Resolve an API path against the page URL so calls work when the UI is served
 * behind a path-prefixing reverse proxy (e.g. https://host/thelibrary/), where
 * a root-absolute "/api/..." would escape the prefix. Matches how the page's
 * relative asset URLs resolve.
 */
export function apiUrl(path: string): string {
  return new URL(path.replace(/^\//, ""), document.baseURI).toString();
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(apiUrl(url), { headers: authHeaders() });
  if (!res.ok) {
    const body = await res.text();
    let authMode: ProfileInfo["mode"] | undefined;
    try {
      const mode = (JSON.parse(body) as { mode?: unknown }).mode;
      if (mode === "single" || mode === "profiles") authMode = mode;
    } catch {
      // Not JSON: no mode to report.
    }
    throw new ApiError(res.status, `${res.status} ${body}`, authMode);
  }
  return res.json();
}

async function getText(url: string): Promise<string> {
  const res = await fetch(apiUrl(url), { headers: authHeaders() });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${await res.text()}`);
  return res.text();
}

const APPROVAL_KEY = "thelibrary-approval-token";

/**
 * The approval token (AUTH_TOKEN_APPROVE), when the server has one. Kept for
 * this browser tab only (sessionStorage), so it is asked for again after the
 * tab closes: approving stays a deliberate act.
 */
function approvalToken(): string {
  return sessionStorage.getItem(APPROVAL_KEY) ?? "";
}

/**
 * POST to an approval route (accept, reject, merge all, redo, undo). Uses the approval token when one
 * is held for this tab. If the server answers that approving needs the
 * approval token, ask for it once and retry.
 */
async function approvalPost<T>(url: string, body?: unknown): Promise<T> {
  const json: Record<string, string> = body === undefined ? {} : { "Content-Type": "application/json" };
  const send = (token: string) =>
    fetch(apiUrl(url), {
      method: "POST",
      headers: { ...json, ...(token ? { Authorization: `Bearer ${token}` } : authHeaders()) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  let res = await send(approvalToken());
  if (res.status === 401 && approvalToken()) {
    // A stale approval token: drop it and fall back to asking.
    sessionStorage.removeItem(APPROVAL_KEY);
    res = await send("");
  }
  if (res.status === 403) {
    const body = (await res.clone().json().catch(() => ({}))) as { approval?: unknown };
    if (body.approval === true) {
      const key = window
        .prompt("This needs the approval token (AUTH_TOKEN_APPROVE). Paste it to continue:")
        ?.trim();
      if (key) {
        res = await send(key);
        if (res.status !== 401 && res.status !== 403) sessionStorage.setItem(APPROVAL_KEY, key);
      }
    }
  }
  return parseBody<T>(res);
}

/** POST returning the JSON body for any status: callers branch on its own fields. */
async function post<T>(url: string): Promise<T> {
  return parseBody<T>(await fetch(apiUrl(url), { method: "POST", headers: authHeaders() }));
}

async function parseBody<T>(res: Response): Promise<T> {
  const body = await res.text();
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new ApiError(res.status, `${res.status} ${body}`);
  }
}

export const api = {
  tree: () => get<TreeNode>("/api/tree"),
  concept: (path: string) => get<Concept>(`/api/concept?path=${encodeURIComponent(path)}`),
  search: (q: string) => get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  log: () => get<LogEntry[]>("/api/log"),
  validate: () => get<ConformanceReport>("/api/validate"),
  graph: () => get<GraphData>("/api/graph"),
  traces: () => get<TraceSummary[]>("/api/traces"),
  trace: (id: string) => get<QueryTrace>(`/api/trace?id=${encodeURIComponent(id)}`),
  config: () => get<AppConfig>("/api/config"),
  profile: () => get<ProfileInfo>("/api/profile"),
  dreamStatus: () => get<DreamStatus>("/api/dream/status"),
  reviewDiff: (id: string) => getText(`/api/dream/reviews/${encodeURIComponent(id)}/diff`),
  // Each review action sends the tip commit that was shown, when the server gave one.
  acceptReview: (id: string, sha?: string) =>
    approvalPost<AcceptResult>(`/api/dream/reviews/${encodeURIComponent(id)}/accept`, sha ? { sha } : undefined),
  rejectReview: (id: string, sha?: string) =>
    approvalPost<{ ok: true; rejected: string } | { error: string; reason?: string }>(
      `/api/dream/reviews/${encodeURIComponent(id)}/reject`,
      sha ? { sha } : undefined
    ),
  /** Merge all: only the reviews the user was shown (ids, and each one's tip commit). */
  acceptAllReviews: (ids: string[], shas: Record<string, string> = {}) =>
    approvalPost<AcceptAllResult>("/api/dream/reviews/accept-all", { ids, shas }),
  /** `instruction`: Edit and redo, for a proposal whose stored instruction may be cut or is missing. */
  redoReview: (id: string, sha?: string, instruction?: string) =>
    approvalPost<RedoResult>(
      `/api/dream/reviews/${encodeURIComponent(id)}/redo`,
      sha || instruction !== undefined ? { ...(sha ? { sha } : {}), ...(instruction !== undefined ? { instruction } : {}) } : undefined
    ),
  undoDream: (commit: string) => approvalPost<UndoResult>(`/api/dream/undo/${encodeURIComponent(commit)}`),
  dreamNow: () => post<{ started: true } | { error: string }>("/api/dream/run"),
};
