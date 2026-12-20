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
const { KnowledgeBase, addTombstones } = await import("../src/okf/index.js");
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
    // Never runs the fake copy; since review 9 an unverified tail is refused outright (was: the readable copy).
    expect(result).toEqual({ ok: false, reason: "truncated" });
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
    const fn = async (instruction: string, redoOf: string, redoRoot?: string) => {
      asked.push(instruction);
      await during?.();
      return proposeMutation(kb, instruction, { redoOf, redoRoot }, runner);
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

  const sha = (ref: string) => execFileSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" }).trim();
  const refExists = (ref: string) => {
    try {
      return sha(ref) !== "";
    } catch {
      return false;
    }
  };
  /** How many times `text` occurs in a live concept file. */
  const occurrences = async (rel: string, text: string) =>
    (await fs.readFile(path.join(root, rel), "utf-8").catch(() => "")).split(text).length - 1;

  it("runs the stored instruction as a new proposal and archives the original, leaving one pending review", async () => {
    const long = `add billing ${"detail ".repeat(600)}`.trim(); // past the old 2000-char cap
    const old = (await proposeMutation(kb, long, {}, writes("/billing.md"))).review!.id;
    const oldSha = sha(`refs/heads/dream/${old}`);
    const p = proposer(writes("/billing.md", "Added billing again."));

    // A failed or empty re-run first: the original stays pending and is not archived.
    const failing = (async () => ({ ok: false, status: "failed", error: "model died" })) as never;
    const idle = (async () => ({
      ok: true,
      result: { summary: "Already there.", filesChanged: [], steps: 1, traceId: "t", commits: [] },
    })) as never;
    expect(await new DreamReviews(kb).redo(old, proposer(failing).fn)).toMatchObject({ ok: false, reason: "failed" });
    expect(await new DreamReviews(kb).redo(old, proposer(idle).fn)).toMatchObject({ ok: false, reason: "nothing_to_change" });
    expect(branches()).toEqual([`dream/${old}`]);
    expect(refExists(`refs/thelibrary/replaced/${old}`)).toBe(false);

    const result = await new DreamReviews(kb).redo(old, p.fn);

    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(p.asked).toEqual([long]);
    expect(result).toMatchObject({ redoOf: old, archived: `refs/thelibrary/replaced/${old}` });
    const listed = await new DreamReviews(kb).list();
    expect(listed.map((r) => r.id)).toEqual([result.id]);
    expect(listed[0]).toMatchObject({ kind: "proposal", redoOf: old });
    expect(listed[0].summary).toMatch(new RegExp(`^Redo of proposal ${old} on current notes\\.`));
    expect(listed[0].summary).not.toContain("Instruction-Base64");
    // The original is kept, with its commit, outside the review list.
    expect(sha(`refs/thelibrary/replaced/${old}`)).toBe(oldSha);
    expect(await new DreamReviews(kb).replaced()).toMatchObject([{ id: old, ref: `refs/thelibrary/replaced/${old}` }]);
    // Nothing applied.
    expect(await exists("billing.md")).toBe(false);
  });

  it("carries a markdown instruction exactly, # lines, blank-line runs and trailing spaces included", async () => {
    const md = "# Billing\n\nRuns on the 1st.  \n\n\n\n## Notes\n#hashtag line\n- item";
    const old = (await proposeMutation(kb, md, {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing.md"));

    expect((await new DreamReviews(kb).redo(old, p.fn)).ok).toBe(true);
    expect(p.asked).toEqual([md]);
  });

  it("refuses to accept a proposal while its redo is running (checked under the write lock)", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    let during: unknown;
    const p = proposer(writes("/billing.md"), async () => {
      during = await new DreamReviews(kb).accept(old);
    });

    await new DreamReviews(kb).redo(old, p.fn);

    expect(during).toMatchObject({ ok: false, reason: "busy" });
    expect(await exists("billing.md")).toBe(false);
  });

  it("repro: accept and redo started together never give a merged original plus a pending redo", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md", "Billing v1."))).review!.id;
    const reviews = new DreamReviews(kb);

    const [accepted, redone] = await Promise.all([reviews.accept(old), reviews.redo(old, proposer(writes("/billing-2.md")).fn)]);

    // Exactly one of them wins, and whichever it is, one review's worth of change exists.
    expect([accepted.ok, redone.ok].filter(Boolean)).toHaveLength(1);
    const pending = await reviews.list();
    if (accepted.ok) {
      expect(pending).toEqual([]);
      expect(await exists("billing.md")).toBe(true);
    } else {
      expect(pending.map((r) => r.redoOf)).toEqual([old]);
      expect(await exists("billing.md")).toBe(false);
    }
  });

  it("repro: after a redo the original cannot be accepted, alone or alongside its redo", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md", "Billing v1."))).review!.id;
    const reviews = new DreamReviews(kb);
    const redone = await reviews.redo(old, proposer(writes("/billing-2.md")).fn);
    if (!redone.ok) throw new Error(JSON.stringify(redone));

    const [a, b] = await Promise.all([reviews.accept(redone.id), reviews.accept(old)]);

    expect(a.ok).toBe(true);
    expect(b).toEqual({ ok: false, reason: "not_found" });
    expect(await exists("billing-2.md")).toBe(true);
    expect(await exists("billing.md")).toBe(false);
    expect((await reviews.acceptAll([old])).results).toMatchObject([{ id: old, status: "skipped" }]);
  });

  it("repro: a redo of a redo leaves only the newest pending, and the first original cannot land again", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-b.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    const c = await reviews.redo(b.id, proposer(writes("/billing-c.md")).fn);
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect((await reviews.list()).map((r) => r.id)).toEqual([c.id]);

    expect((await reviews.accept(c.id)).ok).toBe(true);
    expect(await reviews.reject(b.id)).toBe(false); // already archived, not pending
    expect(await reviews.accept(a)).toEqual({ ok: false, reason: "not_found" });
    expect(await reviews.list()).toEqual([]);
    expect(await exists("billing.md")).toBe(false);
    expect(await exists("billing-c.md")).toBe(true);
    expect((await reviews.replaced()).map((r) => r.id).sort()).toEqual([a, b.id].sort());
  });

  it("discards the redo as obsolete when the original was merged meanwhile; its change lands once", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md", "Billing v1."))).review!.id;
    // Merged by hand while the agent re-runs (accept() itself refuses during a redo).
    const p = proposer(writes("/billing-2.md"), async () => {
      execFileSync("git", ["-C", root, "merge", "--no-ff", "-q", "-m", "hand merge", `dream/${old}`]);
      execFileSync("git", ["-C", root, "branch", "-D", `dream/${old}`]);
    });

    const result = await new DreamReviews(kb).redo(old, p.fn);

    expect(result).toMatchObject({ ok: false, reason: "obsolete" });
    expect(branches()).toEqual([]);
    expect(refExists(`refs/thelibrary/replaced/${old}`)).toBe(false);
    expect(await occurrences("billing.md", "# /billing.md")).toBe(1);
    expect(await exists("billing-2.md")).toBe(false);
  });

  it("discards the redo as obsolete when the original was rejected meanwhile", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing-2.md"), async () => {
      await new DreamReviews(kb).reject(old);
    });

    expect(await new DreamReviews(kb).redo(old, p.fn)).toMatchObject({ ok: false, reason: "obsolete" });
    expect(branches()).toEqual([]);
  });

  it("Merge all skips a proposal being redone", async () => {
    const old = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    let during: unknown;
    const p = proposer(writes("/billing-2.md"), async () => {
      during = await new DreamReviews(kb).acceptAll([old]);
    });

    await new DreamReviews(kb).redo(old, p.fn);

    expect(during).toMatchObject({ skipped: 1, results: [{ id: old, status: "skipped" }] });
    expect(await exists("billing.md")).toBe(false);
  });

  /** Bring an archived original back as a pending review (the README's restore line). */
  const restore = (id: string) => {
    execFileSync("git", ["-C", root, "branch", `dream/${id}`, `refs/thelibrary/replaced/${id}`]);
    execFileSync("git", ["-C", root, "update-ref", "-d", `refs/thelibrary/replaced/${id}`]);
  };

  it("repro (a): an original restored while its redo is pending is marked and never merged alongside it", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-2.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    restore(a);

    expect((await reviews.list()).find((r) => r.id === a)).toMatchObject({ replacedBy: b.id });
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced", by: b.id });
    const result = await reviews.acceptAll([a, b.id]);

    expect(result.results).toMatchObject([
      { id: a, status: "skipped" },
      { id: b.id, status: "accepted" },
    ]);
    expect(await exists("billing.md")).toBe(false);
    expect(await exists("billing-2.md")).toBe(true);
  });

  it("repro (b): a restored original cannot be redone again while its redo is pending", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-2.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    restore(a);
    const p = proposer(writes("/billing-3.md"));

    expect(await reviews.redo(a, p.fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect(p.asked).toEqual([]);
    expect((await reviews.list()).filter((r) => r.redoOf === a).map((r) => r.id)).toEqual([b.id]);
  });

  it("repro (c): a redo cut short before the archive step (crash) still blocks the original", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    // What a crash leaves: the redo's branch exists, the original was never archived.
    const b = (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/billing-2.md", fm("billing-2"), "# /billing-2.md\n", "Wrote billing-2.");
        return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): billing again`, body: proposalBody("Wrote billing-2.", "add billing", a) };
      })
    ).branch!.slice("dream/".length);
    const reviews = new DreamReviews(kb);

    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced", by: b });
    const result = await reviews.acceptAll([a, b]);

    expect(result.results).toMatchObject([
      { id: a, status: "skipped" },
      { id: b, status: "accepted" },
    ]);
    expect(await exists("billing.md")).toBe(false);

    // B has landed and A was never archived: A must stay blocked, not look normal again.
    expect((await reviews.list()).find((r) => r.id === a)).toMatchObject({ replacedMerged: true });
    expect((await reviews.acceptAll([a])).results).toMatchObject([{ id: a, status: "skipped" }]);
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect(await reviews.redo(a, proposer(writes("/billing-3.md")).fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect(await exists("billing.md")).toBe(false);
  });

  it("an original restored after its redo was accepted cannot be accepted", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-2.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    expect((await reviews.accept(b.id)).ok).toBe(true);
    restore(a);

    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect((await reviews.acceptAll([a])).results).toMatchObject([{ id: a, status: "skipped" }]);
    expect(await exists("billing.md")).toBe(false);
    expect(await exists("billing-2.md")).toBe(true);
  });

  /** A redo commit made by hand (what a crash, or an older run, leaves behind). */
  const handRedo = async (file: string, redoOf: string, redoRoot?: string) =>
    (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept(file, fm(path.basename(file, ".md")), `# ${file}\n`, `Wrote ${file}.`);
        return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): billing again`, body: proposalBody(`Wrote ${file}.`, "add billing", redoOf, redoRoot) };
      })
    ).branch!.slice("dream/".length);

  it("S1: a redo of a crashed redo is refused while the first original is still pending", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const b = await handRedo("/billing-2.md", a); // crash: A was never archived
    const reviews = new DreamReviews(kb);
    const p = proposer(writes("/billing-3.md"));

    expect(await reviews.redo(b, p.fn)).toMatchObject({ ok: false, reason: "original_pending" });
    expect(p.asked).toEqual([]);
    expect(branches().sort()).toEqual([`dream/${a}`, `dream/${b}`].sort());
  });

  it("S1: a pending redo whose chain starts at a pending original blocks it (Redo-Root)", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const b = await handRedo("/billing-2.md", a);
    const c = await handRedo("/billing-3.md", b, a);
    // B archived, A left behind (what the S1 sequence ends with).
    execFileSync("git", ["-C", root, "update-ref", `refs/thelibrary/replaced/${b}`, sha(`refs/heads/dream/${b}`)]);
    execFileSync("git", ["-C", root, "branch", "-D", `dream/${b}`]);
    const reviews = new DreamReviews(kb);

    expect((await reviews.list()).find((r) => r.id === a)).toMatchObject({ replacedBy: c });
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced", by: c });
    expect((await reviews.acceptAll([a, c])).results).toMatchObject([
      { id: a, status: "skipped" },
      { id: c, status: "accepted" },
    ]);
    expect(await exists("billing.md")).toBe(false);
    expect(await exists("billing-3.md")).toBe(true);
  });

  it("S2: the first original of a chain, restored while the last redo is pending, is blocked", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-b.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    const c = await reviews.redo(b.id, proposer(writes("/billing-c.md")).fn);
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect((await reviews.list()).find((r) => r.id === c.id)).toMatchObject({ redoOf: b.id, redoRoot: a });
    restore(a);

    expect((await reviews.list()).find((r) => r.id === a)).toMatchObject({ replacedBy: c.id });
    expect(await reviews.redo(a, proposer(writes("/billing-d.md")).fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect((await reviews.acceptAll([a, c.id])).results).toMatchObject([
      { id: a, status: "skipped" },
      { id: c.id, status: "accepted" },
    ]);
    expect(await exists("billing.md")).toBe(false);
    expect(await exists("billing-c.md")).toBe(true);
  });

  /** A real chain A -> B -> C -> D (each Redo-Of its parent, Redo-Root A); only D is pending. */
  async function chain4() {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-b.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    const c = await reviews.redo(b.id, proposer(writes("/billing-c.md")).fn);
    if (!c.ok) throw new Error(JSON.stringify(c));
    const d = await reviews.redo(c.id, proposer(writes("/billing-d.md")).fn);
    if (!d.ok) throw new Error(JSON.stringify(d));
    return { reviews, a, b: b.id, c: c.id, d: d.id };
  }

  it("chain of 4: the middle (B), restored after the last redo (D) was accepted, cannot be accepted", async () => {
    const { reviews, b, d } = await chain4();
    expect((await reviews.accept(d)).ok).toBe(true);
    restore(b);
    expect((await reviews.list()).find((r) => r.id === b)).toMatchObject({ replacedMerged: true });
    expect(await reviews.accept(b)).toMatchObject({ ok: false, reason: "replaced" });
    expect((await reviews.acceptAll([b])).results).toMatchObject([{ id: b, status: "skipped" }]);
    expect(await reviews.redo(b, proposer(writes("/billing-e.md")).fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect(await exists("billing-b.md")).toBe(false);
  });

  it("chain of 4: B restored while D is pending is marked and skipped by Merge all", async () => {
    const { reviews, b, d } = await chain4();
    restore(b);
    expect((await reviews.list()).find((r) => r.id === b)).toMatchObject({ replacedBy: d });
    expect(await reviews.accept(b)).toMatchObject({ ok: false, reason: "replaced", by: d });
    expect((await reviews.acceptAll([b, d])).results).toMatchObject([
      { id: b, status: "skipped" },
      { id: d, status: "accepted" },
    ]);
    expect(await exists("billing-b.md")).toBe(false);
    expect(await exists("billing-d.md")).toBe(true);
  });

  it("chain of 4: B restored while D is pending cannot be redone (would fork the chain)", async () => {
    const { reviews, b, d } = await chain4();
    restore(b);
    const p = proposer(writes("/billing-e.md"));
    expect(await reviews.redo(b, p.fn)).toMatchObject({ ok: false, reason: "already_redone" });
    expect(p.asked).toEqual([]);
    expect((await reviews.list()).map((r) => r.id).sort()).toEqual([b, d].sort());
  });

  it("keeps the original when the new proposal is rejected before the redo finishes", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const rejecting = async (instruction: string, redoOf: string, redoRoot?: string) => {
      const made = await proposeMutation(kb, instruction, { redoOf, redoRoot }, writes("/billing-2.md"));
      expect(await reviews.reject(made.review!.id)).toBe(true);
      return made;
    };

    expect(await reviews.redo(a, rejecting)).toMatchObject({ ok: false, reason: "obsolete" });
    expect(branches()).toEqual([`dream/${a}`]);
    expect(refExists(`refs/thelibrary/replaced/${a}`)).toBe(false);
    expect((await reviews.accept(a)).ok).toBe(true);
  });

  it("reject of a merged leftover branch answers already_merged and removes it", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const tip = sha(`refs/heads/dream/${a}`);
    expect((await reviews.accept(a)).ok).toBe(true);
    execFileSync("git", ["-C", root, "branch", `dream/${a}`, tip]);

    expect(await reviews.reject(a)).toBe("already_merged");
    expect(branches()).toEqual([]);
  });

  const md = "# Billing\nadd billing on the 1st";

  it("commit.cleanup=strip from the start: redo still runs the exact instruction", async () => {
    execFileSync("git", ["-C", root, "config", "commit.cleanup", "strip"]);
    const a = (await proposeMutation(kb, md, {}, writes("/billing.md"))).review!.id;
    const p = proposer(writes("/billing-2.md"));
    expect((await new DreamReviews(kb).redo(a, p.fn)).ok).toBe(true);
    expect(p.asked).toEqual([md]);
  });

  it("commit.cleanup=strip set after the original: the redo keeps its family, a restored original cannot land too", async () => {
    const a = (await proposeMutation(kb, md, {}, writes("/billing.md"))).review!.id;
    execFileSync("git", ["-C", root, "config", "commit.cleanup", "strip"]);
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-2.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    expect((await reviews.list()).find((r) => r.id === b.id)).toMatchObject({ redoOf: a });
    expect((await reviews.accept(b.id)).ok).toBe(true);
    restore(a);
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect(await exists("billing.md")).toBe(false);
  });

  it("refuses a tail that does not match its readable copy instead of reading it as old-format text", () => {
    const body = proposalBody("Did it.", md).replace("# Billing\n", ""); // what a stripping cleanup does
    expect(storedInstruction(body)).toEqual({ ok: false, reason: "truncated" });
  });

  it("stores and reruns a 20000-character CJK instruction (no argv limit)", async () => {
    const big = "請".repeat(INSTRUCTION_CAP);
    const made = await proposeMutation(kb, big, {}, writes("/billing.md"));
    expect(made.review).not.toBeNull();
    const body = execFileSync("git", ["-C", root, "log", "-1", "--format=%b", `refs/heads/${made.review!.branch}`], {
      encoding: "utf8",
      maxBuffer: 1 << 24,
    });
    expect(storedInstruction(body.trim())).toEqual({ ok: true, instruction: big });
  });

  it("refuses to redo an instruction that mentions a forgotten source, without running it", async () => {
    const url = "https://example.com/secret-memo";
    const a = (await proposeMutation(kb, `add notes from ${url}`, {}, writes("/billing.md"))).review!.id;
    await addTombstones(root, [url]);
    const p = proposer(writes("/billing-2.md"));

    expect(await new DreamReviews(kb).redo(a, p.fn)).toMatchObject({ ok: false, reason: "forgotten" });
    expect(p.asked).toEqual([]);
    expect(branches()).toEqual([`dream/${a}`]);
  });

  it("reports a redo that landed with its branch left behind as landed, not discarded", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const landing = async (instruction: string, redoOf: string, redoRoot?: string) => {
      const made = await proposeMutation(kb, instruction, { redoOf, redoRoot }, writes("/billing-2.md"));
      const lock = path.join(root, ".git", "refs", "heads", "dream", `${made.review!.id}.lock`);
      await fs.writeFile(lock, ""); // the branch survives the accept
      expect((await reviews.accept(made.review!.id)).ok).toBe(true);
      await fs.rm(lock);
      expect(await reviews.reject(a)).toBe(true);
      return made;
    };

    expect(await reviews.redo(a, landing)).toMatchObject({ ok: true, redoOf: a, landed: true });
    expect(await exists("billing-2.md")).toBe(true);
  });

  it("a redo whose tail lost its '#' lines still counts in its family: the original cannot land after it", async () => {
    const a = (await proposeMutation(kb, md, {}, writes("/billing.md"))).review!.id;
    const body = proposalBody("Wrote billing-2.", md, a).replace("# Billing\n", ""); // a stripping cleanup
    const b = (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/billing-2.md", fm("billing-2"), "# /billing-2.md\n", "Wrote billing-2.");
        return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): billing again`, body };
      })
    ).branch!.slice("dream/".length);
    const reviews = new DreamReviews(kb);
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced", by: b });
    expect((await reviews.accept(b)).ok).toBe(true);
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect(await exists("billing.md")).toBe(false);
  });

  it("refuses a tail whose readable copy lost lines to another comment character", () => {
    const instruction = "; keep this note\nadd billing";
    const body = proposalBody("Did it.", instruction).replace("; keep this note\n", ""); // core.commentChar=';' strip
    expect(storedInstruction(body)).toEqual({ ok: false, reason: "truncated" });
  });

  it("a hook that rejects a long review commit fails the proposal cleanly (no EPIPE crash)", async () => {
    const hook = path.join(root, ".git", "hooks", "pre-commit");
    await fs.mkdir(path.dirname(hook), { recursive: true });
    // Fails only the review commit (nothing staged), not the run's own writes.
    await fs.writeFile(hook, "#!/bin/sh\ngit diff --cached --quiet && exit 1\nexit 0\n", { mode: 0o755 });
    // A summary of a few MB: git exits (hook failed) before reading all of stdin.
    const write = writes("/billing.md") as unknown as (k: KB) => Promise<{ ok: true; result: { summary: string } }>;
    const huge = (async (k: KB) => {
      const r = await write(k);
      return { ...r, result: { ...r.result, summary: "x".repeat(5_000_000) } };
    }) as never;
    await expect(proposeMutation(kb, "add billing", {}, huge)).rejects.toThrow();
    expect(branches()).toEqual([]);
  });

  /** Redo of the newest member of `id`'s family, as the proposer is asked. */
  const bodyOf = (id: string) =>
    execFileSync("git", ["-C", root, "log", "-1", "--format=%b", `refs/heads/dream/${id}`], { encoding: "utf8", maxBuffer: 1 << 24 }).trim();

  it("Edit and redo: a possibly cut legacy proposal runs the edited instruction, stored whole for later redos", async () => {
    const cut = await legacy(`Added legacy.\n\nInstruction:\n${"q".repeat(2000)}`);
    const reviews = new DreamReviews(kb);
    expect(await reviews.redo(cut, proposer(writes("/x.md")).fn)).toMatchObject({ ok: false, reason: "truncated" });
    const edited = `${"q".repeat(2000)} and the rest of it`;
    const p = proposer(writes("/billing-2.md"));

    const b = await reviews.redo(cut, p.fn, (await reviews.get(cut))!.sha, `  ${edited}\n`);

    if (!b.ok) throw new Error(JSON.stringify(b));
    expect(p.asked).toEqual([edited]);
    expect(b).toMatchObject({ redoOf: cut, archived: `refs/thelibrary/replaced/${cut}` });
    expect(storedInstruction(bodyOf(b.id))).toEqual({ ok: true, instruction: edited });
    expect(await exists("billing-2.md")).toBe(false); // waits for Accept
    // Later redos need no edit.
    const p2 = proposer(writes("/billing-3.md"));
    expect((await reviews.redo(b.id, p2.fn)).ok).toBe(true);
    expect(p2.asked).toEqual([edited]);
  });

  it("Edit and redo: a proposal with no stored instruction can be given one", async () => {
    const none = await legacy("Added legacy.");
    const p = proposer(writes("/billing-2.md"));
    const b = await new DreamReviews(kb).redo(none, p.fn, undefined, "add billing");
    expect(b).toMatchObject({ ok: true, redoOf: none });
    expect(p.asked).toEqual(["add billing"]);
  });

  it("Edit and redo: refused for a whole stored instruction, an empty or too long edit, a forgotten source, a stale sha and a non-newest family member", async () => {
    const reviews = new DreamReviews(kb);
    const p = proposer(writes("/billing-2.md"));
    const whole = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    expect(await reviews.redo(whole, p.fn, undefined, "something else")).toMatchObject({ ok: false, reason: "not_editable" });

    const cut = await legacy(`Added legacy.\n\nInstruction:\n${"q".repeat(2000)}`);
    expect(await reviews.redo(cut, p.fn, undefined, "  \n ")).toMatchObject({ ok: false, reason: "no_instruction" });
    expect(await reviews.redo(cut, p.fn, undefined, "w".repeat(INSTRUCTION_CAP + 1))).toMatchObject({ ok: false, reason: "too_long" });
    const url = "https://example.com/secret-memo";
    await addTombstones(root, [url]);
    expect(await reviews.redo(cut, p.fn, undefined, `add notes from ${url}`)).toMatchObject({ ok: false, reason: "forgotten" });
    expect(await reviews.redo(cut, p.fn, "0".repeat(40), "add billing")).toMatchObject({ ok: false, reason: "changed" });
    // A newer pending redo of the same family (a hand-made crash redo of the cut one) blocks it.
    await handRedo("/billing-3.md", cut);
    expect(await reviews.redo(cut, p.fn, undefined, "add billing")).toMatchObject({ ok: false, reason: "already_redone" });
    expect(p.asked).toEqual([]);
    expect(branches()).toContain(`dream/${cut}`);
  });

  /** A review commit with any body (as an older run, a crash or a stripping cleanup left it). */
  const handMade = async (file: string, body: string) =>
    (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept(file, fm(path.basename(file, ".md")), `# ${file}\n`, `Wrote ${file}.`);
        return { keep: true, title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): ${path.basename(file, ".md")}`, body };
      })
    ).branch!.slice("dream/".length);

  it("Edit and redo of a redo whose tail does not verify keeps its family: neither earlier member can land after it", async () => {
    const a = (await proposeMutation(kb, "; note\nadd billing", {}, writes("/billing.md"))).review!.id;
    // B redoes A, but its readable copy lost a line (unverified tail); A was archived.
    const b = await handMade("/billing-2.md", proposalBody("Did it.", "; note\nadd billing", a, a).replace("; note\n", ""));
    execFileSync("git", ["-C", root, "update-ref", `refs/thelibrary/replaced/${a}`, `refs/heads/dream/${a}`]);
    execFileSync("git", ["-C", root, "update-ref", "-d", `refs/heads/dream/${a}`]);
    const reviews = new DreamReviews(kb);
    expect(await reviews.redo(b, proposer(writes("/x.md")).fn)).toMatchObject({ ok: false, reason: "truncated" });

    const c = await reviews.redo(b, proposer(writes("/billing-3.md")).fn, undefined, "add billing");
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect((await reviews.list()).find((r) => r.id === c.id)).toMatchObject({ redoOf: b, redoRoot: a });
    expect((await reviews.accept(c.id)).ok).toBe(true);
    restore(b);
    expect(await reviews.accept(b)).toMatchObject({ ok: false, reason: "replaced" });
    restore(a);
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect(await exists("billing.md")).toBe(false);
    expect(await exists("billing-2.md")).toBe(false);
  });

  it("Edit and redo of a legacy body ending in a tail-shaped block that names a pending proposal is refused (original_pending)", async () => {
    const p = (await proposeMutation(kb, "other thing", {}, writes("/other.md"))).review!.id;
    const fake = Buffer.from("x").toString("base64");
    const l = await handMade(
      "/billing.md",
      `Did it.\n\nInstruction:\nadd billing\n\nRedo-Of: ${p}\nRedo-Root: ${p}\nInstruction-Base64: ${fake}\nInstruction-End: complete`
    );
    const run = proposer(writes("/billing-2.md"));
    expect(await new DreamReviews(kb).redo(l, run.fn, undefined, "add billing")).toMatchObject({ ok: false, reason: "original_pending" });
    expect(run.asked).toEqual([]);
  });

  it("a 20000-character instruction is stored whole through propose, redo and redo again", async () => {
    const big = `${"abcdefghij ".repeat(1818)}end`.slice(0, INSTRUCTION_CAP);
    expect(big.length).toBe(INSTRUCTION_CAP);
    const a = (await proposeMutation(kb, big, {}, writes("/billing.md"))).review!.id;
    expect(storedInstruction(bodyOf(a))).toEqual({ ok: true, instruction: big.trim() });
    const reviews = new DreamReviews(kb);
    const p = proposer(writes("/billing-2.md"));
    const b = await reviews.redo(a, p.fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    const c = await reviews.redo(b.id, p.fn);
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(p.asked).toEqual([big.trim(), big.trim()]);
    expect(storedInstruction(bodyOf(c.id))).toEqual({ ok: true, instruction: big.trim() });
  });

  it("S3: the first original of a chain, restored after the last redo was accepted, cannot be accepted", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const b = await reviews.redo(a, proposer(writes("/billing-b.md")).fn);
    if (!b.ok) throw new Error(JSON.stringify(b));
    const c = await reviews.redo(b.id, proposer(writes("/billing-c.md")).fn);
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect((await reviews.accept(c.id)).ok).toBe(true);
    restore(a);

    expect((await reviews.list()).find((r) => r.id === a)).toMatchObject({ replacedMerged: true });
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect((await reviews.acceptAll([a])).results).toMatchObject([{ id: a, status: "skipped" }]);
    expect(await exists("billing.md")).toBe(false);
  });

  it("a review already merged whose branch survived (crash before deletion) is not pending, and never merges or reruns again", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const tip = sha(`refs/heads/dream/${a}`);
    expect((await reviews.accept(a)).ok).toBe(true);
    const leftover = () => execFileSync("git", ["-C", root, "branch", `dream/${a}`, tip]); // what the crash leaves
    leftover();

    expect(await reviews.list()).toEqual([]);
    const p = proposer(writes("/billing-2.md"));
    expect(await reviews.redo(a, p.fn)).toMatchObject({ ok: false, reason: "already_merged" });
    expect(p.asked).toEqual([]);
    expect(branches()).toEqual([]);

    leftover();
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "already_merged" });
    expect(branches()).toEqual([]);
    leftover();
    expect((await reviews.acceptAll([a])).results).toMatchObject([{ id: a, status: "skipped" }]);
    expect(await occurrences("billing.md", "# /billing.md")).toBe(1);
    expect(await exists("billing-2.md")).toBe(false);
  });

  it("reports a merge as merged even when the branch cannot be deleted afterwards", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const lock = path.join(root, ".git", "refs", "heads", "dream", `${a}.lock`);
    await fs.writeFile(lock, ""); // git cannot delete the branch while this exists

    expect(await reviews.accept(a)).toMatchObject({ ok: true });
    expect(await exists("billing.md")).toBe(true);
    expect(await reviews.list()).toEqual([]);

    await fs.rm(lock);
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "already_merged" });
    expect(branches()).toEqual([]);
    expect(await occurrences("billing.md", "# /billing.md")).toBe(1);
  });

  it("a merged leftover redo does not count as pending for its original", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const b = await handRedo("/billing-2.md", a); // crash: A never archived
    const reviews = new DreamReviews(kb);
    const tip = sha(`refs/heads/dream/${b}`);
    expect((await reviews.accept(b)).ok).toBe(true);
    execFileSync("git", ["-C", root, "branch", `dream/${b}`, tip]); // B's branch survived a crash

    // A is blocked by B's merged commit, not by a "pending" B nobody can see.
    expect((await reviews.list()).find((r) => r.id === a)).toMatchObject({ replacedMerged: true });
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced", message: expect.stringMatching(/already accepted/) });
  });

  it("acts on a review only while it is at the commit that was shown (an id reused by another review)", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const seen = (await reviews.get(a))!.sha;
    expect(seen).toBe(sha(`refs/heads/dream/${a}`));
    // A is gone and another proposal now has its id (same second).
    const other = (await proposeMutation(kb, "add invoices", {}, writes("/invoices.md"))).review!.id;
    execFileSync("git", ["-C", root, "branch", "-f", `dream/${a}`, sha(`refs/heads/dream/${other}`)]);

    expect(await reviews.accept(a, seen)).toMatchObject({ ok: false, reason: "changed" });
    expect((await reviews.acceptAll([a], { [a]: seen })).results).toMatchObject([{ id: a, status: "skipped" }]);
    const p = proposer(writes("/billing-2.md"));
    expect(await reviews.redo(a, p.fn, seen)).toMatchObject({ ok: false, reason: "changed" });
    expect(p.asked).toEqual([]);
    expect(await reviews.reject(a, seen)).toBe("changed");
    expect(branches()).toContain(`dream/${a}`);
    expect(await exists("invoices.md")).toBe(false);

    const now = (await reviews.get(a))!.sha;
    expect((await reviews.accept(a, now)).ok).toBe(true);
    expect(await exists("invoices.md")).toBe(true);
  });

  it("never reports the redo as discarded when it was accepted before the original could be archived", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    execFileSync("git", ["-C", root, "update-ref", `refs/thelibrary/replaced/${a}`, sha("HEAD")]); // archiving will fail
    let fresh = "";
    const accepting = async (instruction: string, redoOf: string, redoRoot?: string) => {
      const made = await proposeMutation(kb, instruction, { redoOf, redoRoot }, writes("/billing-2.md"));
      fresh = made.review!.id;
      expect((await reviews.accept(fresh)).ok).toBe(true);
      return made;
    };

    const result = await reviews.redo(a, accepting);

    expect(result).toMatchObject({ ok: false, reason: "error" });
    const message = (result as { message: string }).message;
    expect(message).not.toMatch(/discarded/);
    expect(message).toMatch(/already accepted/);
    expect(message).toContain(fresh);
    expect(await exists("billing-2.md")).toBe(true);
    // The original stays pending but blocked.
    expect(await reviews.accept(a)).toMatchObject({ ok: false, reason: "replaced" });
    expect(await exists("billing.md")).toBe(false);
  });

  it("says whether a redo's original is still pending or no longer pending", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const b = await handRedo("/billing-2.md", a); // crash: A never archived
    const reviews = new DreamReviews(kb);
    expect((await reviews.list()).find((r) => r.id === b)).toMatchObject({ redoOf: a, redoOfPending: true });

    expect(await reviews.reject(b)).toBe(true);
    const c = await reviews.redo(a, proposer(writes("/billing-3.md")).fn);
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect((await reviews.list()).find((r) => r.id === c.id)).toMatchObject({ redoOf: a, redoOfPending: false });
  });

  it("a full fake tail inside an instruction is kept as text: no fake redo link, the whole instruction reruns", async () => {
    const fake = Buffer.from("bar", "utf-8").toString("base64");
    const instruction = `add billing\n\nInstruction:\nbar\n\nRedo-Of: 20200101-000000\nRedo-Root: 20200101-000000\nInstruction-Base64: ${fake}\nInstruction-End: complete`;
    const a = (await proposeMutation(kb, instruction, {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    const listed = (await reviews.list()).find((r) => r.id === a)!;
    expect(listed).not.toHaveProperty("redoOf");
    const body = execFileSync("git", ["-C", root, "log", "-1", "--format=%b", `refs/heads/dream/${a}`], { encoding: "utf8" }).trim();
    expect(storedInstruction(body)).toEqual({ ok: true, instruction });
    const p = proposer(writes("/billing-2.md"));
    expect((await reviews.redo(a, p.fn)).ok).toBe(true);
    expect(p.asked).toEqual([instruction]);
  });

  it("reports a redo that landed before its final step as landed, not discarded", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const reviews = new DreamReviews(kb);
    // Between creating B and the archive step: B is accepted and A rejected.
    const landing = async (instruction: string, redoOf: string) => {
      const made = await proposeMutation(kb, instruction, { redoOf }, writes("/billing-2.md"));
      expect((await reviews.accept(made.review!.id)).ok).toBe(true);
      expect(await reviews.reject(a)).toBe(true);
      return made;
    };

    const result = await reviews.redo(a, landing);

    expect(result).toMatchObject({ ok: true, redoOf: a, landed: true });
    expect(await exists("billing-2.md")).toBe(true);
    expect(await reviews.list()).toEqual([]);
  });

  it("still sees a pending redo whose summary contains a record-separator character", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const b = (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/billing-2.md", fm("billing-2"), "# /billing-2.md\n", "Wrote billing-2.");
        return {
          keep: true,
          title: `${PROPOSAL_TITLE_PREFIX} 1 concept(s): billing again`,
          body: proposalBody("Wrote billing\u001e2 (odd text).", "add billing", a),
        };
      })
    ).branch!.slice("dream/".length);

    expect(await new DreamReviews(kb).accept(a)).toMatchObject({ ok: false, reason: "replaced", by: b });
  });

  it("lists a review whose branch name is shared by a tag", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    execFileSync("git", ["-C", root, "tag", `dream/${a}`, "HEAD"]);
    const reviews = new DreamReviews(kb);
    expect((await reviews.list()).map((r) => r.id)).toEqual([a]);
    // ...read from the branch, not the tag.
    expect((await reviews.list())[0].filesChanged).toEqual(["/billing.md"]);
    expect((await reviews.accept(a)).ok).toBe(true);
    expect(await exists("billing.md")).toBe(true);
  });

  it("discards the redo, keeps the original and does not throw when the archive ref already exists", async () => {
    const a = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    const head = sha("HEAD");
    execFileSync("git", ["-C", root, "update-ref", `refs/thelibrary/replaced/${a}`, head]);

    const result = await new DreamReviews(kb).redo(a, proposer(writes("/billing-2.md")).fn);

    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(branches()).toEqual([`dream/${a}`]);
    expect(sha(`refs/thelibrary/replaced/${a}`)).toBe(head);
  });

  it("ignores redo links on dreams", async () => {
    const prop = (await proposeMutation(kb, "add billing", {}, writes("/billing.md"))).review!.id;
    // A dream whose body happens to end in a well-formed redo tail naming the proposal.
    const dream = (
      await runInDreamWorktree(kb, async (w) => {
        await w.writeConcept("/d.md", fm("D"), "# D\n", "Dream wrote d.");
        return { keep: true, title: "dream: review: 1 concept(s): d", body: proposalBody("Dream summary.", "y", prop) };
      })
    ).branch!.slice("dream/".length);

    const listed = await new DreamReviews(kb).list();
    expect(listed.find((r) => r.id === dream)).not.toHaveProperty("redoOf");
    expect(listed.find((r) => r.id === dream)!.summary).toContain("Instruction-Base64"); // shown as written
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
