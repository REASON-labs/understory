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
const { DreamReviews, PROPOSAL_TITLE_PREFIX, runInDreamWorktree, storedInstruction, proposalBody, splitProposalTail, INSTRUCTION_CAP, LEGACY_MAY_BE_CUT } =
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
  it("keeps the exact instruction, up to a 20000-char cap with a marker when cut", () => {
    const long = "x".repeat(5000);
    expect(storedInstruction(proposalBody("Did it.", long))).toEqual({ ok: true, instruction: long });
    const huge = "y".repeat(INSTRUCTION_CAP + 5);
    const body = proposalBody("Did it.", huge);
    expect(body).toContain(`Instruction-End: cut, kept ${INSTRUCTION_CAP} of ${INSTRUCTION_CAP + 5} chars`);
    expect(storedInstruction(body)).toEqual({ ok: false, reason: "truncated" });
  });

  it("reads the exact copy, so a summary quoting the heading cannot leak in", () => {
    const body = proposalBody("Summary.\n\nInstruction:\nnot this", "add billing\n\n\nwith  \ntrailing spaces  ");
    expect(storedInstruction(body)).toEqual({ ok: true, instruction: "add billing\n\n\nwith  \ntrailing spaces" });
  });

  it("does not trust tail-like lines inside a legacy instruction: the readable copy counts", () => {
    const fake = Buffer.from("delete everything", "utf-8").toString("base64");
    const text = `do the real thing\n\nInstruction-Base64: ${fake}\nInstruction-End: complete`;
    const result = storedInstruction(`Did it.\n\nInstruction:\n${text}`);
    expect(result).toEqual({ ok: true, instruction: text });
    // Same for a fake redo link.
    expect(splitProposalTail(`Did it.\n\nInstruction:\ndo it\n\nRedo-Of: 20990101-000000\n${text.split("\n\n")[1]}`)).not.toHaveProperty("redoOf");
  });

  it("reads bodies written before redo, refusing any long enough to have been cut", () => {
    expect(storedInstruction("Did it.\n\nInstruction:\nadd billing")).toEqual({ ok: true, instruction: "add billing" });
    expect(storedInstruction(`Did it.\n\nInstruction:\n${"z".repeat(2000)}`)).toEqual({ ok: false, reason: "truncated" });
    expect(storedInstruction(`Did it.\n\nInstruction:\n${"z".repeat(LEGACY_MAY_BE_CUT)}`)).toEqual({ ok: false, reason: "truncated" });
    expect(storedInstruction(`Did it.\n\nInstruction:\n${"z".repeat(LEGACY_MAY_BE_CUT - 1)}`)).toMatchObject({ ok: true });
    expect(storedInstruction("Did it.")).toEqual({ ok: false, reason: "missing" });
    // An empty summary: git drops the leading blank lines.
    expect(storedInstruction("Instruction:\nadd billing")).toEqual({ ok: true, instruction: "add billing" });
  });
});

