import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Undo of a dream commit in the live bundle: an accepted review (a merge) or
 * a commit an apply-mode dream made. Real git; the dream run is a stub that
 * writes through the KB it is handed.
 */
const { KnowledgeBase } = await import("../src/okf/index.js");
const { runDream } = await import("../src/agent/dream.js");
const { DreamReviews } = await import("../src/agent/dream-review.js");

type KB = InstanceType<typeof KnowledgeBase>;

let root: string;
let kb: KB;

const fm = (title: string) => ({ type: "note", title, description: `about ${title}` });
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
const read = (rel: string) => fs.readFile(path.join(root, rel), "utf-8");
const exists = (rel: string) =>
  fs
    .access(path.join(root, rel))
    .then(() => true)
    .catch(() => false);

/** A stub dream run that adds /hub.md, using the commit prefix the dream asks for. */
const hubRunner = (async (k: KB, _instruction: string, options: { commitPrefix?: string }) => {
  const scope = { commitPrefix: options.commitPrefix, touched: new Set<string>(), commits: [] as string[] };
  await k.withRunScope(scope, () => k.writeConcept("/hub.md", fm("Hub"), "# Hub\n\nSee [Stray](/stray.md).\n", "Dream added hub."));
  return { ok: true, result: { summary: "Added a hub.", filesChanged: ["/hub.md"], steps: 1, traceId: "t", commits: scope.commits } };
}) as never;

/** Run a review dream and accept it; returns the accept (merge) commit. */
async function acceptedDream(): Promise<string> {
  const report = await runDream(kb, { mode: "review" }, hubRunner);
  const id = report.review!.branch.slice("dream/".length);
  const result = await new DreamReviews(kb).accept(id);
  if (!result.ok) throw new Error(`accept failed: ${JSON.stringify(result)}`);
  return result.commit;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ustory-undo-"));
  kb = new KnowledgeBase(root, { gitAutocommit: true });
  expect((await kb.ensureGitReady()).ok).toBe(true);
  await kb.writeConcept("/stray.md", fm("Stray"), "# Stray\n", "Added stray.");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("DreamReviews.undo", () => {
  it("undoes an accepted review as a new commit, keeping log.md and rebuilding indexes", async () => {
    const accept = await acceptedDream();
    expect(await exists("hub.md")).toBe(true);

    const result = await new DreamReviews(kb).undo(accept);
    expect(result).toMatchObject({ ok: true, undone: accept, filesChanged: ["/hub.md"] });
    expect(await exists("hub.md")).toBe(false);
    expect(await exists("stray.md")).toBe(true);
    expect(await read("index.md")).not.toContain("hub.md");
    const log = await read("log.md");
    expect(log).toContain("Undid dream commit");
    expect(log).toContain("Dream added hub."); // history kept, not rewritten
    expect(git("log", "-1", "--format=%s")).toMatch(new RegExp(`^dream: undo ${accept}`));
    expect(git("status", "--porcelain").trim()).toBe("");
  });

  it("undoes a commit an apply-mode dream made", async () => {
    const report = await runDream(kb, { mode: "apply" }, hubRunner);
    const [commit] = report.commits!;
    const result = await new DreamReviews(kb).undo(commit);
    expect(result.ok).toBe(true);
    expect(await exists("hub.md")).toBe(false);
  });

  it("refuses a second undo of the same commit", async () => {
    const accept = await acceptedDream();
    const reviews = new DreamReviews(kb);
    const first = await reviews.undo(accept);
    const second = await reviews.undo(accept);
    expect(second).toMatchObject({ ok: false, reason: "already_undone", by: first.ok ? first.commit : "" });
  });

  it("can undo the undo, bringing the dream's change back", async () => {
    const accept = await acceptedDream();
    const reviews = new DreamReviews(kb);
    const first = await reviews.undo(accept);
    const redo = await reviews.undo(first.ok ? first.commit : "");
    expect(redo.ok).toBe(true);
    expect(await exists("hub.md")).toBe(true);
  });

  it("undo, redo, then undo again works, and only the last undo counts", async () => {
    const accept = await acceptedDream();
    const reviews = new DreamReviews(kb);
    const first = await reviews.undo(accept);
    const redo = await reviews.undo(first.ok ? first.commit : "");
    expect(redo.ok).toBe(true);
    const again = await reviews.undo(accept);
    expect(again.ok).toBe(true);
    expect(await exists("hub.md")).toBe(false);
    expect(await reviews.undo(accept)).toMatchObject({ ok: false, reason: "already_undone", by: again.ok ? again.commit : "" });
  });

  it("does not undo a commit from inside a merged review, only the merge", async () => {
    const accept = await acceptedDream();
    const inner = git("rev-parse", `${accept}^2`).trim();
    expect(await new DreamReviews(kb).undo(inner)).toEqual({ ok: false, reason: "not_found" });
    const listed = (await kb.commitsWithPrefix("dream:")).map((c) => c.commit);
    expect(listed).toContain(accept);
    expect(listed).not.toContain(inner);
  });

  it("refuses a dream commit that changed no concept, and changes nothing", async () => {
    git("commit", "-q", "--allow-empty", "-m", "dream: nothing happened");
    const empty = git("rev-parse", "HEAD").trim();
    expect(await new DreamReviews(kb).undo(empty)).toEqual({ ok: false, reason: "nothing_to_undo" });
    expect(git("rev-parse", "HEAD").trim()).toBe(empty);
  });

  it("only undoes dream commits in the live history", async () => {
    const reviews = new DreamReviews(kb);
    const handCommit = git("rev-parse", "HEAD").trim();
    expect(await reviews.undo(handCommit)).toEqual({ ok: false, reason: "not_found" });
    expect(await reviews.undo("not-a-sha")).toEqual({ ok: false, reason: "not_found" });
    expect(await reviews.undo("0123456789abcdef0123456789abcdef01234567")).toEqual({ ok: false, reason: "not_found" });
    // A pending review's commit is not live yet: reject it instead.
    const report = await runDream(kb, { mode: "review" }, hubRunner);
    const onBranch = git("rev-parse", report.review!.branch).trim();
    expect(await reviews.undo(onBranch)).toEqual({ ok: false, reason: "not_found" });
  });

  it("refuses when the concept was changed again since, and changes nothing", async () => {
    const accept = await acceptedDream();
    await kb.writeConcept("/hub.md", fm("Hub"), "# Hub\n\nEdited by hand after the dream.\n", "Hand edit.");
    const head = git("rev-parse", "HEAD").trim();

    const result = await new DreamReviews(kb).undo(accept);
    expect(result).toEqual({ ok: false, reason: "conflict", conflicts: ["/hub.md"] });
    expect(await read("hub.md")).toContain("Edited by hand");
    expect(git("rev-parse", "HEAD").trim()).toBe(head);
    expect(git("status", "--porcelain").trim()).toBe("");
  });

  it("keeps an uncommitted hand edit elsewhere", async () => {
    const accept = await acceptedDream();
    await fs.writeFile(path.join(root, "stray.md"), "---\ntype: note\ntitle: Stray\ndescription: about Stray\n---\n# Stray\n\nHand note.\n");
    const result = await new DreamReviews(kb).undo(accept);
    expect(result.ok).toBe(true);
    expect(await read("stray.md")).toContain("Hand note.");
  });
});
