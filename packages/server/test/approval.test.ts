import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KnowledgeBase, runDream } from "@thelibrary/core";
import { buildApp } from "../src/app.js";
import { singleMemoryHost } from "../src/host.js";
import { accessFor, isApprovalRoute, resolveAuthConfig, type AuthConfig } from "../src/access.js";

/**
 * AUTH_TOKEN_APPROVE: a third token that is the only one allowed to accept or
 * reject reviews, so an agent holding the full token cannot approve its own
 * work. Without it, nothing changes for existing setups.
 */
const FULL = "full-token-123";
const RO = "readonly-token-456";
const APPROVE = "approve-token-789";

let server: Server;
let base: string;
let root: string;
let kb: KnowledgeBase;

const fm = (title: string) => ({ type: "note", title, description: `about ${title}` });

async function makeReview(): Promise<string> {
  const runner = async (wkb: KnowledgeBase) => {
    const scope = { commitPrefix: "dream:", touched: new Set<string>(), commits: [] as string[] };
    await wkb.withRunScope(scope, () => wkb.writeConcept("/hub.md", fm("Hub"), "# Hub\n\nSee [Stray](/stray.md).\n", "Dream added hub."));
    return { ok: true, result: { summary: "Added a hub.", filesChanged: ["/hub.md"], steps: 1, traceId: "t", commits: scope.commits } };
  };
  const report = await runDream(kb, { mode: "review" }, runner as never);
  return report.review!.branch.slice("dream/".length);
}

