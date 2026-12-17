import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Proposals: a write made with a propose-only token runs in a worktree and
 * waits as a review (kind "proposal") instead of changing the live memory.
 * Real git; the agent run is a stub that writes through the KB it is handed.
 */
const { KnowledgeBase } = await import("../src/okf/index.js");
const { runDream } = await import("../src/agent/dream.js");
const { DreamReviews } = await import("../src/agent/dream-review.js");
const { proposeMutation } = await import("../src/agent/propose.js");

type KB = InstanceType<typeof KnowledgeBase>;

let root: string;
let kb: KB;

const fm = (title: string) => ({ type: "note", title, description: `about ${title}` });
const exists = (rel: string) =>
  fs
    .access(path.join(root, rel))
    .then(() => true)
    .catch(() => false);
const branches = () =>
  execFileSync("git", ["-C", root, "branch", "--list", "dream/*"], { encoding: "utf8" })
    .split("\n")
    .map((s) => s.replace("*", "").trim())
    .filter(Boolean);

/** A stub agent run that writes `file` through whichever KB it is handed. */
function writes(file: string, summary = `Added ${file}.`) {
  return (async (k: KB) => {
    const scope = { commitPrefix: undefined, touched: new Set<string>(), commits: [] as string[] };
    await k.withRunScope(scope, () => k.writeConcept(file, fm(path.basename(file, ".md")), `# ${file}\n`, summary));
    return { ok: true, result: { summary, filesChanged: [file], steps: 1, traceId: "t", commits: scope.commits } };
  }) as never;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-propose-"));
  kb = new KnowledgeBase(root, { gitAutocommit: true });
  expect((await kb.ensureGitReady()).ok).toBe(true);
  await kb.writeConcept("/stray.md", fm("Stray"), "# Stray\n", "Added stray.");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("proposeMutation", () => {
  it("leaves the live memory unchanged and waits as a proposal review", async () => {
    const { outcome, review } = await proposeMutation(kb, "add billing", {}, writes("/billing.md"));
    expect(outcome.ok).toBe(true);
    expect(review).not.toBeNull();
    expect(await exists("billing.md")).toBe(false);

    const [listed] = await new DreamReviews(kb).list();
    expect(listed.id).toBe(review!.id);
    expect(listed.kind).toBe("proposal");
    expect(listed.title).toMatch(/^dream: proposal: 1 concept\(s\): Added \/billing\.md\./);
    expect(listed.summary).toContain("Instruction:\nadd billing");
    expect(listed.filesChanged).toEqual(["/billing.md"]);
  });

  it("lands only when accepted", async () => {
    const { review } = await proposeMutation(kb, "add billing", {}, writes("/billing.md"));
    const result = await new DreamReviews(kb).accept(review!.id);
    expect(result.ok).toBe(true);
    expect(await exists("billing.md")).toBe(true);
    expect(branches()).toEqual([]);
  });

  it("keeps nothing when the run fails, even after writing", async () => {
    const failing = (async (k: KB) => {
      await k.writeConcept("/half.md", fm("Half"), "# Half\n", "Half written.");
      return { ok: false, status: "partial", filesChanged: ["/half.md"], error: "boom", traceId: "t" };
    }) as never;
    const { outcome, review } = await proposeMutation(kb, "do it", {}, failing);
    expect(outcome.ok).toBe(false);
    expect(review).toBeNull();
    expect(branches()).toEqual([]);
    expect(await exists("half.md")).toBe(false);
  });

  it("keeps nothing when the run changed nothing", async () => {
    const idle = (async () => ({
      ok: true,
      result: { summary: "Already recorded.", filesChanged: [], steps: 1, traceId: "t", commits: [] },
    })) as never;
    const { outcome, review } = await proposeMutation(kb, "add stray again", {}, idle);
    expect(outcome.ok).toBe(true);
    expect(review).toBeNull();
    expect(branches()).toEqual([]);
  });

  it("gives proposals made in the same second their own branches", async () => {
    const a = await proposeMutation(kb, "a", {}, writes("/a.md"));
    const b = await proposeMutation(kb, "b", {}, writes("/b.md"));
    expect(a.review!.branch).not.toBe(b.review!.branch);
    expect((await new DreamReviews(kb).list()).map((r) => r.kind)).toEqual(["proposal", "proposal"]);
  });

  it("refuses without git, since a proposal is a branch", async () => {
    const plain = new KnowledgeBase(root, { gitAutocommit: false });
    await expect(proposeMutation(plain, "x", {}, writes("/x.md"))).rejects.toThrow(/GIT_AUTOCOMMIT=true/);
  });
});

describe("proposals and dreams", () => {
  const dreamWrites = writes("/hub.md", "Wired the stray in.");

  it("a pending proposal does not hold back a review dream", async () => {
    await proposeMutation(kb, "add billing", {}, writes("/billing.md"));
    const report = await runDream(kb, { mode: "review" }, dreamWrites);
    expect(report.ran).toBe(true);
    expect(report.review).toBeDefined();
    const kinds = (await new DreamReviews(kb).list()).map((r) => r.kind).sort();
    expect(kinds).toEqual(["dream", "proposal"]);
  });

  it("a pending dream review still holds back the next dream", async () => {
    await runDream(kb, { mode: "review" }, dreamWrites);
    const second = await runDream(kb, { mode: "review" }, dreamWrites);
    expect(second.ran).toBe(false);
    expect(second.reason).toMatch(/review pending/);
  });
});
