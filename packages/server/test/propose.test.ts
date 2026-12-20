import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/**
 * AUTH_TOKEN_PROPOSE: a token whose writes wait as a review instead of
 * landing. The agent run inside the proposal is a stub that writes one
 * concept, so no model is involved; core's propose tests cover the run.
 */
vi.mock("@thelibrary/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@thelibrary/core")>();
  const stub = (async (k: InstanceType<typeof core.KnowledgeBase>) => {
    const scope = { commitPrefix: undefined, touched: new Set<string>(), commits: [] as string[] };
    await k.withRunScope(scope, () =>
      k.writeConcept("/billing.md", { type: "note", title: "Billing", description: "about billing" }, "# Billing\n", "Added billing.")
    );
    return { ok: true, result: { summary: "Added billing.", filesChanged: ["/billing.md"], steps: 1, traceId: "t", commits: scope.commits } };
  }) as never;
  return {
    ...core,
    proposeMutation: (kb: never, instruction: string, options: never) => core.proposeMutation(kb, instruction, options, stub),
  };
});

const { KnowledgeBase, DreamReviews, PROPOSAL_TITLE_PREFIX } = await import("@thelibrary/core");
const { buildApp } = await import("../src/app.js");
const { singleMemoryHost } = await import("../src/host.js");
const { accessFor, mayCallTool, resolveAuthConfig } = await import("../src/access.js");
type AuthConfig = import("../src/access.js").AuthConfig;

const FULL = "full-token-123";
const RO = "readonly-token-456";
const APPROVE = "approve-token-789";
const PROPOSE = "propose-token-012";

let server: Server;
let base: string;
let root: string;
let kb: InstanceType<typeof KnowledgeBase>;

const fm = (title: string) => ({ type: "note", title, description: `about ${title}` });

async function start(auth: AuthConfig, memory = kb): Promise<void> {
  const app = buildApp(singleMemoryHost(memory, auth));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

async function client(token: string): Promise<Client> {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
  );
  return c;
}

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "thelibrary-propose-"));
  kb = new KnowledgeBase(root, { gitAutocommit: true });
  await kb.ensureGitReady();
  await kb.writeConcept("/stray.md", fm("Stray"), "# Stray\n", "Added stray.");
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("propose token settings", () => {
  it("is optional and read from AUTH_TOKEN_PROPOSE", () => {
    expect(resolveAuthConfig({ AUTH_TOKEN: FULL }).propose).toBeUndefined();
    expect(resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_PROPOSE: PROPOSE }).propose).toBe(PROPOSE);
  });

  it("refuses a propose token without a full token, or equal to another token", () => {
    expect(() => resolveAuthConfig({ AUTH_TOKEN_PROPOSE: PROPOSE })).toThrow(/AUTH_TOKEN is not/);
    expect(() => resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_PROPOSE: FULL })).toThrow(/must differ/);
    expect(() => resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_READONLY: RO, AUTH_TOKEN_PROPOSE: RO })).toThrow(/must differ/);
    expect(() => resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_APPROVE: APPROVE, AUTH_TOKEN_PROPOSE: APPROVE })).toThrow(
      /must differ/
    );
  });

  it("maps the token to propose access, which may add and update but not forget", () => {
    const config = { full: FULL, propose: PROPOSE };
    expect(accessFor(PROPOSE, config)).toBe("propose");
    for (const name of ["memory_add", "memory_update", "memory_maintain", "memory_query", "memory_read"]) {
      expect(mayCallTool("propose", name)).toBe(true);
    }
    expect(mayCallTool("propose", "memory_forget")).toBe(false);
    expect(mayCallTool("read", "memory_add")).toBe(false);
  });
});

describe("with AUTH_TOKEN_PROPOSE", () => {
  beforeEach(() => start({ full: FULL, propose: PROPOSE }));

  it("lists the read tools and the proposable writes, marked as proposals", async () => {
    const c = await client(PROPOSE);
    const tools = (await c.listTools()).tools;
    const names = tools.map((t) => t.name);
    expect(names).toContain("memory_add");
    expect(names).toContain("memory_update");
    expect(names).toContain("memory_maintain");
    expect(names).toContain("memory_search");
    expect(names).not.toContain("memory_forget");
    expect(tools.find((t) => t.name === "memory_add")!.description).toContain("PROPOSE-ONLY ACCESS");
    await c.close();
  }, 30_000);

  it("turns memory_add into a review and leaves the live memory as it was", async () => {
    const c = await client(PROPOSE);
    const result = await c.callTool({ name: "memory_add", arguments: { content: "Billing runs on the 1st." } });
    expect(text(result)).toMatch(/^PROPOSED, NOT APPLIED\. Review \d{8}-\d{6}/);
    expect(existsSync(path.join(root, "billing.md"))).toBe(false);
    const [review] = await new DreamReviews(kb).list();
    expect(review.kind).toBe("proposal");
    expect(review.filesChanged).toEqual(["/billing.md"]);
    await c.close();
  }, 30_000);

  it("refuses memory_forget with 403", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PROPOSE}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_forget", arguments: { path: "/stray.md" } } }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toMatch(/propose-only and cannot call memory_forget/);
  });

  it("only reads over /api: no writes and no approving its own proposal", async () => {
    const auth = { Authorization: `Bearer ${PROPOSE}` };
    expect((await fetch(`${base}/api/tree`, { headers: auth })).status).toBe(200);
    const c = await client(PROPOSE);
    await c.callTool({ name: "memory_add", arguments: { content: "Billing runs on the 1st." } });
    await c.close();
    const [review] = await new DreamReviews(kb).list();
    const accept = await fetch(`${base}/api/dream/reviews/${review.id}/accept`, { method: "POST", headers: auth });
    expect(accept.status).toBe(403);
    expect(existsSync(path.join(root, "billing.md"))).toBe(false);
    // The full token still writes for real.
    const full = await client(FULL);
    expect((await full.listTools()).tools.find((t) => t.name === "memory_add")!.description).not.toContain("PROPOSE-ONLY");
    await full.close();
  }, 30_000);
});