async function start(auth: AuthConfig): Promise<void> {
  const app = buildApp(singleMemoryHost(kb, auth));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

const post = (url: string, token: string) =>
  fetch(`${base}${url}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
/** POST a JSON body (Merge all takes {"ids": [...]}). */
const postJson = (url: string, token: string, body: unknown) =>
  fetch(`${base}${url}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const get = (url: string, token: string) => fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${token}` } });

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "thelibrary-approval-"));
  kb = new KnowledgeBase(root, { gitAutocommit: true });
  await kb.ensureGitReady();
  await kb.writeConcept("/stray.md", fm("Stray"), "# Stray\n", "Added stray.");
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("approval token settings", () => {
  it("is optional and read from AUTH_TOKEN_APPROVE", () => {
    expect(resolveAuthConfig({ AUTH_TOKEN: FULL }).approve).toBeUndefined();
    expect(resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_APPROVE: APPROVE }).approve).toBe(APPROVE);
    expect(resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_APPROVE: "  " }).approve).toBeUndefined();
  });

  it("refuses an approval token without a full token: the server would be open", () => {
    expect(() => resolveAuthConfig({ AUTH_TOKEN_APPROVE: APPROVE })).toThrow(/AUTH_TOKEN is not/);
  });

  it("refuses an approval token equal to another token", () => {
    expect(() => resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_APPROVE: FULL })).toThrow(/must differ/);
    expect(() => resolveAuthConfig({ AUTH_TOKEN: FULL, AUTH_TOKEN_READONLY: RO, AUTH_TOKEN_APPROVE: RO })).toThrow(/must differ/);
  });

  it("maps the approval token to approve access", () => {
    const config = { full: FULL, readOnly: RO, approve: APPROVE };
    expect(accessFor(APPROVE, config)).toBe("approve");
    expect(accessFor(FULL, config)).toBe("full");
    expect(accessFor(RO, config)).toBe("read");
    expect(accessFor("nope", config)).toBeNull();
  });

  it("knows which routes are approvals", () => {
    expect(isApprovalRoute("POST", "/dream/reviews/abc/accept")).toBe(true);
    expect(isApprovalRoute("POST", "/dream/reviews/abc/reject")).toBe(true);
    expect(isApprovalRoute("GET", "/dream/reviews/abc/diff")).toBe(false);
    expect(isApprovalRoute("POST", "/chat")).toBe(false);
    // Express ignores letter case in routes, so the check must too.
    expect(isApprovalRoute("POST", "/DREAM/Reviews/abc/ACCEPT")).toBe(true);
    expect(isApprovalRoute("POST", "/Dream/Undo/abc123")).toBe(true);
  });

  it("counts merge all and redo as approvals", () => {
    expect(isApprovalRoute("POST", "/dream/reviews/accept-all")).toBe(true);
    expect(isApprovalRoute("POST", "/dream/reviews/accept-all/")).toBe(true);
    expect(isApprovalRoute("POST", "/DREAM/REVIEWS/ACCEPT-ALL")).toBe(true);
    expect(isApprovalRoute("POST", "/dream/reviews/abc/redo")).toBe(true);
    expect(isApprovalRoute("POST", "/Dream/Reviews/abc/REDO/")).toBe(true);
    expect(isApprovalRoute("GET", "/dream/reviews/accept-all")).toBe(false);
  });
});

describe("with AUTH_TOKEN_APPROVE set", () => {
  beforeEach(() => start({ full: FULL, readOnly: RO, approve: APPROVE }));

  it("refuses accept with the full token, says why, and changes nothing", async () => {
    const id = await makeReview();
    const res = await post(`/api/dream/reviews/${id}/accept`, FULL);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ approval: true });
    expect(existsSync(path.join(root, "hub.md"))).toBe(false);
  }, 30_000);

  it("refuses accept with the full token when the URL is in another letter case", async () => {
    const id = await makeReview();
    const res = await post(`/api/DREAM/REVIEWS/${id}/ACCEPT`, FULL);
    expect(res.status).toBe(403);
    expect(existsSync(path.join(root, "hub.md"))).toBe(false);
  }, 30_000);

  it("refuses reject with the full token; the review stays", async () => {
    const id = await makeReview();
    expect((await post(`/api/dream/reviews/${id}/reject`, FULL)).status).toBe(403);
    expect((await get(`/api/dream/reviews/${id}`, FULL)).status).toBe(200);
  }, 30_000);

  it("refuses accept with the read-only token", async () => {
    const id = await makeReview();
    expect((await post(`/api/dream/reviews/${id}/accept`, RO)).status).toBe(403);
  }, 30_000);

  it("accepts with the approval token", async () => {
    const id = await makeReview();
    const res = await post(`/api/dream/reviews/${id}/accept`, APPROVE);
    expect(res.status).toBe(200);
    expect(existsSync(path.join(root, "hub.md"))).toBe(true);
  }, 30_000);

  it("refuses merge all with the full or read-only token and changes nothing", async () => {
    const id = await makeReview();
    const res = await postJson("/api/dream/reviews/accept-all", FULL, { ids: [id] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ approval: true });
    expect((await postJson("/api/DREAM/REVIEWS/ACCEPT-ALL", FULL, { ids: [id] })).status).toBe(403);
    expect((await postJson("/api/dream/reviews/accept-all", RO, { ids: [id] })).status).toBe(403);
    expect(existsSync(path.join(root, "hub.md"))).toBe(false);
    expect((await get(`/api/dream/reviews/${id}`, FULL)).status).toBe(200);
  }, 30_000);

  it("merges all with the approval token", async () => {
    const id = await makeReview();
    const res = await postJson("/api/dream/reviews/accept-all", APPROVE, { ids: [id] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, accepted: 1, results: [{ id, status: "accepted" }] });
    expect(existsSync(path.join(root, "hub.md"))).toBe(true);
  }, 30_000);

  it("refuses redo with the full or read-only token; the review stays", async () => {
    const id = await makeReview();
    const res = await post(`/api/dream/reviews/${id}/redo`, FULL);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ approval: true });
    expect((await post(`/api/dream/reviews/${id}/redo`, RO)).status).toBe(403);
    expect((await get(`/api/dream/reviews/${id}`, FULL)).status).toBe(200);
  }, 30_000);

  it("lets the approval token reach redo (a dream is refused with a reason)", async () => {
    const id = await makeReview();
    const res = await post(`/api/dream/reviews/${id}/redo`, APPROVE);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, reason: "not_a_proposal" });
  }, 30_000);

  it("lists archived originals for any token that can read (approval and read-only included)", async () => {
    for (const token of [FULL, RO, APPROVE]) {
      const res = await get("/api/dream/replaced", token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    }
  });

  it("lets the approval token read, but not write through other routes", async () => {
    expect((await get("/api/tree", APPROVE)).status).toBe(200);
    const chat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${APPROVE}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(chat.status).toBe(403);
  });

  it("gives the approval token only the read tools over MCP", async () => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${APPROVE}` } },
      })
    );
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).not.toContain("memory_add");
    expect(names).not.toContain("memory_forget");
    expect(names).toContain("memory_status");
    await c.close();
  }, 30_000);
});

describe("without AUTH_TOKEN_APPROVE", () => {
  beforeEach(() => start({ full: FULL }));

  it("keeps today's behaviour: the full token accepts", async () => {
    const id = await makeReview();
    expect((await post(`/api/dream/reviews/${id}/accept`, FULL)).status).toBe(200);
    expect(existsSync(path.join(root, "hub.md"))).toBe(true);
  }, 30_000);
  it("keeps today's behaviour for merge all: the full token merges", async () => {
    const id = await makeReview();
    expect((await postJson("/api/dream/reviews/accept-all", FULL, { ids: [id] })).status).toBe(200);
    expect(existsSync(path.join(root, "hub.md"))).toBe(true);
  }, 30_000);
});
