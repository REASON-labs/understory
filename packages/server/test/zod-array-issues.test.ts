import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { KnowledgeBase } from "@thelibrary/core";
import { buildApp } from "../src/app.js";
import { singleMemoryHost } from "../src/host.js";

/**
 * The server validates MCP tool arguments with zod 4 (4.6.6 or later). zod 3,
 * and zod 4 before that, reported one issue for every bad element of an array
 * with no cap (GHSA-mrhx-c7xc-m3w5), so a large array of bad values made the
 * server build, and send back, a reply many times the size of the request.
 */

let root: string;
let server: Server;
let base: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "tl-zod-"));
  const app = buildApp(singleMemoryHost(new KnowledgeBase(root), "full-token-123"));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("an oversized array of bad values in tool arguments", () => {
  it("memory_search with 200,000 non-string tags gets a short error, not one issue per element", async () => {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer full-token-123" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "x", tags: new Array(200_000).fill(0) } },
      }),
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toMatch(/error/i);
    // With zod 3 this reply is about 9.9 MB.
    expect(text.length).toBeLessThan(200_000);
  });
});
