import path from "node:path";
import { existsSync } from "node:fs";
import express, { type Express, type RequestHandler, type Router } from "express";
import cors from "cors";
import type { KnowledgeBase } from "@thelibrary/core";
import { mcpRouter } from "./mcp/http.js";
import { browseRouter } from "./api/browse.js";
import { chatRouter } from "./api/chat.js";
import { dreamRouter } from "./api/dream.js";
import { filesRouter } from "./api/files.js";
import { apiAccessGuard, mcpAccessGuard } from "./access.js";
import type { MemoryHost, ResolvedMemory } from "./host.js";

export interface AppOptions {
  /** Built web UI to serve, when present. */
  webDist?: string;
  /** Profile-management routes, mounted at /admin. */
  admin?: Router;
  /**
   * Unauthenticated liveness route (/health), mounted before auth: container
   * healthchecks cannot carry a token, and it exposes nothing sensitive.
   */
  health?: Router;
  /** Exact file API at /api/file (FILE_API=true). Off by default. */
  fileApi?: boolean;
}

/**
 * CORS origin policy. `origin: true` reflected any site's Origin header;
 * combined with optional auth, any page the browser visited could call the
 * memory API cross-origin. Default is same-origin only (the bundled web UI is
 * served same-origin, so it needs no config). Set CORS_ORIGINS to a comma list
 * to allow specific browser origins, or CORS_ORIGINS=* to reflect any origin.
 */
export function resolveCorsOrigin(env: NodeJS.ProcessEnv = process.env): cors.CorsOptions["origin"] {
  const raw = env.CORS_ORIGINS?.trim();
  if (!raw) return false;
  if (raw === "*") return true;
  const allow = new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
  return (origin, cb) => {
    // No Origin header = same-origin or a non-browser client (curl, stdio). Allow.
    if (!origin || allow.has(origin)) return cb(null, true);
    cb(new Error(`origin ${origin} not allowed by CORS_ORIGINS`));
  };
}

/** Largest JSON request body accepted, on every route that takes one. */
export const JSON_BODY_LIMIT = "4mb";

/**
 * The JSON body parser. Mount it only AFTER the route's token check: see
 * buildApp. One definition, so /mcp, /api and /admin share the same limit.
 */
export const jsonBody = (): RequestHandler => express.json({ limit: JSON_BODY_LIMIT });

/**
 * /mcp: a POST whose body our parser did not read is refused, so the MCP
 * transport never reads a body the tool guard has not seen. The parser skips a
 * Content-Type it does not accept as JSON, while the transport's own check is
 * looser (it trims characters the parser does not), and a call that slipped
 * between the two would reach the transport unguarded. Tools a token may not
 * use are disabled on its server as well, so this closes the gap rather than
 * a hole.
 */
export const requireParsedMcpBody: RequestHandler = (req, res, next) => {
  if (req.method !== "POST" || req.body !== undefined) return next();
  res.status(415).json({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32000, message: "unsupported media type: POST /mcp needs a JSON body sent with Content-Type: application/json" },
  });
};

/**
 * The HTTP application: /mcp and /api are served from whichever memory the
 * host resolves the request to, so the same wiring covers one bundle and
 * many profiles.
 */
export function buildApp(host: MemoryHost, options: AppOptions = {}): Express {
  const app = express();

  // Reflect the request origin; expose Mcp-Session-Id so browser MCP clients can
  // read it back off the initialize response.
  app.use(
    cors({
      origin: resolveCorsOrigin(),
      exposedHeaders: ["Mcp-Session-Id"],
      allowedHeaders: [
        "Content-Type",
        "Accept",
        "Authorization",
        "Mcp-Session-Id",
        "Mcp-Protocol-Version",
        "Last-Event-ID",
      ],
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    })
  );

  if (options.health) app.use(options.health);

  // The request body is read only after the token is accepted. Parsing it
  // first, for every path, let anyone who could reach the port make the server
  // buffer and parse up to the limit without presenting a credential. So the
  // parser is mounted per route, behind `authenticate` (and /admin mounts its
  // own behind the admin token). A request refused for its token (401), or on
  // /api for what its token may do (403), never has its body read into memory;
  // the /mcp tool guard has to read the body to see which tool is called. Paths
  // that take no body (health, the web UI) never parse one.
  const parseBody = jsonBody();

  // Routers close over one KnowledgeBase, so build them once per memory and
  // dispatch each request to the set belonging to the memory it resolved to.
  const routers = new WeakMap<KnowledgeBase, { mcp: Router; api: Router }>();
  const routersFor = (kb: KnowledgeBase, profile: string | null = null) => {
    let set = routers.get(kb);
    if (!set) {
      const api = express.Router().use(browseRouter(kb)).use(chatRouter(kb)).use(dreamRouter(kb, profile));
      if (options.fileApi) api.use(filesRouter(kb));
      set = { mcp: mcpRouter(kb), api };
      routers.set(kb, set);
    }
    return set;
  };
  const memoryOf = (res: express.Response) => res.locals.memory as ResolvedMemory;

  const authenticate: RequestHandler = (req, res, next) => host.authenticate(req, res, next);

  // mcpAccessGuard reads the JSON-RPC body (which tool is being called), so it
  // runs after the parser.
  app.use("/mcp", authenticate, parseBody, requireParsedMcpBody, mcpAccessGuard, (req, res, next) => routersFor(memoryOf(res).kb, memoryOf(res).profile).mcp(req, res, next));

  // Which memory this caller is talking to — lets the UI label the profile.
  app.get("/api/profile", authenticate, (_req, res) => {
    res.json({ mode: host.mode, profile: memoryOf(res).profile });
  });
  // apiAccessGuard decides on the method and path alone, so a token that may
  // not make this request is refused before its body is read too.
  app.use("/api", authenticate, apiAccessGuard, parseBody, (req, res, next) => routersFor(memoryOf(res).kb, memoryOf(res).profile).api(req, res, next));

  if (options.admin) app.use("/admin", options.admin);

  // Serve the built web UI in production (single container), with SPA fallback.
  const webDist = options.webDist;
  if (webDist && existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/(api|mcp|admin)).*/, (_req, res) => {
      res.sendFile(path.join(webDist, "index.html"));
    });
  }

  // JSON error handler. Without this, a malformed body (express.json throwing
  // SyntaxError) or an unhandled route error returns an HTML stack trace page to
  // an API client. Must be registered last and must take four args for Express
  // to recognise it as an error handler.
  app.use(
    (
      err: Error & { status?: number; statusCode?: number },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        // Response already in flight: delegate so Express destroys the socket
        // rather than trying to write a second set of headers.
        next(err);
        return;
      }
      const status = err.status ?? err.statusCode ?? 500;
      if (status >= 500) console.error("[thelibrary] unhandled error:", err.message);
      res.status(status).json({ error: status >= 500 ? "internal server error" : err.message });
    }
  );

  return app;
}
