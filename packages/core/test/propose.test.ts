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
const { DreamReviews, PROPOSAL_TITLE_PREFIX, runInDreamWorktree, storedInstruction, proposalBody, INSTRUCTION_CAP } =
  await import("../src/agent/dream-review.js");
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

describe("stored instruction", () => {
  it("keeps the whole instruction, up to a 20000-char cap with a marker when cut", () => {
    const long = "x".repeat(5000);
    expect(storedInstruction(proposalBody("Did it.", long))).toEqual({ ok: true, instruction: long });
    const huge = "y".repeat(INSTRUCTION_CAP + 5);
    const body = proposalBody("Did it.", huge);
    expect(body).toContain(`Instruction-End: cut, kept ${INSTRUCTION_CAP} of ${INSTRUCTION_CAP + 5} chars`);
    expect(storedInstruction(body)).toEqual({ ok: false, reason: "truncated" });
  });

  it("reads bodies written before redo, treating one at the old 2000-char cap as possibly cut", () => {
    expect(storedInstruction("Did it.\n\nInstruction:\nadd billing")).toEqual({ ok: true, instruction: "add billing" });
    expect(storedInstruction(`Did it.\n\nInstruction:\n${"z".repeat(2000)}`)).toEqual({ ok: false, reason: "truncated" });
    expect(storedInstruction("Did it.")).toEqual({ ok: false, reason: "missing" });
    // An empty summary: git drops the leading blank lines.
    expect(storedInstruction("Instruction:\nadd billing")).toEqual({ ok: true, instruction: "add billing" });
  });
});

describe("redo a proposal on current notes", () => {
  /** A proposer bound to this memory: proposeMutation with a stub run, recording what it was asked. */
  function proposer(runner: never) {
    const asked: string[] = [];
    /** The review branches that existed when the re-run started. */
    const before: string[][] = [];
    const fn = async (instruction: string) => {
      asked.push(instruction);
      before.push(branches());
      return proposeMutation(kb, instruction, {}, runner);
    };
    return { asked, before, fn };
  }

  it("runs the stored instruction as a new proposal, then rejects the old one", async () => {
    const long = `add billing ${"detail ".repeat(600)}`.trim(); // past the old 2000-char cap
    const old = (await proposeMutation(kb, long, {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing.md", "Added billing again."));

    const result = await new DreamReviews(kb).redo(old, p.fn);

    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(p.asked).toEqual([long]);
    expect(p.before).toEqual([[`dream/${old}`]]); // the old review still existed while the new one was made
    expect(result.replaced).toBe(old);
    expect(result.id).not.toBe(old);
    const listed = await new DreamReviews(kb).list();
    expect(listed.map((r) => r.id)).toEqual([result.id]);
    expect(listed[0].kind).toBe("proposal");
    // Nothing applied: the new review waits for a human like any proposal.
    expect(await exists("billing.md")).toBe(false);
  });

  it("reads a markdown instruction back through git with its # lines intact", async () => {
    const md = "# Billing\n\nRuns on the 1st.  \n\n\n\n## Notes\n#hashtag line\n- item";
    const old = (await proposeMutation(kb, md, {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing.md"));

    const result = await new DreamReviews(kb).redo(old, p.fn);

    expect(result.ok).toBe(true);
    // git trims trailing spaces and runs of blank lines in commit messages; the words and # lines survive.
    expect(p.asked[0]).toContain("# Billing");
    expect(p.asked[0]).toContain("## Notes\n#hashtag line\n- item");
    expect(p.asked[0].replace(/\s+/g, " ")).toBe(md.replace(/\s+/g, " "));
  });

  it("keeps the old review when the re-run fails or changes nothing", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const failing = (async () => ({ ok: false, status: "failed", error: "model died" })) as never;
    const idle = (async () => ({
      ok: true,
      result: { summary: "Already there.", filesChanged: [], steps: 1, traceId: "t", commits: [] },
    })) as never;

    expect(await new DreamReviews(kb).redo(old, proposer(failing).fn)).toMatchObject({ ok: false, reason: "failed" });
    expect(await new DreamReviews(kb).redo(old, proposer(idle).fn)).toMatchObject({ ok: false, reason: "nothing_to_change" });
    expect(branches()).toEqual([`dream/${old}`]);
  });

  it("refuses a dream, without running anything", async () => {
    const report = await runDream(kb, { mode: "review" }, writes("/hub.md", "Wired the stray in."));
    const id = report.review!.branch.slice("dream/".length);
    const p = proposer(writes("/x.md"));

    const result = await new DreamReviews(kb).redo(id, p.fn);

    expect(result).toMatchObject({ ok: false, reason: "not_a_proposal" });
    expect((result as { message: string }).message).toMatch(/next dream runs against your current notes/);
    expect(p.asked).toEqual([]);
    expect(branches()).toEqual([`dream/${id}`]);
  });

  it("refuses a proposal whose stored instruction may be cut, or is missing", async () => {
    const keep = (body: string) =>
      runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/legacy.md", fm("Legacy"), "# Legacy\n", "Added legacy.");
        return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): legacy`, body };
      });
    const cut = (await keep(`Added legacy.\n\nInstruction:\n${"q".repeat(2000)}`)).branch!.slice("dream/".length);
    const none = (await keep("Added legacy.")).branch!.slice("dream/".length);
    const tooLong = (await proposeMutation(kb, "w".repeat(INSTRUCTION_CAP + 1), {}, writes("/w.md"))).review!.id;
    const p = proposer(writes("/x.md"));
    const reviews = new DreamReviews(kb);

    expect(await reviews.redo(cut, p.fn)).toMatchObject({ ok: false, reason: "truncated" });
    expect(await reviews.redo(tooLong, p.fn)).toMatchObject({ ok: false, reason: "truncated" });
    expect(await reviews.redo(none, p.fn)).toMatchObject({ ok: false, reason: "no_instruction" });
    expect(await reviews.redo("20990101-000000", p.fn)).toEqual({ ok: false, reason: "not_found" });
    expect(p.asked).toEqual([]);
    expect(branches()).toHaveLength(3);
  });
});
