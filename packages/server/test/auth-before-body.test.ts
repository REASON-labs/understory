import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { KnowledgeBase } from "@thelibrary/core";
import { adminRouter } from "../src/admin.js";
import { buildApp } from "../src/app.js";
import { profileMemoryHost, singleMemoryHost } from "../src/host.js";
import { ProfileRegistry } from "../src/profiles.js";

/**
 * The token is checked before the request body is read. Three observations
 * tell "refused first" from "parsed first", and each fails on the old order
 * (express.json mounted ahead of authenticate):
 *
 *   - a bad token with malformed JSON is answered 401, not the parser's 400;
 *   - a bad token with a body over the limit is answered 401, not 413;
 *   - a bad token whose body is announced but never sent is answered at once,
 *     where a server that reads the body first waits for it.
 */

const FULL = "full-token-123";
const RO = "readonly-token-456";
const APPROVE = "approve-token-789";
const PROPOSE = "propose-token-abc";
const ADMIN = "admin-secret-xyz";
const BAD = "not-a-real-token";

const MALFORMED = '{"jsonrpc": "2.0", "method": ';
/** Over the 4 MB limit, and valid JSON, so only its size can be objected to. */
const OVERSIZED = JSON.stringify({ pad: "x".repeat(5 * 1024 * 1024) });
const MCP_ACCEPT = "application/json, text/event-stream";

let root: string;
let server: Server | undefined;
let base: string;
let port: number;

