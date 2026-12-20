import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { KnowledgeBase } from "../okf/knowledge-base.js";
import { pruneEmptyDirs, regenerateIndex } from "../okf/indexer.js";
import { appendLog } from "../okf/logger.js";
import { parseDoc } from "../okf/frontmatter.js";
import { normalizeSources } from "../okf/sources.js";
import { forgottenInText, forgottenRefs } from "../okf/tombstone.js";
import type { LogAction } from "../okf/types.js";
import type { ProposalResult } from "./propose.js";

/**
 * Every git commit a dream makes starts with this, so a dream's changes can be
 * listed (`git log --grep '^dream:'`) and reverted as a group.
 */
export const DREAM_COMMIT_PREFIX = "dream:";

/** Review branches live under this ref prefix: dream/<id>. */
export const DREAM_BRANCH_PREFIX = "dream/";

/**
 * Where a review came from. `dream` is an unattended dream run in review
 * mode. `proposal` is a write an agent made with a propose-only token
 * (AUTH_TOKEN_PROPOSE): it waits here like a dream until a human accepts it.
 */
export type ReviewKind = "dream" | "proposal";

/** Subject prefix of a proposal's review commit; how a proposal is told apart from a dream. */
export const PROPOSAL_TITLE_PREFIX = `${DREAM_COMMIT_PREFIX} proposal:`;

/**
 * How a dream lands (issue #34). `apply` commits straight into the live
 * bundle. `review` runs the dream for real in a separate git worktree and
 * leaves its commits on a dream/<id> branch; nothing the server reads changes
 * until a human accepts it.
 */
export type DreamMode = "apply" | "review";

export function resolveDreamMode(env: NodeJS.ProcessEnv = process.env): DreamMode {
  const raw = env.DREAM_MODE?.trim().toLowerCase();
  if (!raw || raw === "apply") return "apply";
  if (raw === "review") return "review";
  // Same policy as DREAM_SIGNALS: a typo must not silently mean "apply".
  throw new Error(`Unknown DREAM_MODE "${env.DREAM_MODE}". Valid: apply, review.`);
}

export interface DreamReview {
  /** The part after dream/, e.g. "20261014-031255". */
  id: string;
  branch: string;
  /** A dream run, or an agent's proposal. */
  kind: ReviewKind;
  createdAt: string;
  /** First line of the review commit: counts and the start of the summary. */
  title: string;
  /** The dream's own summary of what it changed, plus the signals it worked on. */
  summary: string;
  /** Concepts changed relative to where the dream started (generated files excluded). */
  filesChanged: string[];
  /** The live commit the dream started from. */
  base: string;
  /** Commits made to the live bundle since then; nonzero means accept will merge. */
  liveCommitsSince: number;
}

export type AcceptResult =
  | { ok: true; commit: string; filesChanged: string[]; revertCommand: string }
  | { ok: false; reason: "not_found" }
  /** Concepts changed on both sides; nothing was merged and the review is kept. */
  | { ok: false; reason: "conflict"; conflicts: string[] }
  /**
   * The dream started before something was forgotten, and merging it would bring
   * that material back (a changed concept cites a forgotten source, or mentions
   * a forgotten URL/path). Nothing was merged and the review is kept.
   */
  | { ok: false; reason: "forgotten"; files: string[]; message: string }
  | { ok: false; reason: "error"; message: string };

export type UndoResult =
  | { ok: true; commit: string; undone: string; filesChanged: string[] }
  /** No such commit, or not a dream commit (only dream: commits can be undone here). */
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "already_undone"; by: string }
  /** A concept the dream changed was changed again since; nothing was undone. */
  | { ok: false; reason: "conflict"; conflicts: string[] }
  /** Undoing would bring back something that was forgotten since; nothing was undone. */
  | { ok: false; reason: "forgotten"; files: string[]; message: string }
  /** The commit changed no concept (an empty review or proposal); nothing was done. */
  | { ok: false; reason: "nothing_to_undo" }
  | { ok: false; reason: "error"; message: string };

/**
 * The most of an instruction a proposal's review commit keeps. Before
 * redo existed the cap was 2000 (LEGACY_INSTRUCTION_CAP), which cut long
 * instructions so they could not be run again.
 */
export const INSTRUCTION_CAP = 20_000;
export const LEGACY_INSTRUCTION_CAP = 2000;

/** Last line of a proposal body written since redo: says whether the instruction above it is whole. */
const INSTRUCTION_END = "Instruction-End:";