describe("redo a proposal over /api", () => {
  beforeEach(() => start({ full: FULL, approve: APPROVE, propose: PROPOSE }));

  it("needs the approval token, and replaces the proposal with one run on current notes, archiving the original", async () => {
    const c = await client(PROPOSE);
    await c.callTool({ name: "memory_add", arguments: { content: "Billing runs on the 1st." } });
    await c.close();
    const [old] = await new DreamReviews(kb).list();
    const redo = (token: string) =>
      fetch(`${base}/api/dream/reviews/${old.id}/redo`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });

    expect((await redo(PROPOSE)).status).toBe(403);
    expect((await redo(FULL)).status).toBe(403);
    expect((await new DreamReviews(kb).list()).map((r) => r.id)).toEqual([old.id]);

    const res = await redo(APPROVE);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, redoOf: old.id, archived: `refs/thelibrary/replaced/${old.id}` });
    // Only the redo waits; the original is archived and listed read-only.
    const now = await new DreamReviews(kb).list();
    expect(now.map((r) => r.id)).toEqual([body.id]);
    expect(now[0]).toMatchObject({ kind: "proposal", redoOf: old.id });
    const replaced = await fetch(`${base}/api/dream/replaced`, { headers: { Authorization: `Bearer ${PROPOSE}` } });
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toMatchObject([{ id: old.id, ref: `refs/thelibrary/replaced/${old.id}` }]);
    expect(existsSync(path.join(root, "billing.md"))).toBe(false); // still only proposed
  }, 30_000);
});

describe("Edit and redo over /api", () => {
  beforeEach(() => start({ full: FULL, approve: APPROVE, propose: PROPOSE }));

  it("takes an edited instruction for a possibly cut proposal, from the approval token only", async () => {
    // A proposal from before the tail format, cut at 2000 characters.
    const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
    const commit = git(
      "commit-tree", "HEAD^{tree}", "-p", "HEAD",
      "-m", `${PROPOSAL_TITLE_PREFIX} 1 concept(s): legacy`,
      "-m", `Added legacy.\n\nInstruction:\n${"q".repeat(2000)}`
    );
    const id = "20200101-000000";
    git("branch", `dream/${id}`, commit);
    const redo = (token: string, body: unknown) =>
      fetch(`${base}/api/dream/reviews/${id}/redo`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await redo(PROPOSE, { instruction: "add billing" })).status).toBe(403);
    expect((await redo(FULL, { instruction: "add billing" })).status).toBe(403);
    expect((await redo(APPROVE, { instruction: 42 })).status).toBe(400);
    const empty = await redo(APPROVE, { instruction: "   " });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toMatchObject({ reason: "no_instruction" });
    const long = await redo(APPROVE, { instruction: "w".repeat(20_001) });
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({ reason: "too_long", message: expect.stringContaining("20000") });
    expect((await new DreamReviews(kb).list()).map((r) => r.id)).toEqual([id]);

    const res = await redo(APPROVE, { instruction: "add billing, all of it" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, redoOf: id });
    const [now] = await new DreamReviews(kb).list();
    expect(now).toMatchObject({ id: body.id, redoOf: id });
    expect(now.summary).toContain("add billing, all of it");
    expect(existsSync(path.join(root, "billing.md"))).toBe(false); // still only proposed
  }, 30_000);
});

describe("without git", () => {
  it("refuses a proposal instead of writing for real", async () => {
    await start({ full: FULL, propose: PROPOSE }, new KnowledgeBase(root, { gitAutocommit: false }));
    const c = await client(PROPOSE);
    const result = await c.callTool({ name: "memory_update", arguments: { instruction: "Rename stray." } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Cannot propose: .*GIT_AUTOCOMMIT=true/);
    await c.close();
  }, 30_000);
});