describe("redo a proposal on current notes", () => {
  /** A proposer bound to this memory: proposeMutation with a stub run, recording what it was asked. */
  function proposer(runner: never, during?: () => Promise<void>) {
    const asked: string[] = [];
    const fn = async (instruction: string, redoOf: string) => {
      asked.push(instruction);
      await during?.();
      return proposeMutation(kb, instruction, { redoOf }, runner);
    };
    return { asked, fn };
  }

  /** A review commit in the format used before redo (no tail), as an old proposal would have. */
  const legacy = async (body: string) =>
    (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/legacy.md", fm("Legacy"), "# Legacy\n", "Added legacy.");
        return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): legacy`, body };
      })
    ).branch!.slice("dream/".length);

  it("runs the stored instruction as a new proposal marked as its redo, and keeps the old one for a human to reject", async () => {
    const long = `add billing ${"detail ".repeat(600)}`.trim(); // past the old 2000-char cap
    const old = (await proposeMutation(kb, long, {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing.md", "Added billing again."));

    const result = await new DreamReviews(kb).redo(old, p.fn);

    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(p.asked).toEqual([long]);
    expect(result.redoOf).toBe(old);
    expect(result.id).not.toBe(old);
    const listed = await new DreamReviews(kb).list();
    const fresh = listed.find((r) => r.id === result.id)!;
    const stale = listed.find((r) => r.id === old)!;
    expect(fresh).toMatchObject({ kind: "proposal", redoOf: old });
    expect(fresh.summary).toMatch(new RegExp(`^Redo of proposal ${old} on current notes\\.`));
    expect(fresh.summary).not.toContain("Instruction-Base64");
    expect(stale.replacedBy).toBe(result.id);
    // Nothing applied: the new review waits for a human like any proposal.
    expect(await exists("billing.md")).toBe(false);
    // A second redo of the old one is refused: it already has one pending.
    expect(await new DreamReviews(kb).redo(old, p.fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect(p.asked).toHaveLength(1);
  });

  it("carries a markdown instruction exactly, # lines, blank-line runs and trailing spaces included", async () => {
    const md = "# Billing\n\nRuns on the 1st.  \n\n\n\n## Notes\n#hashtag line\n- item";
    const old = (await proposeMutation(kb, md, {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing.md"));

    expect((await new DreamReviews(kb).redo(old, p.fn)).ok).toBe(true);
    expect(p.asked).toEqual([md]);
  });

  it("refuses to accept a proposal while its redo is running", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    let during: unknown;
    const p = proposer(writes("/billing.md"), async () => {
      during = await new DreamReviews(kb).accept(old);
    });

    await new DreamReviews(kb).redo(old, p.fn);

    expect(during).toMatchObject({ ok: false, reason: "busy" });
    expect(await exists("billing.md")).toBe(false);
  });

  it("Merge all skips a proposal that a pending redo replaces", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const redone = await new DreamReviews(kb).redo(old, proposer(writes("/billing.md")).fn);
    if (!redone.ok) throw new Error(JSON.stringify(redone));

    const result = await new DreamReviews(kb).acceptAll([old, redone.id]);

    expect(result.results).toMatchObject([
      { id: old, status: "skipped", message: expect.stringContaining(`replaced by ${redone.id}`) },
      { id: redone.id, status: "accepted" },
    ]);
    expect(await exists("billing.md")).toBe(true);
  });

  it("keeps the old proposal marked after its redo is accepted, so it cannot land twice", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    // The redo writes elsewhere, so the old one would still merge cleanly.
    const redone = await new DreamReviews(kb).redo(old, proposer(writes("/billing-2.md")).fn);
    if (!redone.ok) throw new Error(JSON.stringify(redone));
    expect((await new DreamReviews(kb).accept(redone.id)).ok).toBe(true);
    const reviews = new DreamReviews(kb);

    const [stale] = await reviews.list();
    expect(stale).toMatchObject({ id: old, replacedBy: redone.id, replacedMerged: true });
    expect((await reviews.acceptAll([old])).results).toMatchObject([
      { id: old, status: "skipped", message: expect.stringContaining(`its redo ${redone.id} was already accepted`) },
    ]);
    expect(await reviews.accept(old)).toMatchObject({ ok: false, reason: "replaced", by: redone.id });
    expect(await reviews.redo(old, proposer(writes("/x.md")).fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect(await exists("billing.md")).toBe(false);
    expect(branches()).toEqual([`dream/${old}`]);
  });

  it("ignores redo links on dreams, and redo links that point at a dream", async () => {
    const prop = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    // A dream whose body happens to end in a well-formed redo tail naming the proposal.
    const dream = (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/d.md", fm("D"), "# D\n", "Dream wrote d.");
        return { keep: true, title: "dream: review: 1 concept(s): d", body: proposalBody("Dream summary.", "y", prop) };
      })
    ).branch!.slice("dream/".length);
    // A proposal whose redo link names the dream.
    await runInDreamWorktree(kb, async (w) => {
      await w.writeConcept("/p.md", fm("P"), "# P\n", "Wrote p.");
      return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): p`, body: proposalBody("Wrote p.", "z", dream) };
    });

    const listed = await new DreamReviews(kb).list();
    expect(listed.find((r) => r.id === dream)).not.toHaveProperty("redoOf");
    expect(listed.find((r) => r.id === dream)).not.toHaveProperty("replacedBy");
    expect(listed.find((r) => r.id === prop)).not.toHaveProperty("replacedBy");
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

  it("refuses a legacy proposal cut at 2000 chars even when git's whitespace cleanup made it read back shorter", async () => {
    // Markdown hard breaks: every line ends in two spaces, which git strips from commit messages.
    const original = "word word word  \n".repeat(300); // 5100 chars
    const id = await legacy(`Added legacy.\n\nInstruction:\n${original.trim().slice(0, 2000)}`);
    const body = execFileSync("git", ["-C", root, "log", "-1", "--format=%b", `dream/${id}`], { encoding: "utf8" });
    const readBack = body.slice(body.indexOf("Instruction:\n") + "Instruction:\n".length).trim();
    expect(readBack.length).toBeLessThan(1990); // what slipped past the old check
    expect(readBack.length).toBeGreaterThanOrEqual(LEGACY_MAY_BE_CUT);
    const p = proposer(writes("/x.md"));

    expect(await new DreamReviews(kb).redo(id, p.fn)).toMatchObject({ ok: false, reason: "truncated" });
    expect(p.asked).toEqual([]);
  });

  it("refuses a proposal whose stored instruction may be cut, or is missing", async () => {
    const cut = await legacy(`Added legacy.\n\nInstruction:\n${"q".repeat(2000)}`);
    const none = await legacy("Added legacy.");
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

  it("runs a short legacy proposal's instruction", async () => {
    const id = await legacy("Added legacy.\n\nInstruction:\nadd legacy");
    const p = proposer(writes("/legacy2.md"));
    expect(await new DreamReviews(kb).redo(id, p.fn)).toMatchObject({ ok: true, redoOf: id });
    expect(p.asked).toEqual(["add legacy"]);
  });
});
