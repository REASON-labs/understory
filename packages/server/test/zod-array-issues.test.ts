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
 * A large array of bad values in tool arguments must be refused at once.
 * zod reports one issue for every bad element of an array, with no cap
 * (GHSA-mrhx-c7xc-m3w5): 100,000 zeros in `tags`, a request of about 200 KB,
 * came back as a 6 MB error. zod 4.6.6 and later stop at the length check
 * when the array has a limit, so the fix is the two together: zod 4 in the
 * server and a limit on the array (MAX_TAGS in mcp/server.ts). With zod 3 the
 * limit alone does not help; with zod 4 and no limit neither does.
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

async function call(name: string, args: Record<string, unknown>): Promise<{ status: number; text: string }> {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer full-token-123" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return { status: res.status, text: await res.text() };
}

describe("an oversized array of bad values in tool arguments", () => {
  // Several sizes: below, at and above the point where an uncapped zod overflowed its stack.
  for (const size of [1_000, 100_000, 300_000]) {
    for (const [tool, args] of [
      ["memory_search", { query: "x" }],
      ["memory_query", { question: "x" }],
    ] as const) {
      it(`${tool} with ${size.toLocaleString("en-US")} non-string tags is refused by the length limit, in one short error`, async () => {
        const { status, text } = await call(tool, { ...args, tags: new Array(size).fill(0) });
        expect(status).toBe(200);
        const reply = JSON.parse(text) as { result?: { isError?: boolean; content?: { text: string }[] }; error?: { message: string } };
        const message = reply.error?.message ?? reply.result?.content?.[0]?.text ?? "";
        expect(reply.error !== undefined || reply.result?.isError === true).toBe(true);
        // The validation error for the length, not a crash that happens to be short.
        expect(message).toMatch(/tags/);
        expect(message).toMatch(/too big|at most|<=\s*50|50/i);
        expect(message).not.toMatch(/call stack/i);
        expect(text.length).toBeLessThan(2_000);
      });
    }
  }

  it("up to 50 tags are accepted", async () => {
    const { text } = await call("memory_search", { query: "x", tags: Array.from({ length: 50 }, (_, i) => `t${i}`) });
    expect(JSON.parse(text).result.isError ?? false).toBe(false);
  });
});