/**
 * Body of a proposal's review commit: the run's summary, then the instruction
 * it ran, then a line saying whether the instruction is complete or was cut
 * at INSTRUCTION_CAP. Redo reads the instruction back from here.
 */
export function proposalBody(summary: string, instruction: string): string {
  const full = instruction.trim();
  const kept = full.slice(0, INSTRUCTION_CAP);
  const end =
    kept.length === full.length
      ? `${INSTRUCTION_END} complete`
      : `${INSTRUCTION_END} cut, kept ${kept.length} of ${full.length} chars`;
  return `${summary.trim()}\n\nInstruction:\n${kept}\n\n${end}`;
}

export type StoredInstruction =
  | { ok: true; instruction: string }
  | { ok: false; reason: "missing" | "truncated" };

/**
 * The instruction stored in a proposal's review body (see proposalBody).
 * The first "Instruction:" heading counts: the summary before it is the
 * model's, the instruction after it is the caller's, and either could quote
 * the heading, so this is a best reading, not a proof. Bodies from before
 * redo have no Instruction-End line and were cut at 2000 chars; git trims
 * trailing whitespace and blank-line runs from commit messages, so one that
 * reads back within 10 chars of that cap is treated as possibly cut.
 */
export function storedInstruction(body: string): StoredInstruction {
  const head = /(^|\n\n)Instruction:\n/.exec(body);
  if (!head) return { ok: false, reason: "missing" };
  const rest = body.slice(head.index + head[0].length);
  const end = /\n\nInstruction-End: (.*)\s*$/.exec(rest);
  const instruction = (end ? rest.slice(0, end.index) : rest).trim();
  if (!instruction) return { ok: false, reason: "missing" };
  if (end) return end[1].trim() === "complete" ? { ok: true, instruction } : { ok: false, reason: "truncated" };
  if (instruction.length >= LEGACY_INSTRUCTION_CAP - 10) return { ok: false, reason: "truncated" };
  return { ok: true, instruction };
}

/** One review's outcome in acceptAll. */
export type AcceptAllItem = { id: string; kind: ReviewKind; title: string } & (
  | { status: "accepted"; commit: string; filesChanged: string[] }
  /** Changed on both sides; untouched, as a single accept leaves it. */
  | { status: "conflict"; conflicts: string[] }
  | { status: "forgotten"; files: string[]; message: string }
  | { status: "error"; message: string }
);

export interface AcceptAllResult {
  results: AcceptAllItem[];
  accepted: number;
  conflicts: number;
  forgotten: number;
  errors: number;
}

export type RedoResult =
  /** The new review waiting for a human; the old one was rejected. */
  | { ok: true; id: string; branch: string; replaced: string }
  | { ok: false; reason: "not_found" }
  /** Refused before anything ran; the old review is kept. */
  | { ok: false; reason: "not_a_proposal" | "no_instruction" | "truncated" | "busy"; message: string }
  /** The re-run failed or had nothing to change; the old review is kept. */
  | { ok: false; reason: "failed" | "nothing_to_change"; message: string }
  | { ok: false; reason: "error"; message: string };

/** Runs an instruction as a new proposal: proposeMutation, bound to a memory. */
export type Proposer = (instruction: string) => Promise<ProposalResult>;

/** Reviews being redone right now (bundle root + id), so a double click runs once. */
const redoing = new Set<string>();

/** Sort key for ids (stamp, then the -n suffix numerically, none = 1): oldest first. */
function idOrder(a: string, b: string): number {
  const parse = (id: string) => {
    const m = /^(\d{8}-\d{6})(?:-(\d+))?$/.exec(id);
    return m ? [m[1], Number(m[2] ?? 1)] as const : ([id, 0] as const);
  };
  const [sa, na] = parse(a);
  const [sb, nb] = parse(b);
  return sa < sb ? -1 : sa > sb ? 1 : na - nb;
}

/** Subject of the commit an undo makes; `dream:` so it is listed (and undoable) like the rest. */
export const UNDO_TITLE_PREFIX = `${DREAM_COMMIT_PREFIX} undo `;

const ID_PATTERN = /^\d{8}-\d{6}(-\d+)?$/;

/** index.md anywhere and the root log.md are generated: rebuilt on accept, never merged. */
function isGenerated(file: string): boolean {
  return file === "log.md" || file === "index.md" || file.endsWith("/index.md");
}

