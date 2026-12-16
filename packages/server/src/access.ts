import type { NextFunction, Request, Response } from "express";
import { tokenMatches } from "./auth.js";

/**
 * What a caller may do. `full` is everything; `read` may only look: the three
 * read tools over /mcp and GET requests on /api. It is granted by a second
 * bearer token (AUTH_TOKEN_READONLY) so an agent can be given access to the
 * memory without being able to change or delete it.
 *
 * `approve` comes from a third token (AUTH_TOKEN_APPROVE). It can read like
 * `read`, and it is the only token that may accept, reject or undo changes
 * waiting for a human (dream reviews). Once it is set, the full token loses
 * those routes, so an agent holding AUTH_TOKEN can propose changes but can
 * never approve its own work.
 */
export type Access = "full" | "read" | "approve";

/** The MCP tools that never change the bundle. Everything else needs `full`. */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  "memory_query",
  "memory_status",
  "memory_explain",
  // Model-free reads: search, read one concept, list the layout.
  "memory_search",
  "memory_read",
  "memory_list",
]);

export const isReadTool = (name: string): boolean => READ_TOOLS.has(name);

export interface AuthConfig {
  /** Full-access token; undefined means the server is open. */
  full?: string;
  /** Read-only token; only valid together with `full`. */
  readOnly?: string;
  /**
   * Approval token; only valid together with `full`. When set, it is the only
   * token that may use the approval routes (APPROVAL_ROUTES).
   */
  approve?: string;
}

/**
 * Read the token settings from the environment, refusing combinations that
 * would quietly leave the memory open or make the two tokens ambiguous.
 */
export function resolveAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const full = env.AUTH_TOKEN?.trim() || undefined;
  const readOnly = env.AUTH_TOKEN_READONLY?.trim() || undefined;
  const approve = env.AUTH_TOKEN_APPROVE?.trim() || undefined;
  if (!full && env.AUTH_REQUIRED === "true") {
    throw new Error("AUTH_REQUIRED=true but AUTH_TOKEN is unset — refusing to start open.");
  }
  if (readOnly && !full) {
    // With no full token the server is open, so every caller already has write
    // access: a read-only token would protect nothing.
    throw new Error(
      "AUTH_TOKEN_READONLY is set but AUTH_TOKEN is not — the server would be open to everyone with full access. Set AUTH_TOKEN too."
    );
  }
  if (readOnly && readOnly === full) {
    throw new Error("AUTH_TOKEN_READONLY must differ from AUTH_TOKEN.");
  }
  if (approve && !full) {
    // Open server: everyone could already approve, so the token would protect nothing.
    throw new Error(
      "AUTH_TOKEN_APPROVE is set but AUTH_TOKEN is not — the server would be open to everyone, approvals included. Set AUTH_TOKEN too."
    );
  }
  if (approve && (approve === full || approve === readOnly)) {
    throw new Error("AUTH_TOKEN_APPROVE must differ from AUTH_TOKEN and AUTH_TOKEN_READONLY.");
  }
  return { full, readOnly, approve };
}

/** Which access a presented token grants, or null when it grants none. */
export function accessFor(provided: string, config: AuthConfig): Access | null {
  if (!config.full) return "full"; // open server
  if (tokenMatches(provided, config.full)) return "full";
  if (config.readOnly && tokenMatches(provided, config.readOnly)) return "read";
  if (config.approve && tokenMatches(provided, config.approve)) return "approve";
  return null;
}

/**
 * Routes (method + path under /api) that act on a human's behalf: they let a
 * change that was waiting for review into the live memory, or throw it away.
 * Kept in one list so every guard and every new approval route agree.
 */
export const APPROVAL_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/dream\/reviews\/[^/]+\/(accept|reject)\/?$/ },
];

export const isApprovalRoute = (method: string, path: string): boolean =>
  APPROVAL_ROUTES.some((r) => r.method === method && r.path.test(path));

/** Tool names a JSON-RPC body asks to call (a single request or a batch). */
export function calledTools(body: unknown): string[] {
  const requests = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const r of requests) {
    if (r && typeof r === "object" && (r as { method?: unknown }).method === "tools/call") {
      const name = (r as { params?: { name?: unknown } }).params?.name;
      names.push(typeof name === "string" ? name : "");
    }
  }
  return names;
}

/**
 * /mcp: a read-only caller may not call a write tool. Checked on the request
 * body (including each member of a batch), so it holds however the tool list
 * was filtered, and answers 403 rather than a protocol-level "unknown tool".
 */
export function mcpAccessGuard(req: Request, res: Response, next: NextFunction): void {
  // The approval token approves over /api only; on /mcp it is read-only.
  if (res.locals.access !== "read" && res.locals.access !== "approve") return next();
  const denied = calledTools(req.body).filter((n) => !isReadTool(n));
  if (denied.length === 0) return next();
  const id = (Array.isArray(req.body) ? req.body[0] : req.body)?.id ?? null;
  res.status(403).json({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32003,
      message: `forbidden: this token is read-only and cannot call ${denied.map((n) => n || "(unnamed)").join(", ")}`,
    },
  });
}

/**
 * /api: a read-only caller may only read (GET/HEAD/OPTIONS). An approval
 * caller may read and use the approval routes, nothing else. When an approval
 * token is configured (res.locals.approvalSeparate), the full token may no
 * longer use the approval routes: whoever writes cannot also approve.
 */
export function apiAccessGuard(req: Request, res: Response, next: NextFunction): void {
  const access = res.locals.access as Access | undefined;
  const reading = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
  const approval = isApprovalRoute(req.method, req.path);
  if (access === "read") {
    if (reading) return next();
    return void res.status(403).json({ error: "forbidden: this token is read-only", access: "read" });
  }
  if (access === "approve") {
    if (reading || approval) return next();
    return void res
      .status(403)
      .json({ error: "forbidden: the approval token can only read and approve or reject reviews", access: "approve" });
  }
  if (approval && res.locals.approvalSeparate === true) {
    // `approval: true` tells the web UI to ask for the approval token and retry.
    return void res.status(403).json({
      error: "forbidden: approving or rejecting needs the approval token (AUTH_TOKEN_APPROVE), not the full token",
      access: "full",
      approval: true,
    });
  }
  next();
}
