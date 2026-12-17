import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DreamReviews, KnowledgeBase, runDream } from "@thelibrary/core";
import { buildApp } from "../src/app.js";
import { singleMemoryHost } from "../src/host.js";
import type { AuthConfig } from "../src/access.js";
import { getDreamStatus, resetDreamState } from "../src/dreamer.js";

/**
 * POST /api/dream/undo/:commit (an approval route) and POST /api/dream/run
 * ("Dream now"). Real git; the accepted dream is a stub run, so no model.
 */
const FULL = "full-token-123";
const RO = "readonly-token-456";
const APPROVE = "approve-token-789";

let server: Server;
let base: string;
let root: string;
let kb: KnowledgeBase;

const fm = (title: string) => ({ type: "note", title, description: `about ${title}` });

/** Accept a stub review dream that adds /hub.md; returns the accept commit. */
async function acceptedDream(): Promise<string> {
  const runner = async (wkb: KnowledgeBase) => {
    const scope = { commitPrefix: "dream:", touched: new Set<string>(), commits: [] as string[] };
    await wkb.withRunScope(scope, () => wkb.writeConcept("/hub.md", fm("Hub"), "# Hub\n\nSee [Stray](/stray.md).\n", "Dream added hub."));
    return { ok: true, result: { summary: "Added a hub.", filesChanged: ["/hub.md"], steps: 1, traceId: "t", commits: scope.commits } };
  };
  const report = await runDream(kb, { mode: "review" }, runner as never);
  const result = await new DreamReviews(kb).accept(report.review!.branch.slice("dream/".length));
  if (!result.ok) throw new Error("accept failed");
  return result.commit;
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

beforeEach(async () => {
  resetDreamState();
  root = mkdtempSync(path.join(tmpdir(), "thelibrary-undo-api-"));
  kb = new KnowledgeBase(root, { gitAutocommit: true });
  await kb.ensureGitReady();
  await kb.writeConcept("/stray.md", fm("Stray"), "# Stray\n", "Added stray.");
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  // Let a background "Dream now" finish before its bundle is removed.
  for (let i = 0; i < 100 && getDreamStatus().running; i++) await new Promise((r) => setTimeout(r, 50));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("undo route", () => {
  it("undoes an accepted dream with the full token when no approval token is set", async () => {
    await start({ full: FULL, readOnly: RO });
    const commit = await acceptedDream();
    expect((await post(`/api/dream/undo/${commit}`, RO)).status).toBe(403);
    const res = await post(`/api/dream/undo/${commit}`, FULL);
    expect(res.status).toBe(200);
    expect((await res.json()).filesChanged).toEqual(["/hub.md"]);
    expect(existsSync(path.join(root, "hub.md"))).toBe(false);
    // Already undone: 409, and an unknown commit: 404.
    expect((await post(`/api/dream/undo/${commit}`, FULL)).status).toBe(409);
    expect((await post(`/api/dream/undo/deadbeef`, FULL)).status).toBe(404);
  }, 30_000);

  it("needs the approval token once one is set", async () => {
    await start({ full: FULL, approve: APPROVE });
    const commit = await acceptedDream();
    const denied = await post(`/api/dream/undo/${commit}`, FULL);
    expect(denied.status).toBe(403);
    expect((await denied.json()).approval).toBe(true);
    expect(existsSync(path.join(root, "hub.md"))).toBe(true);
    expect((await post(`/api/dream/undo/${commit}`, APPROVE)).status).toBe(200);
    expect(existsSync(path.join(root, "hub.md"))).toBe(false);
  }, 30_000);

  it("lists the undo itself among the dream commits", async () => {
    await start({ full: FULL });
    const commit = await acceptedDream();
    await post(`/api/dream/undo/${commit}`, FULL);
    const status = await (await fetch(`${base}/api/dream/status`, { headers: { Authorization: `Bearer ${FULL}` } })).json();
    expect(status.commits[0].message).toMatch(new RegExp(`^dream: undo ${commit}`));
  }, 30_000);
});

describe("dream now", () => {
  it("starts a dream in the background for the full token only", async () => {
    await start({ full: FULL, readOnly: RO, approve: APPROVE });
    expect((await post("/api/dream/run", RO)).status).toBe(403);
    expect((await post("/api/dream/run", APPROVE)).status).toBe(403);
    const res = await post("/api/dream/run", FULL);
    expect(res.status).toBe(202);
    // No model is configured here, so the run ends quickly; it still lands in the history.
    for (let i = 0; i < 100 && getDreamStatus(kb.bundle.root).history.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(getDreamStatus(kb.bundle.root).history.length).toBe(1);
  }, 30_000);
});