/** Bundle files that count as "what the dream changed" (traces and generated files excluded). */
function isConceptChange(file: string): boolean {
  return !isGenerated(file) && !file.startsWith(".");
}

/**
 * Pending dream reviews of one memory, and what a human can do with them.
 * Needs GIT_AUTOCOMMIT: the review is a git branch.
 */
export class DreamReviews {
  private readonly git: SimpleGit;

  constructor(private readonly kb: KnowledgeBase) {
    this.git = simpleGit(kb.bundle.root);
  }

  /** Pending reviews, newest first. */
  async list(): Promise<DreamReview[]> {
    const out = await this.git.raw([
      "for-each-ref",
      "--sort=-creatordate",
      "--format=%(refname:short)",
      `refs/heads/${DREAM_BRANCH_PREFIX}`,
    ]);
    const branches = out.split("\n").map((s) => s.trim()).filter(Boolean);
    const reviews: DreamReview[] = [];
    for (const branch of branches) {
      const id = branch.slice(DREAM_BRANCH_PREFIX.length);
      if (!ID_PATTERN.test(id)) continue; // someone else's branch; not ours to show
      reviews.push(await this.describe(id));
    }
    return reviews;
  }

  async get(id: string): Promise<DreamReview | null> {
    return (await this.exists(id)) ? this.describe(id) : null;
  }

  /**
   * Unified diff of the review against where it started. Generated files and
   * traces are left out: they are rebuilt on accept and only add noise here.
   */
  async diff(id: string): Promise<string | null> {
    if (!(await this.exists(id))) return null;
    const branch = DREAM_BRANCH_PREFIX + id;
    const base = await this.mergeBase(branch);
    return this.git.raw([
      "diff",
      `${base}..${branch}`,
      "--",
      ".",
      ":(exclude).traces",
      ":(exclude)log.md",
      ":(exclude,glob)**/index.md",
      ":(exclude)index.md",
    ]);
  }

  /**
   * Merge a review into the live bundle, under the write lock. Concept
   * conflicts (the same concept changed on both sides since the dream
   * started) are refused and leave both sides untouched. Generated files are
   * never merged line by line: log.md keeps the live history plus the dream's
   * entries, and every index.md is regenerated.
   */
  async accept(id: string): Promise<AcceptResult> {
    return this.kb.withWriteLock(async () => {
      if (!(await this.exists(id))) return { ok: false, reason: "not_found" } as const;
      const branch = DREAM_BRANCH_PREFIX + id;

      // Stale stat info (a bind mount, a commit made from the host) makes git
      // refuse to merge or even abort ("not uptodate"); refresh first.
      await this.refreshIndex();
      // A merge left in progress (crash, failed abort) must never be
      // concluded by the commit below: it can hold conflict markers.
      if (await this.mergeInProgress()) await this.abortMerge();

      // Anything uncommitted (a hand edit, new traces) is committed first, as
      // the next mutation would: a merge must not overwrite or mix it in.
      await this.git.add(["-A"]);
      if ((await this.git.raw(["status", "--porcelain"])).trim()) {
        await this.git.commit("update: uncommitted changes before accepting a dream review");
      }

      const base = await this.mergeBase(branch);
      const filesChanged = await this.changedConcepts(base, branch);
      const [baseLog, liveLog, dreamLog] = await Promise.all([
        this.show(base, "log.md"),
        this.show("HEAD", "log.md"),
        this.show(branch, "log.md"),
      ]);

      await this.refreshIndex();
      let mergeError = "";
      try {
        await this.git.raw(["merge", "--no-ff", "--no-commit", branch]);
      } catch (err) {
        // Conflicts are expected (log.md always diverges); inspected below.
        mergeError = (err as Error).message;
      }
      if (!(await this.mergeInProgress())) {
        // Nothing to merge, or git refused outright. Either way nothing changed.
        return {
          ok: false,
          reason: "error",
          message: `git could not merge ${branch}${mergeError ? `: ${mergeError.trim()}` : ""}`,
        } as const;
      }

      const unmerged = (await this.git.raw(["diff", "--name-only", "--diff-filter=U"]))
        .split("\n")
        .filter(Boolean);
      const conflicts = unmerged.filter((f) => !isGenerated(f));
      if (conflicts.length > 0) {
        await this.abortMerge();
        return { ok: false, reason: "conflict", conflicts: conflicts.map((f) => "/" + f) } as const;
      }

      // The dream may predate a memory_forget. Its branch is a full copy of the
      // bundle from when it started, so a merge can resurrect derived material.
      const resurrected = await this.resurrected(filesChanged);
      if (resurrected.length > 0) {
        await this.abortMerge();
        return {
          ok: false,
          reason: "forgotten",
          files: resurrected,
          message:
            "Not merged: this dream was made before something was forgotten, and these concepts cite or mention it. " +
            "Reject the review and let the next dream run again.",
        } as const;
      }

      try {
        await this.rebuildGenerated(liveLog, addedLogBullets(baseLog, dreamLog));
        await this.git.add(["-A"]);
        const result = await this.git.commit(
          `${DREAM_COMMIT_PREFIX} accept ${branch} (${filesChanged.length} concept(s))`
        );
        await this.git.raw(["branch", "-D", branch]);
        const commit = result.commit || (await this.git.revparse(["HEAD"])).trim();
        return {
          ok: true,
          commit,
          filesChanged,
          // -m 1: undo the merge relative to the live side.
          revertCommand: `git revert -m 1 --no-edit ${commit}`,
        } as const;
      } catch (err) {
        if (await this.mergeInProgress()) await this.abortMerge();
        return { ok: false, reason: "error", message: (err as Error).message } as const;
      }
    });
  }

