import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KnowledgeBase } from "@understory/core";
import { buildApp } from "../src/app.js";
import { singleMemoryHost } from "../src/host.js";

/**
 * memory_search, memory_read and memory_list answer without the model. The
 * model is never configured here, so any call that reached it would fail.
 */
const FULL = "full-token-123";
const RO = "readonly-token-456";

let root: string;
let kb: KnowledgeBase;
let server: Server;
let c: Client;

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-reads-"));
  kb = new KnowledgeBase(root);
  await kb.writeConcept("/svc/billing.md", { type: "Service", title: "Billing", tags: ["money"] }, "Billing handles invoices.\n", "Added billing.");
  await kb.writeConcept("/people/dana.md", { type: "Person", title: "Dana" }, "Dana runs support.\n", "Added Dana.");
  await fs.writeFile(path.join(root, ".forgotten.json"), "[]");
  const app = buildApp(singleMemoryHost(kb, { full: FULL, readOnly: RO }));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  c = new Client({ name: "test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${RO}` } },
    })
  );
});

afterEach(async () => {
  await c?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("model-free read tools", () => {
  it("memory_search finds by keyword and honours filters", async () => {
    const hits = JSON.parse(text(await c.callTool({ name: "memory_search", arguments: { query: "invoices" } })));
    expect(hits[0].path).toBe("/svc/billing.md");
    const none = text(await c.callTool({ name: "memory_search", arguments: { query: "invoices", type: "Person" } }));
    expect(none).toMatch(/No keyword matches/);
    const tagged = JSON.parse(text(await c.callTool({ name: "memory_search", arguments: { query: "", tags: ["money"] } })));
    expect(tagged.map((h: { path: string }) => h.path)).toEqual(["/svc/billing.md"]);
  });

  it("memory_read returns the concept exactly as stored", async () => {
    const concept = JSON.parse(text(await c.callTool({ name: "memory_read", arguments: { path: "/people/dana.md" } })));
    expect(concept.frontmatter.title).toBe("Dana");
    expect(concept.body).toContain("Dana runs support.");
  });

  it("memory_read refuses anything that is not a concept, and paths outside the bundle", async () => {
    for (const p of ["/.forgotten.json", "/.git/config", "/../etc/passwd.md", "/.traces/x.md"]) {
      const r = await c.callTool({ name: "memory_read", arguments: { path: p } });
      expect(r.isError, p).toBe(true);
    }
    const missing = await c.callTool({ name: "memory_read", arguments: { path: "/nope.md" } });
    expect(missing.isError).toBe(true);
  });

  it("memory_list shows the layout, whole or one directory", async () => {
    const all = text(await c.callTool({ name: "memory_list", arguments: {} }));
    expect(all).toContain("billing.md");
    expect(all).toContain("dana.md");
    const svc = text(await c.callTool({ name: "memory_list", arguments: { directory: "/svc" } }));
    expect(svc).toContain("billing.md");
    expect(svc).not.toContain("dana.md");
  });

  it("search and list refuse dot-folders, which hold internal state", async () => {
    for (const directory of ["/.git", "/.traces", "/svc/../.git"]) {
      const listed = await c.callTool({ name: "memory_list", arguments: { directory } });
      expect(listed.isError, directory).toBe(true);
      const searched = await c.callTool({ name: "memory_search", arguments: { query: "x", directory } });
      expect(searched.isError, directory).toBe(true);
    }
  });
});