async function listen(app: express.Express): Promise<void> {
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      port = (server!.address() as AddressInfo).port;
      base = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

function post(pathname: string, token: string | undefined, body: string, method = "POST"): Promise<Response> {
  return fetch(base + pathname, {
    method,
    headers: {
      "Content-Type": "application/json",
      Accept: MCP_ACCEPT,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
}

/**
 * Send only the request head, announcing a body that never arrives. Resolves
 * with the status code once a response head comes back, or "no answer" if the
 * server is still waiting for the body after `waitMs`.
 */
function headOnly(pathname: string, token: string | undefined, waitMs = 1500, method = "POST"): Promise<number | "no answer"> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let seen = "";
    const done = (value: number | "no answer") => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done("no answer"), waitMs);
    socket.on("connect", () => {
      socket.write(
        `${method} ${pathname} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          "Content-Type: application/json\r\n" +
          `Accept: ${MCP_ACCEPT}\r\n` +
          (token ? `Authorization: Bearer ${token}\r\n` : "") +
          "Content-Length: 4096\r\n" +
          "\r\n"
      );
    });
    socket.on("data", (chunk) => {
      seen += chunk.toString("latin1");
      const match = /^HTTP\/1\.1 (\d{3})/.exec(seen);
      if (match) done(Number(match[1]));
    });
    socket.on("error", () => done("no answer"));
  });
}

/**
 * One request over a raw socket with exactly these headers and body bytes
 * (fetch refuses a GET with a body and normalises header values). Resolves
 * with the status code.
 */
function raw(method: string, pathname: string, headers: Record<string, string>, body: string): Promise<number | "no answer"> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let seen = Buffer.alloc(0);
    const done = (value: number | "no answer") => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done("no answer"), 3000);
    socket.on("connect", () => {
      const payload = Buffer.from(body, "utf-8");
      const head =
        `${method} ${pathname} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n` +
        Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join("") +
        `Content-Length: ${payload.length}\r\n\r\n`;
      // latin1 keeps a byte such as 0xA0 in a header value as that one byte.
      socket.write(Buffer.concat([Buffer.from(head, "latin1"), payload]));
    });
    socket.on("data", (chunk) => {
      seen = Buffer.concat([seen, chunk]);
      const match = /^HTTP\/1\.1 (\d{3})/.exec(seen.toString("latin1"));
      if (match) done(Number(match[1]));
    });
    socket.on("error", () => done("no answer"));
  });
}

const rpc = (method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
const callTool = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "tl-auth-body-"));
});
afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  });
  server = undefined;
  delete process.env.CORS_ORIGINS;
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("one memory: the token is checked before the body is read", () => {
  beforeEach(async () => {
    const kb = new KnowledgeBase(root);
    await kb.writeConcept("/svc/billing.md", { type: "Service", title: "Billing" }, "Billing handles invoices.\n", "Added billing.");
    const health = express.Router().get("/health", (_req, res) => void res.json({ status: "ok" }));
    process.env.CORS_ORIGINS = "https://ui.example";
    await listen(
      buildApp(singleMemoryHost(kb, { full: FULL, readOnly: RO, approve: APPROVE, propose: PROPOSE }), { health, fileApi: true })
    );
  });

  const guarded = ["/mcp", "/api/chat", "/api/file", "/api/dream/reviews/some-id/accept"];

  for (const route of guarded) {
    for (const [label, token] of [
      ["a wrong token", BAD],
      ["no token", undefined],
    ] as const) {
      it(`${route}: ${label} with malformed JSON is refused 401, not answered by the parser`, async () => {
        const res = await post(route, token, MALFORMED);
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe('Bearer realm="thelibrary"');
        expect(await res.json()).toEqual({ error: "unauthorized: set Authorization: Bearer <AUTH_TOKEN>", mode: "single" });
      });
    }

    it(`${route}: a wrong token with a body over the limit is refused 401, not 413`, async () => {
      const res = await post(route, BAD, OVERSIZED);
      expect(res.status).toBe(401);
    });

    it(`${route}: a wrong token is refused without waiting for the body`, async () => {
      expect(await headOnly(route, BAD)).toBe(401);
      expect(await headOnly(route, undefined)).toBe(401);
    });
  }

  it("a good token's body is still waited for, so the head-only check does measure body reading", async () => {
    expect(await headOnly("/mcp", FULL, 700)).toBe("no answer");
  });

  it("a good token with malformed JSON still gets a clear JSON 400", async () => {
    for (const route of ["/mcp", "/api/chat"]) {
      const res = await post(route, FULL, MALFORMED);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      expect((await res.json()).error).toMatch(/JSON/i);
    }
  });

  it("a good token with a body over the limit still gets 413", async () => {
    for (const route of ["/mcp", "/api/chat"]) {
      const res = await post(route, FULL, OVERSIZED);
      expect(res.status).toBe(413);
      expect(typeof (await res.json()).error).toBe("string");
    }
  });

  it("a good token's body is parsed: MCP lists tools, and the API reads its fields", async () => {
    const list = await post("/mcp", FULL, rpc("tools/list"));
    expect(list.status).toBe(200);
    const names = ((await list.json()).result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain("memory_read");
    expect(names).toContain("memory_add");

    // The handler saw the parsed body: its own validation message, not a parser or auth error.
    const chat = await post("/api/chat", FULL, JSON.stringify({ messages: [] }));
    expect(chat.status).toBe(400);
    expect((await chat.json()).error).toBe("body.messages must not be empty");
  });

  it("a good token reads a concept over MCP with no model involved", async () => {
    const res = await post("/mcp", RO, callTool("memory_read", { path: "/svc/billing.md" }));
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("Billing handles invoices.");
  });

  it("the read-only token: read tools listed, a write call refused with its reason", async () => {
    const list = await post("/mcp", RO, rpc("tools/list"));
    const names = ((await list.json()).result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain("memory_read");
    expect(names).not.toContain("memory_add");

    const res = await post("/mcp", RO, callTool("memory_add", { content: "x" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe("forbidden: this token is read-only and cannot call memory_add");

    const api = await post("/api/chat", RO, JSON.stringify({ messages: [] }));
    expect(api.status).toBe(403);
    expect(await api.json()).toEqual({ error: "forbidden: this token is read-only", access: "read" });
  });

  it("the propose token: may propose over MCP, is refused memory_forget and /api writes with their reasons", async () => {
    const list = await post("/mcp", PROPOSE, rpc("tools/list"));
    const names = ((await list.json()).result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain("memory_add");
    expect(names).not.toContain("memory_forget");

    const res = await post("/mcp", PROPOSE, callTool("memory_forget", { path: "/svc/billing.md" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe("forbidden: this token is propose-only and cannot call memory_forget");

    const api = await post("/api/chat", PROPOSE, JSON.stringify({ messages: [] }));
    expect(api.status).toBe(403);
    expect(await api.json()).toEqual({ error: "forbidden: this token is propose-only", access: "propose" });
  });

  it("the approve token: approval routes reach their handler with the body parsed; other writes are refused", async () => {
    // The handler runs (and reads req.body.sha): an unknown review is its own answer, not 401/403.
    const accept = await post("/api/dream/reviews/no-such-review/accept", APPROVE, JSON.stringify({ sha: "abc" }));
    expect([401, 403]).not.toContain(accept.status);
    expect(accept.status).toBeLessThan(500);

    const other = await post("/api/chat", APPROVE, JSON.stringify({ messages: [] }));
    expect(other.status).toBe(403);
    expect((await other.json()).access).toBe("approve");

    const mcp = await post("/mcp", APPROVE, callTool("memory_add", { content: "x" }));
    expect(mcp.status).toBe(403);
  });

  it("with an approval token set, the full token is told to use it", async () => {
    const res = await post("/api/dream/reviews/no-such-review/accept", FULL, JSON.stringify({ sha: "abc" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ access: "full", approval: true });
  });

  it("a token that may not make the request is refused before its body is read", async () => {
    // Read-only and propose tokens cannot POST to /api at all: 403 on the method, whatever the body is.
    expect((await post("/api/chat", RO, MALFORMED)).status).toBe(403);
    expect((await post("/api/chat", PROPOSE, OVERSIZED)).status).toBe(403);
    expect(await headOnly("/api/chat", RO)).toBe(403);
  });

  it("/mcp: a body the parser did not read never reaches the transport, so the tool guard cannot be skipped", async () => {
    const forget = callTool("memory_forget", { path: "/svc/billing.md", dry_run: false });
    const auth = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: MCP_ACCEPT });
    // Content-Types the JSON parser skips but a looser check could take for JSON.
    const types = ["application/json\xa0", "\xa0application/json", "text/plain; a=application/json", "text/plain"];
    for (const type of types) {
      for (const token of [RO, PROPOSE, APPROVE, FULL]) {
        expect(await raw("POST", "/mcp", { ...auth(token), "Content-Type": type }, forget), `${JSON.stringify(type)} ${token}`).toBe(415);
      }
    }
    const res = await fetch(base + "/mcp", { method: "POST", headers: { ...auth(FULL), "Content-Type": "text/plain" }, body: forget });
    expect(res.status).toBe(415);
    expect((await res.json()).error.message).toMatch(/Content-Type: application\/json/);
    // The concept is still there, and a wrong token is still told 401 first.
    expect(await fs.readFile(path.join(root, "svc", "billing.md"), "utf-8")).toContain("Billing handles invoices.");
    expect(await raw("POST", "/mcp", { ...auth(BAD), "Content-Type": "text/plain" }, forget)).toBe(401);
    // JSON with a charset is still JSON.
    expect(await raw("POST", "/mcp", { ...auth(RO), "Content-Type": "application/json; charset=utf-8" }, rpc("tools/list"))).toBe(200);
  });

  it("the health check needs no token and reads no body", async () => {
    expect((await fetch(base + "/health")).status).toBe(200);
    // A body on a path that takes none is ignored, not parsed: no 400 for the junk,
    // and no waiting for a body that is announced and never sent.
    expect(await raw("GET", "/health", { "Content-Type": "application/json" }, MALFORMED)).toBe(200);
    expect(await headOnly("/health", undefined, 1500, "GET")).toBe(200);
  });

  it("a path outside /mcp, /api and /admin never parses a body", async () => {
    const res = await post("/nowhere", undefined, MALFORMED);
    expect(res.status).toBe(404);
  });

  it("CORS preflight is answered without a token", async () => {
    for (const route of ["/mcp", "/api/chat"]) {
      const res = await fetch(base + route, {
        method: "OPTIONS",
        headers: {
          Origin: "https://ui.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type",
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("https://ui.example");
      expect(res.headers.get("access-control-allow-headers")).toMatch(/Authorization/);
    }
  });
});

describe("an open server (no AUTH_TOKEN) still reads bodies", () => {
  it("lists tools and reports malformed JSON without any token", async () => {
    const kb = new KnowledgeBase(root);
    await listen(buildApp(singleMemoryHost(kb, undefined)));
    const list = await post("/mcp", undefined, rpc("tools/list"));
    expect(list.status).toBe(200);
    expect((await list.json()).result.tools.length).toBeGreaterThan(0);
    expect((await post("/mcp", undefined, MALFORMED)).status).toBe(400);
  });
});

describe("profiles: the key is checked before the body is read", () => {
  let key: string;
  let registry: ProfileRegistry;

  beforeEach(async () => {
    registry = new ProfileRegistry(root);
    key = (await registry.create("work")).key;
    await listen(buildApp(profileMemoryHost(registry), { admin: adminRouter(registry, ADMIN, async () => {}) }));
  });

  for (const route of ["/mcp", "/api/chat"]) {
    it(`${route}: a wrong key is refused 401 whatever the body, and without waiting for it`, async () => {
      for (const body of [MALFORMED, OVERSIZED]) {
        const res = await post(route, BAD, body);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized: set Authorization: Bearer <profile API key>", mode: "profiles" });
      }
      expect((await post(route, undefined, MALFORMED)).status).toBe(401);
      expect(await headOnly(route, BAD)).toBe(401);
    });
  }

  it("a profile key's body is parsed", async () => {
    const list = await post("/mcp", key, rpc("tools/list"));
    expect(list.status).toBe(200);
    expect((await list.json()).result.tools.length).toBeGreaterThan(0);
    expect((await post("/mcp", key, MALFORMED)).status).toBe(400);
    expect(await (await fetch(base + "/api/profile", { headers: { Authorization: `Bearer ${key}` } })).json()).toEqual({
      mode: "profiles",
      profile: "work",
    });
  });

  it("a profile key cannot reach /admin, and the admin token cannot reach a memory", async () => {
    expect((await post("/admin/profiles", key, JSON.stringify({ name: "other" }))).status).toBe(401);
    expect((await post("/mcp", ADMIN, rpc("tools/list"))).status).toBe(401);
  });

  it("/admin: a wrong token is refused 401 whatever the body, and without waiting for it", async () => {
    for (const body of [MALFORMED, OVERSIZED]) {
      const res = await post("/admin/profiles", BAD, body);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer realm="thelibrary-admin"');
      expect(await res.json()).toEqual({ error: "unauthorized: set Authorization: Bearer <ADMIN_TOKEN>" });
    }
    expect((await post("/admin/profiles", undefined, MALFORMED)).status).toBe(401);
    expect(await headOnly("/admin/profiles", BAD)).toBe(401);
    expect((await registry.list()).map((p) => p.name)).toEqual(["work"]);
  });

  it("/admin: the admin token's body is parsed, and a malformed one gets a clear 400", async () => {
    const created = await post("/admin/profiles", ADMIN, JSON.stringify({ name: "health" }));
    expect(created.status).toBe(201);
    expect((await created.json()).name).toBe("health");

    const bad = await post("/admin/profiles", ADMIN, MALFORMED);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/JSON/i);
    expect((await post("/admin/profiles", ADMIN, OVERSIZED)).status).toBe(413);
  });
});