  /**
   * Undo one dream commit in the live bundle: an accepted review (a merge,
   * undone relative to the live side) or a commit an apply-mode dream made.
   * Under the write lock, as a new `dream: undo <commit>` commit, so history
   * is kept and the undo can itself be undone. Refused, with nothing changed,
   * when a concept the dream touched was changed again since, or when undoing
   * would bring back forgotten material. Generated files are not reverted
   * line by line: log.md keeps the live history plus an entry for the undo,
   * and every index.md is regenerated.
   */
  async undo(commit: string): Promise<UndoResult> {
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) return { ok: false, reason: "not_found" };
    return this.kb.withWriteLock(async () => {
      const full = (await this.git.raw(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]).catch(() => "")).trim();
      if (!full) return { ok: false, reason: "not_found" } as const;
      // Only commits on the live line itself (the first-parent chain of HEAD:
      // an accepted review's merge, or an apply-mode dream's own commits), not
      // the commits inside a merged review branch, and only the dreamer's.
      const live = new Set((await this.git.raw(["rev-list", "--first-parent", "HEAD"])).split("\n").filter(Boolean));
      const [subject, parents] = (await this.git.raw(["log", "-1", "--format=%s%x00%P", full])).split("\0");
      if (!live.has(full) || !subject.startsWith(DREAM_COMMIT_PREFIX)) return { ok: false, reason: "not_found" } as const;
      const undoneBy = await this.undoneBy(full);
      if (undoneBy) return { ok: false, reason: "already_undone", by: undoneBy } as const;
      // An empty review or proposal changed no concept: nothing to put back.
      const firstParent = parents.trim().split(/\s+/).filter(Boolean)[0];
      const touched = firstParent
        ? (await this.git.raw(["diff", "--name-only", firstParent, full])).split("\n").filter(Boolean)
        : [];
      if (!touched.some(isConceptChange)) return { ok: false, reason: "nothing_to_undo" } as const;

      await this.refreshIndex();
      if (await this.mergeInProgress()) await this.abortMerge();
      // A revert left in progress (crash) must not be concluded below.
      if (await this.revertInProgress()) await this.abortRevert();
      // Anything uncommitted is committed first, as accept does: the revert
      // must not mix it in, and the last-resort reset below must not lose it.
      await this.git.add(["-A"]);
      if ((await this.git.raw(["status", "--porcelain"])).trim()) {
        await this.git.commit("update: uncommitted changes before undoing a dream");
      }
      const liveLog = await this.show("HEAD", "log.md");
      const isMerge = parents.trim().split(/\s+/).filter(Boolean).length > 1;

      let revertError = "";
      try {
        await this.git.raw(["revert", "--no-commit", ...(isMerge ? ["-m", "1"] : []), full]);
      } catch (err) {
        revertError = (err as Error).message; // conflicts are inspected below
      }
      const unmerged = (await this.git.raw(["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
      const conflicts = unmerged.filter((f) => !isGenerated(f)).map((f) => "/" + f);
      if (conflicts.length > 0) {
        await this.abortRevert();
        return { ok: false, reason: "conflict", conflicts } as const;
      }
      if (revertError && !(await this.revertInProgress()) && unmerged.length === 0) {
        await this.abortRevert();
        return { ok: false, reason: "error", message: `git could not undo ${full}: ${revertError.trim()}` } as const;
      }

      try {
        const staged = (await this.git.raw(["diff", "--cached", "--name-only", "HEAD"])).split("\n").filter(Boolean);
        const generated = [...new Set([...staged, ...unmerged])].filter(isGenerated);
        // Generated files go back to the live version; rebuilt below.
        for (const f of generated) {
          const live = await this.show("HEAD", f);
          if (live) {
            await this.git.raw(["checkout", "HEAD", "--", f]);
          } else {
            await this.git.raw(["rm", "-q", "--cached", "--ignore-unmatch", "--", f]);
            await fs.rm(path.join(this.kb.bundle.root, f), { force: true });
          }
        }
        const filesChanged = staged.filter(isConceptChange).map((f) => "/" + f).sort();
        if (filesChanged.length === 0) {
          await this.abortRevert();
          return { ok: false, reason: "nothing_to_undo" } as const;
        }
        const resurrected = await this.resurrected(filesChanged);
        if (resurrected.length > 0) {
          await this.abortRevert();
          return {
            ok: false,
            reason: "forgotten",
            files: resurrected,
            message: "Not undone: undoing this dream would bring back concepts that cite or mention something forgotten since.",
          } as const;
        }
        const short = full.slice(0, 8);
        await this.rebuildGenerated(liveLog, [
          { action: "Update", summary: `Undid dream commit ${short} (${filesChanged.length} concept(s)): ${subject.slice(0, 80)}` },
        ]);
        await this.git.add(["-A"]);
        const result = await this.git.commit(
          `${UNDO_TITLE_PREFIX}${full} (${filesChanged.length} concept(s))`
        );
        const made = result.commit || (await this.git.revparse(["HEAD"])).trim();
        return { ok: true, commit: made, undone: full, filesChanged } as const;
      } catch (err) {
        await this.abortRevert();
        // Rebuilding can leave new index.md / log.md files that reset does not remove.
        await this.git
          .raw(["clean", "-fq", "--", "log.md", "index.md", ":(glob)**/index.md"])
          .catch(() => {});
        return { ok: false, reason: "error", message: (err as Error).message } as const;
      }
    });
  }

  /**
   * The undo commit that currently keeps `full` undone, or "" when it is in
   * effect. Follows the chain: an undo can itself be undone (a redo), and
   * that redo undone again, so `full` is undone when the chain is odd.
   */
  private async undoneBy(full: string): Promise<string> {
    const chain: string[] = [];
    let target = full;
    for (let i = 0; i < 50; i++) {
      const out = await this.git.raw([
        "log",
        "--first-parent",
        "--fixed-strings",
        `--grep=${UNDO_TITLE_PREFIX}${target}`,
        "--format=%H%x09%s",
        "-n20",
      ]);
      const next = out
        .split("\n")
        .map((l) => l.split("\t"))
        .find(([, s]) => s?.startsWith(`${UNDO_TITLE_PREFIX}${target} `) || s === `${UNDO_TITLE_PREFIX}${target}`);
      if (!next) break;
      chain.push(next[0]);
      target = next[0];
    }
    return chain.length % 2 === 1 ? chain[chain.length - 1] : "";
  }

  /**
   * Ids of pending reviews that would bring back forgotten material: they
   * change one of `paths`, or change a concept that cites one of `refs`.
   * memory_forget rejects these, because accepting one later would undo it.
   */
  async touching(paths: Set<string>, refs: Set<string>): Promise<string[]> {
    const ids: string[] = [];
    for (const review of await this.list()) {
      let hit = review.filesChanged.some((f) => paths.has(f));
      for (const f of hit ? [] : review.filesChanged) {
        const raw = await this.show(review.branch, f.slice(1));
        if (!raw) continue;
        if (normalizeSources(parseDoc(raw).frontmatter.sources).some((x) => refs.has(x.ref))) {
          hit = true;
          break;
        }
      }
      if (hit) ids.push(review.id);
    }
    return ids;
  }

  /** Changed concepts (in the merged working tree) that cite or mention a forgotten source. */
  private async resurrected(files: string[]): Promise<string[]> {
    const root = this.kb.bundle.root;
    const bad: string[] = [];
    for (const f of files) {
      let raw: string;
      try {
        raw = await fs.readFile(path.join(root, f.slice(1)), "utf-8");
      } catch {
        continue; // deleted by the dream
      }
      const { frontmatter, body } = parseDoc(raw);
      const refs = normalizeSources(frontmatter.sources).map((x) => x.ref);
      if ((await forgottenRefs(root, refs)).length > 0 || (await forgottenInText(root, body)).length > 0) {
        bad.push(f);
      }
    }
    return bad;
  }

  /**
   * Accept every pending review, oldest first, each through accept() (which
   * takes the write lock itself, so other writes can run between them). One
   * failing never stops the rest: a conflicting review stays untouched, as a
   * single accept leaves it. A later review can conflict with an earlier one
   * merged in the same batch. The set is what is pending when this starts.
   */
  async acceptAll(): Promise<AcceptAllResult> {
    const pending = (await this.list()).sort((a, b) => idOrder(a.id, b.id));
    const results: AcceptAllItem[] = [];
    for (const r of pending) {
      const who = { id: r.id, kind: r.kind, title: r.title };
      let res: AcceptResult;
      try {
        res = await this.accept(r.id);
      } catch (err) {
        res = { ok: false, reason: "error", message: (err as Error).message };
      }
      if (res.ok) results.push({ ...who, status: "accepted", commit: res.commit, filesChanged: res.filesChanged });
      else if (res.reason === "conflict") results.push({ ...who, status: "conflict", conflicts: res.conflicts });
      else if (res.reason === "forgotten") results.push({ ...who, status: "forgotten", files: res.files, message: res.message });
      else if (res.reason === "not_found") results.push({ ...who, status: "error", message: "no longer pending" });
      else results.push({ ...who, status: "error", message: res.message });
    }
    const count = (s: AcceptAllItem["status"]) => results.filter((x) => x.status === s).length;
    return {
      results,
      accepted: count("accepted"),
      conflicts: count("conflict"),
      forgotten: count("forgotten"),
      errors: count("error"),
    };
  }

  /**
   * Run a proposal's stored instruction again, as a new proposal against the
   * current live memory, through `propose` (proposeMutation, the propose
   * path). Nothing is applied: the result is a new review for a human to
   * accept. Only once that new review exists is the old one rejected; a
   * failed run, or one with nothing to change, keeps the old one. Dreams are
   * refused (reject one; the next dream runs against current notes), and so
   * is a proposal whose stored instruction is missing or may be cut.
   */
  async redo(id: string, propose: Proposer): Promise<RedoResult> {
    const review = await this.get(id);
    if (!review) return { ok: false, reason: "not_found" };
    if (review.kind !== "proposal") {
      return {
        ok: false,
        reason: "not_a_proposal",
        message: "Only an agent proposal can be redone. Reject this dream; the next dream runs against your current notes.",
      };
    }
    const body = (await this.git.raw(["log", "-1", "--format=%b", review.branch])).trim();
    const stored = storedInstruction(body);
    if (!stored.ok) {
      return stored.reason === "missing"
        ? { ok: false, reason: "no_instruction", message: "This proposal has no stored instruction to run again. Reject it, or merge it by hand." }
        : {
            ok: false,
            reason: "truncated",
            message:
              "This proposal's stored instruction may be cut short, so running it again could do something different. " +
              "Reject it and ask the agent to propose it again, or merge it by hand.",
          };
    }
    const key = `${this.kb.bundle.root}\0${id}`;
    if (redoing.has(key)) return { ok: false, reason: "busy", message: "This proposal is already being redone." };
    redoing.add(key);
    try {
      let made: ProposalResult;
      try {
        made = await propose(stored.instruction);
      } catch (err) {
        return { ok: false, reason: "error", message: (err as Error).message };
      }
      if (!made.outcome.ok) {
        return { ok: false, reason: "failed", message: `The re-run failed; the old proposal is kept. ${made.outcome.error}` };
      }
      if (!made.review) {
        return {
          ok: false,
          reason: "nothing_to_change",
          message: "Run against your current notes, the instruction changed nothing (it may already be in). The old proposal is kept; reject it if so.",
        };
      }
      await this.reject(id);
      return { ok: true, id: made.review.id, branch: made.review.branch, replaced: id };
    } finally {
      redoing.delete(key);
    }
  }

  /** Discard a review. Returns false when there is no such review. */
  async reject(id: string): Promise<boolean> {
    if (!(await this.exists(id))) return false;
    await this.git.raw(["branch", "-D", DREAM_BRANCH_PREFIX + id]);
    return true;
  }

  private async exists(id: string): Promise<boolean> {
    return ID_PATTERN.test(id) && refExists(this.git, `refs/heads/${DREAM_BRANCH_PREFIX}${id}`);
  }

  private async describe(id: string): Promise<DreamReview> {
    const branch = DREAM_BRANCH_PREFIX + id;
    const [meta, base] = await Promise.all([
      this.git.raw(["log", "-1", "--format=%aI%x00%s%x00%b", branch]),
      this.mergeBase(branch),
    ]);
    const [createdAt, title, body] = meta.split("\0");
    const [filesChanged, since] = await Promise.all([
      this.changedConcepts(base, branch),
      this.git.raw(["rev-list", "--count", `${base}..HEAD`]),
    ]);
    return {
      id,
      branch,
      kind: title.trim().startsWith(PROPOSAL_TITLE_PREFIX) ? "proposal" : "dream",
      createdAt: createdAt.trim(),
      title: title.trim(),
      summary: (body ?? "").trim(),
      filesChanged,
      base,
      liveCommitsSince: Number(since.trim()) || 0,
    };
  }

  private async mergeBase(branch: string): Promise<string> {
    return (await this.git.raw(["merge-base", "HEAD", branch])).trim();
  }

  private async changedConcepts(base: string, branch: string): Promise<string[]> {
    const out = await this.git.raw(["diff", "--name-only", `${base}..${branch}`]);
    return out
      .split("\n")
      .filter(Boolean)
      .filter(isConceptChange)
      .map((f) => "/" + f)
      .sort();
  }

  private async show(rev: string, file: string): Promise<string> {
    try {
      return await this.git.raw(["show", `${rev}:${file}`]);
    } catch {
      return ""; // file absent at that revision
    }
  }

  private mergeInProgress(): Promise<boolean> {
    return refExists(this.git, "MERGE_HEAD");
  }

  private revertInProgress(): Promise<boolean> {
    return refExists(this.git, "REVERT_HEAD");
  }

  /**
   * Drop a revert in progress, or a staged one (--no-commit leaves no
   * REVERT_HEAD when it applied cleanly). Everything live was committed
   * before the revert started, so going back to HEAD loses nothing.
   */
  private async abortRevert(): Promise<void> {
    await this.refreshIndex();
    if (await this.revertInProgress()) await this.git.raw(["revert", "--abort"]).catch(() => {});
    const dirty = (await this.git.raw(["status", "--porcelain", "--untracked-files=no"]).catch(() => "")).trim();
    if (dirty || (await this.revertInProgress())) {
      await this.git.raw(["reset", "-q", "--hard", "HEAD"]).catch(() => {});
    }
  }

  private async refreshIndex(): Promise<void> {
    await this.git.raw(["update-index", "-q", "--refresh"]).catch(() => {});
  }

  /**
   * Undo an in-progress merge, escalating until it is gone. `reset --hard
   * HEAD` is safe as the last resort: accept commits everything live before
   * it merges, so HEAD is exactly the pre-merge state. Throws if a merge is
   * somehow still in progress, because the next commit would conclude it.
   */
  private async abortMerge(): Promise<void> {
    await this.refreshIndex();
    for (const args of [["merge", "--abort"], ["reset", "--merge"], ["reset", "--hard", "HEAD"]]) {
      await this.git.raw(args).catch(() => {});
      if (!(await this.mergeInProgress())) return;
    }
    throw new Error("could not abort an in-progress merge in the bundle; resolve it by hand before writing again");
  }

  /** log.md: the live log plus the dream's new entries. index.md: regenerated everywhere. */
  private async rebuildGenerated(liveLog: string, dreamBullets: Bullet[]): Promise<void> {
    const bundle = this.kb.bundle;
    const logPath = path.join(bundle.root, "log.md");
    if (liveLog) await fs.writeFile(logPath, liveLog, "utf-8");
    else await fs.rm(logPath, { force: true });
    // appendLog puts each new bullet on top, so add oldest first.
    for (const b of [...dreamBullets].reverse()) await appendLog(bundle, b.action, b.summary);

    await pruneEmptyDirs(bundle);
    const dirs: string[] = [];
    const walk = async (abs: string) => {
      dirs.push(abs);
      for (const e of await fs.readdir(abs, { withFileTypes: true })) {
        if (e.isDirectory() && !e.name.startsWith(".")) await walk(path.join(abs, e.name));
      }
    };
    await walk(bundle.root);
    for (const d of dirs) await regenerateIndex(bundle, bundle.toBundlePath(d));
  }
}

interface Bullet {
  action: LogAction;
  summary: string;
}

/** Log bullets present on the dream side but not at the base, newest first (log order). */
export function addedLogBullets(baseLog: string, dreamLog: string): Bullet[] {
  const seen = new Set(baseLog.split("\n").map((l) => l.trim()));
  const out: Bullet[] = [];
  for (const line of dreamLog.split("\n")) {
    const t = line.trim();
    if (seen.has(t)) continue;
    const m = t.match(/^\* \*\*(Creation|Update|Deletion)\*\*: (.*)$/);
    if (m) out.push({ action: m[1] as LogAction, summary: m[2] });
  }
  return out;
}

export interface WorktreeOutcome {
  /** Keep the run's commits as a review branch. */
  keep: boolean;
  /** Review commit subject (prefixed) and body. */
  title: string;
  body: string;
}

/**
 * Run `work` against a throwaway worktree of the live bundle, detached at its
 * current commit. When `work` asks to keep the result, a review commit is
 * added and the result becomes branch dream/<id>; otherwise nothing remains.
 * The branch is created only at the end, so a crash mid-run leaves no
 * half-done review, just a stale worktree that the next run prunes.
 */
export async function runInDreamWorktree(
  kb: KnowledgeBase,
  work: (worktreeKb: KnowledgeBase) => Promise<WorktreeOutcome>
): Promise<{ branch: string | null }> {
  const git = simpleGit(kb.bundle.root);
  await git.raw(["worktree", "prune"]);
  // The worktree is made from HEAD, so the dream must not miss live changes
  // that were never committed (a hand edit, a freshly initialized bundle).
  await kb.commitPending("snapshot before a review dream");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thelibrary-dream-"));
  const wt = path.join(tmp, "bundle");
  await git.raw(["worktree", "add", "--detach", wt, "HEAD"]);
  const tracesBefore = new Set(await fs.readdir(path.join(wt, ".traces")).catch(() => [] as string[]));
  let branch: string | null = null;
  try {
    const outcome = await work(new KnowledgeBase(wt, { gitAutocommit: true }));
    if (outcome.keep) {
      const wgit = simpleGit(wt);
      await wgit.raw(["commit", "--allow-empty", "-m", outcome.title, "-m", outcome.body]);
      const head = (await wgit.revparse(["HEAD"])).trim();
      branch = await createFreeBranch(git, head);
    }
  } finally {
    // The run's trace was written in the worktree; keep it with the live
    // traces so the run stays visible whether or not it is accepted. Only
    // traces the run created: an older one may have been forgotten since.
    await copyNewTraces(wt, kb.bundle.root, tracesBefore).catch(() => {});
    await git.raw(["worktree", "remove", "--force", wt]).catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  return { branch };
}

/**
 * Create dream/<timestamp>[-n] at `head` and return its name. Proposals can
 * finish in the same second, so a name taken between the check and the
 * create is not an error: try the next suffix.
 */
async function createFreeBranch(git: SimpleGit, head: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  for (let n = 1; n <= 100; n++) {
    const name = `${DREAM_BRANCH_PREFIX}${stamp}${n === 1 ? "" : `-${n}`}`;
    if (await refExists(git, `refs/heads/${name}`)) continue;
    try {
      await git.raw(["branch", name, head]);
      return name;
    } catch (err) {
      if (await refExists(git, `refs/heads/${name}`)) continue; // lost the race
      throw err;
    }
  }
  throw new Error("could not find a free review branch name");
}

/**
 * By output, not exit code: simple-git does not reject when git exits
 * nonzero without stderr, which is exactly what `rev-parse --quiet` does for
 * a missing ref.
 */
async function refExists(git: SimpleGit, ref: string): Promise<boolean> {
  const out = await git.raw(["rev-parse", "--verify", "--quiet", ref]).catch(() => "");
  return out.trim() !== "";
}

async function copyNewTraces(fromRoot: string, toRoot: string, skip: Set<string>): Promise<void> {
  const from = path.join(fromRoot, ".traces");
  const to = path.join(toRoot, ".traces");
  let names: string[];
  try {
    names = await fs.readdir(from);
  } catch {
    return;
  }
  await fs.mkdir(to, { recursive: true });
  for (const name of names.filter((n) => !skip.has(n))) {
    await fs.copyFile(path.join(from, name), path.join(to, name), fs.constants.COPYFILE_EXCL).catch(() => {});
  }
}
