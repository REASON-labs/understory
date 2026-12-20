import { spawn } from "node:child_process";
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
  /**
   * A proposal made by redo: the id of the proposal it redoes. That original
   * is no longer pending; it is kept at refs/thelibrary/replaced/<id>.
   */
  redoOf?: string;
  /** With redoOf: the first original of the redo chain (redoOf itself unless that was a redo too). */
  redoRoot?: string;
  /**
   * Set by list() with redoOf: the original is still a pending review (the
   * redo was cut short before archiving it), not archived.
   */
  redoOfPending?: boolean;
  /**
   * The review's tip commit. Pass it back to accept/reject/redo/acceptAll so
   * they act only on the review that was shown (an id can be reused once a
   * review is gone).
   */
  sha: string;
  /**
   * Set by list(): a pending proposal whose redo chain (Redo-Of or Redo-Root) names this one (a restored
   * original, or a redo cut short by a crash). This one cannot be accepted or
   * redone while that one is pending: check it, then reject this.
   */
  replacedBy?: string;
  /** replacedBy is a redo already merged into the live memory (its commit): reject this. */
  replacedMerged?: boolean;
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
  /** A redo of this proposal is running; nothing was merged. Try again once it finishes. */
  | { ok: false; reason: "busy"; message: string }
  /** A pending review redoes this one; merging both would land the instruction twice. */
  | { ok: false; reason: "replaced"; by: string; message: string }
  /** The review's tip is not the commit the caller saw (another review now has this id); nothing was merged. */
  | { ok: false; reason: "changed"; message: string }
  /**
   * The review was already merged (a crash after the merge commit, before its
   * branch was deleted); the leftover branch was removed, nothing merged again.
   */
  | { ok: false; reason: "already_merged"; message: string }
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

/**
 * The machine-read tail of a proposal body written since redo, after the
 * readable copy of the instruction:
 *
 *     Redo-Of: <id>                 (only on a proposal made by redo)
 *     Redo-Root: <id>               (with Redo-Of: the first original of the chain)
 *     Instruction-Base64: <exact instruction, base64>
 *     Instruction-End: complete | cut, kept N of M chars
 *
 * Anchored at the end of the body, so neither the summary nor the readable
 * copy can be mistaken for it, and base64 is untouched by the whitespace
 * cleanup git applies to commit messages.
 */
const TAIL =
  /\n\n(?:Redo-Of: (\S+)\n(?:Redo-Root: (\S+)\n)?)?Instruction-Base64: ([A-Za-z0-9+/=]*)\nInstruction-End: ([^\n]*)\s*$/;

/**
 * Body of a proposal's review commit: the run's summary, a readable copy of
 * the instruction it ran (for people), then the tail above (for redo). The
 * instruction is kept up to INSTRUCTION_CAP chars; a cut is recorded.
 */
export function proposalBody(summary: string, instruction: string, redoOf?: string, redoRoot?: string): string {
  const full = instruction.trim();
  const kept = full.slice(0, INSTRUCTION_CAP);
  const end = kept.length === full.length ? "complete" : `cut, kept ${kept.length} of ${full.length} chars`;
  const lead = redoOf ? `Redo of proposal ${redoOf} on current notes.\n\n` : "";
  const links = redoOf ? `Redo-Of: ${redoOf}\nRedo-Root: ${redoRoot || redoOf}\n` : "";
  const tail = `${links}Instruction-Base64: ${Buffer.from(kept, "utf-8").toString("base64")}\nInstruction-End: ${end}`;
  return `${lead}${summary.trim()}\n\nInstruction:\n${kept}\n\n${tail}`;
}

const squash = (t: string) => t.replace(/\s+/g, " ").trim();

/**
 * The machine-read tail of a proposal body, only when proposalBody wrote it:
 * the readable copy just before it must be the same instruction as the base64
 * copy (compared with whitespace squashed, since git cleans whitespace). A
 * legacy body whose instruction text merely contains tail-like lines fails
 * that check and stays legacy (readable copy only).
 */
function proposalTail(
  body: string
): { index: number; redoOf?: string; redoRoot?: string; instruction: string; complete: boolean } | null {
  const m = TAIL.exec(body);
  if (!m) return null;
  const instruction = Buffer.from(m[3], "base64").toString("utf-8");
  if (!squash(body.slice(0, m.index)).endsWith(squash(`Instruction:\n${instruction}`))) return null;
  // A missing Redo-Root means the redo's original is the root.
  return { index: m.index, redoOf: m[1], redoRoot: m[1] ? m[2] ?? m[1] : undefined, instruction, complete: m[4].trim() === "complete" };
}

/**
 * The redo links of a tail-shaped block at the end of `body`, verified or
 * not (an altered readable copy, a cleanup that dropped comment lines). For
 * the family rule only: a false link can only block a proposal, never let
 * one land twice. Redo and the displayed redoOf use proposalTail.
 */
function familyLinks(body: string): { redoOf?: string; redoRoot?: string } | null {
  const verified = proposalTail(body);
  if (verified) return verified;
  const m = TAIL.exec(body);
  return m?.[1] ? { redoOf: m[1], redoRoot: m[2] ?? m[1] } : null;
}

/**
 * A proposal's family: the first original of its redo chain (Redo-Root), or
 * its own id when it is not a redo. Every proposal of one family runs the
 * same instruction, so at most one of them may ever land.
 */
function familyOf(id: string, t: { redoOf?: string; redoRoot?: string } | null | undefined): string {
  return t?.redoOf ? t.redoRoot ?? t.redoOf : id;
}

/** Whether pending proposal `a` is newer than `b` (see Families): author time, then id, then sha. */
function newer(a: { id: string; at: number; sha: string }, b: { id: string; at: number; sha: string }): boolean {
  if (a.at !== b.at) return a.at > b.at;
  const byId = idOrder(a.id, b.id);
  return byId !== 0 ? byId > 0 : a.sha > b.sha;
}

/**
 * Why a pending proposal may not be accepted or redone, by family: a
 * proposal of its family was already merged (`by` = that merge's commit), or
 * a newer pending one stands in for it (`by` = its id). Null when it may.
 */
function blockedBy(
  id: string,
  f: { family: Map<string, string>; newest: Map<string, string>; merged: Map<string, string> }
): { by: string; merged: boolean } | null {
  const fam = f.family.get(id);
  if (fam === undefined) return null; // a dream, or not pending
  const landed = f.merged.get(fam);
  if (landed) return { by: landed.slice(0, 8), merged: true };
  const newest = f.newest.get(fam);
  return newest && newest !== id ? { by: newest, merged: false } : null;
}

/**
 * A proposal's review body without the machine-read tail (what people read),
 * and the redo link in it. Only for proposal bodies; a dream's body is
 * returned as it is.
 */
export function splitProposalTail(body: string): { text: string; redoOf?: string; redoRoot?: string } {
  const t = proposalTail(body);
  return t
    ? { text: body.slice(0, t.index).trim(), ...(t.redoOf ? { redoOf: t.redoOf, redoRoot: t.redoRoot } : {}) }
    : { text: body.trim() };
}

/**
 * Bodies from before redo have no tail. They were cut at 2000 chars, and git
 * strips trailing whitespace per line and collapses blank-line runs, so a cut
 * one can read back far shorter than 2000 (one cut at 2000 read back as
 * 1943). Any legacy instruction at least this long may have been cut.
 */
export const LEGACY_MAY_BE_CUT = 1500;

export type StoredInstruction =
  | { ok: true; instruction: string }
  | { ok: false; reason: "missing" | "truncated" };

/**
 * The instruction stored in a proposal's review body (see proposalBody).
 * Since redo: the exact copy in the tail. Before: the text after the first
 * "Instruction:" heading, which a quoting summary could confuse, and which
 * is refused as possibly cut from LEGACY_MAY_BE_CUT chars on.
 */
export function storedInstruction(body: string): StoredInstruction {
  const tail = proposalTail(body);
  if (tail) {
    if (!tail.complete) return { ok: false, reason: "truncated" };
    return tail.instruction ? { ok: true, instruction: tail.instruction } : { ok: false, reason: "missing" };
  }
  // A tail-shaped block that does not verify (an altered readable copy, a
  // cleanup that dropped comment lines, or tail-like text): refuse, never
  // read it as legacy text.
  if (TAIL.test(body)) return { ok: false, reason: "truncated" };
  const head = /(^|\n\n)Instruction:\n/.exec(body);
  if (!head) return { ok: false, reason: "missing" };
  const instruction = body.slice(head.index + head[0].length).trim();
  if (!instruction) return { ok: false, reason: "missing" };
  if (instruction.length >= LEGACY_MAY_BE_CUT) return { ok: false, reason: "truncated" };
  return { ok: true, instruction };
}

/** One review's outcome in acceptAll. */
export type AcceptAllItem = { id: string; kind?: ReviewKind; title?: string } & (
  | { status: "accepted"; commit: string; filesChanged: string[] }
  /** Not attempted: no longer pending, replaced by a redo, or being redone. */
  | { status: "skipped"; message: string }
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
  skipped: number;
  errors: number;
}

export type RedoResult =
  /**
   * The new review waiting for a human. The original is no longer pending:
   * it was archived at `archived` (refs/thelibrary/replaced/<id>).
   */
  | { ok: true; id: string; branch: string; redoOf: string; archived: string; landed?: undefined }
  /** The redo was already accepted before its final step (and the original is gone): nothing left to do. */
  | { ok: true; id: string; branch: string; redoOf: string; archived?: undefined; landed: true }
  | { ok: false; reason: "not_found" }
  /** Refused before anything ran. */
  | {
      ok: false;
      reason:
        | "not_a_proposal"
        | "no_instruction"
        | "truncated"
        | "busy"
        | "already_redone"
        | "original_pending"
        | "changed"
        | "already_merged"
        | "forgotten"
        | "not_editable"
        | "too_long";
      message: string;
    }
  /**
   * The original was accepted or rejected while the redo ran, so the new
   * review would have repeated it; it was discarded.
   */
  | { ok: false; reason: "obsolete"; message: string }
  /** The re-run failed or had nothing to change; the old review is kept. */
  | { ok: false; reason: "failed" | "nothing_to_change"; message: string }
  | { ok: false; reason: "error"; message: string };

/**
 * Runs an instruction as a new proposal: proposeMutation bound to a memory,
 * passing `redoOf` on (proposeMutation's options.redoOf) so the new review
 * records which proposal it redoes.
 */
export type Proposer = (instruction: string, redoOf: string, redoRoot: string) => Promise<ProposalResult>;

/**
 * Proposals by family (see familyOf), from the commits themselves, so it
 * holds whatever happened to the branches since (restores, crashes):
 * - merged: family -> a commit in the live history that merged a proposal of
 *   it. Then no other proposal of that family may land or be redone.
 * - newest: family -> its newest pending proposal, the only one that may be
 *   accepted or redone. Newest by the review commit's author time (a redo is
 *   always made after the proposal it redoes, and restoring or a crash keeps
 *   the commit, so its time), then by id (stamp, then -n), then by sha.
 * - family: pending proposal id -> its family.
 */
interface Families {
  family: Map<string, string>;
  newest: Map<string, string>;
  merged: Map<string, string>;
}

/** Where redo keeps the proposals it replaced: refs/thelibrary/replaced/<id>. Not listed as reviews. */
export const REPLACED_REF_PREFIX = "refs/thelibrary/replaced/";

/** An original a redo replaced, kept at its ref (read-only; restorable by hand). */
export interface ReplacedProposal {
  id: string;
  ref: string;
  /** When the original proposal was made. */
  createdAt: string;
  title: string;
}

/**
 * Reviews being redone right now (bundle root + id). Set synchronously as
 * redo() starts; accept() refuses these under the write lock.
 */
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
      // Full names: :short becomes heads/dream/<id> when a tag shares the name.
      "--format=%(refname)",
      `refs/heads/${DREAM_BRANCH_PREFIX}`,
    ]);
    const branches = out.split("\n").map((s) => s.trim()).filter(Boolean);
    const reviews: DreamReview[] = [];
    for (const ref of branches) {
      const id = ref.slice(`refs/heads/${DREAM_BRANCH_PREFIX}`.length);
      if (!ID_PATTERN.test(id)) continue; // someone else's branch; not ours to show
      const review = await this.describe(id);
      // Already merged (a crash before its branch was deleted): not pending.
      // Accept, redo or reject removes the leftover branch.
      if (review.base === review.sha) continue;
      reviews.push(review);
    }
    const pendingIds = new Set(reviews.map((r) => r.id));
    for (const r of reviews) if (r.redoOf) r.redoOfPending = pendingIds.has(r.redoOf);
    // One instruction lands at most once: by family (see Families).
    const families = await this.families();
    for (const r of reviews) {
      const block = blockedBy(r.id, families);
      if (block?.merged) Object.assign(r, { replacedBy: block.by, replacedMerged: true });
      else if (block) r.replacedBy = block.by;
    }
    return reviews;
  }

  /**
   * Pending and merged proposals by family (see Families). A few git calls
   * (the branch list, one log of their tips, two greps of the live history
   * and one log of the merged tips), whatever the number of reviews. Records
   * are split on NUL, which no commit message holds.
   */
  private async families(): Promise<Families> {
    const family = new Map<string, string>();
    const newest = new Map<string, string>();
    const merged = new Map<string, string>();
    const records = (out: string) =>
      out
        .split("\0")
        .map((rec) => rec.replace(/^\n+/, "").split("\n"))
        .filter((lines) => lines[0]?.trim());
    const isProposal = (subject: string | undefined) => !!subject?.trim().startsWith(PROPOSAL_TITLE_PREFIX);

    const refs = await this.git.raw([
      "for-each-ref",
      "--format=%(objectname) %(refname)",
      // Not a merged leftover (a crash before its branch was deleted): not pending.
      "--no-merged=HEAD",
      `refs/heads/${DREAM_BRANCH_PREFIX}`,
    ]);
    const idsBySha = new Map<string, string[]>();
    for (const line of refs.split("\n").map((x) => x.trim()).filter(Boolean)) {
      const [sha, ref] = line.split(" ");
      const id = ref.slice(`refs/heads/${DREAM_BRANCH_PREFIX}`.length);
      if (ID_PATTERN.test(id)) idsBySha.set(sha, [...(idsBySha.get(sha) ?? []), id]);
    }
    if (idsBySha.size > 0) {
      const tips = await this.git.raw(["log", "--no-walk=unsorted", "-z", "--format=%H%n%at%n%s%n%B", ...idsBySha.keys()]);
      const best = new Map<string, { id: string; at: number; sha: string }>();
      for (const [hash, at, subject, ...rest] of records(tips)) {
        if (!isProposal(subject)) continue;
        const sha = hash.trim();
        const tail = familyLinks(rest.join("\n").trim());
        for (const id of idsBySha.get(sha) ?? []) {
          const fam = familyOf(id, tail);
          family.set(id, fam);
          const me = { id, at: Number(at) || 0, sha };
          const cur = best.get(fam);
          if (!cur || newer(me, cur)) best.set(fam, me);
        }
      }
      for (const [fam, b] of best) newest.set(fam, b.id);
    }

    // Merged: any redo commit in the live history (accept merges with
    // --no-ff, so it stays reachable, however it was merged)...
    const redos = await this.git
      .raw(["log", "HEAD", "-z", "-E", "--grep=^Redo-(Of|Root): ", "--format=%H%n%s%n%B"])
      .catch(() => "");
    for (const [hash, subject, ...rest] of records(redos)) {
      if (!isProposal(subject)) continue;
      const tail = familyLinks(rest.join("\n").trim());
      if (tail?.redoOf) {
        const fam = familyOf("", tail);
        if (!merged.has(fam)) merged.set(fam, hash.trim());
      }
    }
    // ...and any proposal accept merged (its merge commit names the branch,
    // so an original, which records no id of its own, counts too).
    const merges = await this.git
      .raw(["log", "HEAD", "--merges", "-z", "-E", `--grep=^${DREAM_COMMIT_PREFIX} accept ${DREAM_BRANCH_PREFIX}`, "--format=%H%n%P%n%s"])
      .catch(() => "");
    const byTip = new Map<string, { merge: string; id: string }>();
    for (const [hash, parents, subject] of records(merges)) {
      const m = new RegExp(`^${DREAM_COMMIT_PREFIX} accept ${DREAM_BRANCH_PREFIX}(\\S+) \\(`).exec(subject?.trim() ?? "");
      const tip = parents?.trim().split(" ")[1];
      if (m && tip && !byTip.has(tip)) byTip.set(tip, { merge: hash.trim(), id: m[1] });
    }
    if (byTip.size > 0) {
      const tips = await this.git.raw(["log", "--no-walk=unsorted", "-z", "--format=%H%n%s%n%B", ...byTip.keys()]).catch(() => "");
      for (const [hash, subject, ...rest] of records(tips)) {
        const hit = byTip.get(hash.trim());
        if (!hit || !isProposal(subject)) continue;
        const fam = familyOf(hit.id, familyLinks(rest.join("\n").trim()));
        if (!merged.has(fam)) merged.set(fam, hit.merge);
      }
    }
    return { family, newest, merged };
  }

  /** The review's tip commit, or "" when there is no such branch. */
  private async tip(id: string): Promise<string> {
    return (await this.git.raw(["rev-parse", "--verify", "--quiet", `refs/heads/${DREAM_BRANCH_PREFIX}${id}`]).catch(() => "")).trim();
  }

  /**
   * Checks every review action makes under the write lock before anything
   * else: the tip is the one the caller saw, and the review was not already
   * merged. A merged leftover branch (a crash between the merge commit and
   * the branch deletion) is deleted here, only if it is still at that tip.
   * By output, not exit code: `merge-base --is-ancestor` reports by exit code
   * alone, which simple-git does not reject on.
   */
  private async settled(
    id: string,
    expectedSha?: string
  ): Promise<{ reason: "changed" | "already_merged"; message: string } | null> {
    const tip = await this.tip(id);
    if (!tip) return null; // not_found is the caller's to report
    if (expectedSha && tip !== expectedSha) {
      return {
        reason: "changed",
        message: `Review ${id} is not the one you saw (now at ${tip.slice(0, 8)}, you saw ${expectedSha.slice(0, 8)}). Nothing was done; reload the list.`,
      };
    }
    const base = (await this.git.raw(["merge-base", "HEAD", tip]).catch(() => "")).trim();
    if (base === tip) {
      await this.git.raw(["update-ref", "-d", `refs/heads/${DREAM_BRANCH_PREFIX}${id}`, tip]);
      return {
        reason: "already_merged",
        message: `Review ${id} was already merged into your memory; its leftover branch was removed and nothing was merged again.`,
      };
    }
    return null;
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
    // Full ref names throughout: a tag named dream/<id> would win over the branch.
    const branch = `refs/heads/${DREAM_BRANCH_PREFIX}${id}`;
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
  async accept(id: string, expectedSha?: string): Promise<AcceptResult> {
    return this.kb.withWriteLock(async () => {
      // Checked under the lock: redo() archives the original under it too.
      if (redoing.has(this.redoKey(id))) {
        return { ok: false, reason: "busy", message: "A redo of this proposal is running; try again once it finishes." } as const;
      }
      if (!(await this.exists(id))) return { ok: false, reason: "not_found" } as const;
      const settled = await this.settled(id, expectedSha);
      if (settled) return { ok: false, ...settled } as const;
      const block = blockedBy(id, await this.families());
      if (block && !block.merged) {
        return {
          ok: false,
          reason: "replaced",
          by: block.by,
          message: `Not merged: proposal ${block.by} is a newer redo of the same instruction and is pending, so merging both would apply it twice. Check ${block.by}, then reject this one.`,
        } as const;
      }
      if (block) {
        return {
          ok: false,
          reason: "replaced",
          by: block.by,
          message: `Not merged: a redo of this instruction (commit ${block.by}) was already accepted, so merging this too would apply it twice. Reject this one.`,
        } as const;
      }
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

      const rev = `refs/heads/${branch}`;
      const base = await this.mergeBase(rev);
      const filesChanged = await this.changedConcepts(base, rev);
      const [baseLog, liveLog, dreamLog] = await Promise.all([
        this.show(base, "log.md"),
        this.show("HEAD", "log.md"),
        this.show(rev, "log.md"),
      ]);

      await this.refreshIndex();
      let mergeError = "";
      try {
        await this.git.raw(["merge", "--no-ff", "--no-commit", rev]);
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
        const commit = result.commit || (await this.git.revparse(["HEAD"])).trim();
        // Merged: report it as merged even if the branch cannot be deleted
        // now. The leftover is then not listed, and settled() removes it.
        await this.git.raw(["branch", "-D", branch]).catch(() => {});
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
      if (await this.revTouches(`refs/heads/${review.branch}`, review.filesChanged, paths, refs)) ids.push(review.id);
    }
    return ids;
  }

  /**
   * Ids of archived originals (refs/thelibrary/replaced/*) that would bring
   * back forgotten material if restored and accepted; the same test as
   * touching(). memory_forget deletes these refs.
   */
  async touchingReplaced(paths: Set<string>, refs: Set<string>): Promise<string[]> {
    const ids: string[] = [];
    for (const r of await this.replaced()) {
      const base = (await this.git.raw(["merge-base", "HEAD", r.ref]).catch(() => "")).trim();
      const files = base ? await this.changedConcepts(base, r.ref) : [];
      if (await this.revTouches(r.ref, files, paths, refs)) ids.push(r.id);
    }
    return ids;
  }

  /** Delete an archived original. Returns false when there is none. */
  async dropReplaced(id: string): Promise<boolean> {
    if (!ID_PATTERN.test(id) || !(await refExists(this.git, REPLACED_REF_PREFIX + id))) return false;
    await this.git.raw(["update-ref", "-d", REPLACED_REF_PREFIX + id]);
    return true;
  }

  /** Whether `rev` changes one of `paths`, or changes a concept that cites one of `refs`. */
  private async revTouches(rev: string, files: string[], paths: Set<string>, refs: Set<string>): Promise<boolean> {
    if (files.some((f) => paths.has(f))) return true;
    for (const f of files) {
      const raw = await this.show(rev, f.slice(1));
      if (!raw) continue;
      if (normalizeSources(parseDoc(raw).frontmatter.sources).some((x) => refs.has(x.ref))) return true;
    }
    return false;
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
   * Merge all: accept the reviews named in `ids` (the ones a human saw),
   * oldest first, each through accept() (which takes the write lock itself,
   * so other writes can run between them). One failing never stops the rest:
   * a conflicting review stays untouched, as a single accept leaves it. Ids no
   * longer pending and proposals being redone are skipped. A later review can conflict with an earlier one
   * merged in the same batch.
   */
  async acceptAll(ids: string[], expectedShas: Record<string, string> = {}): Promise<AcceptAllResult> {
    const pending = new Map((await this.list()).map((r) => [r.id, r]));
    const wanted = [...new Set(ids)].sort(idOrder);
    const results: AcceptAllItem[] = [];
    /** Families (see familyOf) this batch merged a proposal of: no other of them after it. */
    const landedFamily = new Map<string, string>();
    for (const id of wanted) {
      const r = pending.get(id);
      if (!r) {
        results.push({ id, status: "skipped", message: "no longer pending" });
        continue;
      }
      const who = { id, kind: r.kind, title: r.title };
      const fam = r.kind === "proposal" ? familyOf(r.id, r) : undefined;
      const redoneBy = fam === undefined ? undefined : landedFamily.get(fam);
      if (redoneBy) {
        results.push({ ...who, status: "skipped", message: `${redoneBy}, of the same instruction, was merged in this batch; reject this` });
        continue;
      }
      let res: AcceptResult;
      try {
        res = await this.accept(id, Object.hasOwn(expectedShas, id) ? expectedShas[id] : undefined);
      } catch (err) {
        res = { ok: false, reason: "error", message: (err as Error).message };
      }
      if (res.ok) {
        results.push({ ...who, status: "accepted", commit: res.commit, filesChanged: res.filesChanged });
        if (fam !== undefined) landedFamily.set(fam, id);
      }
      else if (res.reason === "conflict") results.push({ ...who, status: "conflict", conflicts: res.conflicts });
      else if (res.reason === "forgotten") results.push({ ...who, status: "forgotten", files: res.files, message: res.message });
      else if (res.reason === "not_found") results.push({ ...who, status: "skipped", message: "no longer pending" });
      else if (res.reason === "busy" || res.reason === "replaced" || res.reason === "changed" || res.reason === "already_merged")
        results.push({ ...who, status: "skipped", message: res.message });
      else results.push({ ...who, status: "error", message: res.message });
    }
    const count = (s: AcceptAllItem["status"]) => results.filter((x) => x.status === s).length;
    return {
      results,
      accepted: count("accepted"),
      conflicts: count("conflict"),
      forgotten: count("forgotten"),
      skipped: count("skipped"),
      errors: count("error"),
    };
  }

  /**
   * Run a proposal's stored instruction again, as a new proposal against the
   * current live memory, through `propose` (proposeMutation, the propose
   * path). Nothing is applied: the result is a new review (marked redoOf) for
   * a human to accept. Never leaves two pending reviews for one instruction:
   *
   * 1. Marked as redoing at once (synchronously), so accept() refuses it; then,
   *    under the write lock, it must be a pending proposal with a stored
   *    instruction that is whole.
   * 2. The agent runs outside the lock (a worktree; the live memory is untouched).
   * 3. Under the write lock again: if the original is still pending it is
   *    archived (its branch moves to refs/thelibrary/replaced/<id>, so it is
   *    no longer listed but can be restored by hand). If it was accepted or
   *    rejected meanwhile, the new review is discarded as obsolete.
   *
   * A failed run, or one that changes nothing, leaves the original pending.
   * Dreams are refused (reject one; the next dream runs against current notes).
   *
   * Edit and redo: `edited` replaces the stored instruction, only for a
   * proposal whose stored one cannot be run as it is (possibly cut, or
   * missing). A whole stored instruction is always run as it is
   * (not_editable), so a normal redo stays exactly reproducible. The edited
   * text is checked like a stored one (forgotten sources), must be non-empty
   * and at most INSTRUCTION_CAP chars (so the new proposal stores it whole),
   * and everything else (family rule, sha check, archive) is unchanged.
   */
  async redo(id: string, propose: Proposer, expectedSha?: string, edited?: string): Promise<RedoResult> {
    const key = this.redoKey(id);
    if (redoing.has(key)) return { ok: false, reason: "busy", message: "This proposal is already being redone." };
    redoing.add(key);
    try {
      const checked = await this.kb.withWriteLock(async (): Promise<RedoResult | { ok: "run"; instruction: string; sha: string; root: string }> => {
        if (!(await this.exists(id))) return { ok: false, reason: "not_found" };
        const settled = await this.settled(id, expectedSha);
        if (settled) return { ok: false, ...settled };
        const review = await this.get(id);
        if (!review) return { ok: false, reason: "not_found" };
        if (review.kind !== "proposal") {
          return {
            ok: false,
            reason: "not_a_proposal",
            message: "Only an agent proposal can be redone. Reject this dream; the next dream runs against your current notes.",
          };
        }
        const block = blockedBy(id, await this.families());
        if (block && !block.merged) {
          return {
            ok: false,
            reason: "already_redone",
            message: `Proposal ${block.by} is a newer redo of the same instruction and is pending. Check it, then reject this one.`,
          };
        }
        if (block) {
          return {
            ok: false,
            reason: "already_redone",
            message: `A redo of this instruction (commit ${block.by}) was already accepted. Reject this one.`,
          };
        }
        const body = (await this.git.raw(["log", "-1", "--format=%b", `refs/heads/${review.branch}`])).trim();
        // A redo whose own original is still pending (a crash before it was
        // archived): settle that one first, or the chain would fork.
        // familyLinks, not proposalTail: Edit and redo runs bodies whose tail
        // does not verify, and their links must still set the new redo's root.
        const own = familyLinks(body);
        if (own?.redoOf && (await this.pendingReview(own.redoOf))) {
          return {
            ok: false,
            reason: "original_pending",
            message: `Its original ${own.redoOf} is still pending. Reject the original first (or accept this one), then redo.`,
          };
        }
        const fromStore = storedInstruction(body);
        if (edited !== undefined && fromStore.ok) {
          return {
            ok: false,
            reason: "not_editable",
            message: "This proposal's instruction is stored whole, so it is redone exactly as it is; an edited instruction is only taken when the stored one may be cut or is missing.",
          };
        }
        if (edited !== undefined && !edited.trim()) {
          return { ok: false, reason: "no_instruction", message: "The edited instruction is empty. Write the instruction to run, or reject this proposal." };
        }
        if (edited !== undefined && edited.trim().length > INSTRUCTION_CAP) {
          return {
            ok: false,
            reason: "too_long",
            message: `The edited instruction is ${edited.trim().length} characters; at most ${INSTRUCTION_CAP} can be stored whole. Shorten it.`,
          };
        }
        const stored: StoredInstruction = edited !== undefined ? { ok: true, instruction: edited.trim() } : fromStore;
        if (stored.ok) {
          // As memory_add: an instruction that mentions a forgotten source is refused.
          const hits = await forgottenInText(this.kb.bundle.root, stored.instruction);
          if (hits.length > 0) {
            return {
              ok: false,
              reason: "forgotten",
              message: `Its instruction mentions source(s) forgotten at the owner's request (${hits.join(", ")}), so it is not run again. Reject this proposal.`,
            };
          }
          const sha = (await this.git.raw(["rev-parse", "--verify", `refs/heads/${review.branch}`])).trim();
          // The new redo stands in for this proposal and for the first original of its chain.
          const root = own?.redoOf ? own.redoRoot ?? own.redoOf : id;
          return { ok: "run", instruction: stored.instruction, sha, root };
        }
        return stored.reason === "missing"
          ? {
              ok: false,
              reason: "no_instruction",
              message: "This proposal has no stored instruction to run again. Use Edit and redo to write it, reject it, or merge it by hand.",
            }
          : {
              ok: false,
              reason: "truncated",
              message:
                "This proposal's stored instruction may have been cut, so running it again could do something different. " +
                "Use Edit and redo to check and complete it, or reject this one.",
            };
      });
      if (checked.ok !== "run") return checked;

      let made: ProposalResult;
      try {
        made = await propose(checked.instruction, id, checked.root);
      } catch (err) {
        return { ok: false, reason: "error", message: (err as Error).message };
      }
      if (!made.outcome.ok) {
        return { ok: false, reason: "failed", message: `The re-run failed; the proposal is unchanged. ${made.outcome.error}` };
      }
      if (!made.review) {
        return {
          ok: false,
          reason: "nothing_to_change",
          message: "Run against your current notes, the instruction changed nothing (it may already be in). Reject this proposal if so.",
        };
      }
      const fresh = made.review;
      return await this.kb.withWriteLock(async (): Promise<RedoResult> => {
        // Still the same original? (A branch of that name could be a newer review.)
        const now = (await this.git.raw(["rev-parse", "--verify", "--quiet", `refs/heads/${DREAM_BRANCH_PREFIX}${id}`]).catch(() => "")).trim();
        const freshTip = await this.tip(fresh.id);
        // Landed: merged by accept (branch gone), or merged with its branch left behind (a crash, or a delete that failed).
        const freshMerged = freshTip
          ? (await this.git.raw(["merge-base", "HEAD", freshTip]).catch(() => "")).trim() === freshTip
          : await this.mergedReview(fresh.id);
        if (now !== checked.sha || fresh.id === id) {
          // The redo itself may already have landed (accepted, and the original rejected).
          if (freshMerged) {
            return { ok: true, id: fresh.id, branch: fresh.branch, redoOf: id, landed: true };
          }
          const dropped = await this.dropFresh(fresh.id, freshTip);
          if (dropped) return { ok: false, reason: "error", message: `The original was accepted or rejected while the redo ran. ${dropped}` };
          return {
            ok: false,
            reason: "obsolete",
            message: "The original was accepted or rejected while the redo ran, so the redo was discarded.",
          };
        }
        if (!freshTip && !freshMerged) {
          // The new proposal was rejected before this step: keep the original.
          return {
            ok: false,
            reason: "obsolete",
            message: "The new proposal was rejected before the redo finished, so the original is kept as it was.",
          };
        }
        const archived = REPLACED_REF_PREFIX + id;
        // One transaction: archive (create fails if the ref exists, so an
        // archived original is never overwritten) and un-list, or neither.
        try {
          await gitStdin(
            this.kb.bundle.root,
            ["update-ref", "--stdin"],
            `start\ncreate ${archived} ${now}\ndelete refs/heads/${DREAM_BRANCH_PREFIX}${id} ${now}\nprepare\ncommit\n`
          );
        } catch (err) {
          const why = (err as Error).message;
          // The redo may have been accepted already (it was pending from the
          // moment it was made): say so, never "discarded".
          if (freshMerged) {
            return {
              ok: false,
              reason: "error",
              message:
                `The redo ${fresh.id} was already accepted, but the original could not be archived (${why}). ` +
                `The original stays pending and blocked (it cannot be accepted); reject it.`,
            };
          }
          const dropped = await this.dropFresh(fresh.id, freshTip);
          if (dropped) return { ok: false, reason: "error", message: `Could not archive the original (${why}). ${dropped}` };
          return {
            ok: false,
            reason: "error",
            message: `Could not archive the original, so the redo was discarded and the original kept: ${why}`,
          };
        }
        return { ok: true, id: fresh.id, branch: fresh.branch, redoOf: id, archived };
      });
    } finally {
      redoing.delete(key);
    }
  }

  /** Whether accept merged review `id` into the live history (its merge commit names the branch). */
  private async mergedReview(id: string): Promise<boolean> {
    const out = await this.git
      .raw(["log", "HEAD", "--merges", "-1", "--format=%H", "-F", `--grep=${DREAM_COMMIT_PREFIX} accept ${DREAM_BRANCH_PREFIX}${id} (`])
      .catch(() => "");
    return out.trim() !== "";
  }

  /**
   * Delete a redo's new branch, only if it is still at `tip`. Returns null
   * when it is gone, else what is left for the human to do.
   */
  private async dropFresh(freshId: string, tip: string): Promise<string | null> {
    if (!tip) return null; // already gone (rejected meanwhile)
    try {
      await this.git.raw(["update-ref", "-d", `refs/heads/${DREAM_BRANCH_PREFIX}${freshId}`, tip]);
      return null;
    } catch (err) {
      return `The new proposal ${freshId} could not be discarded (${(err as Error).message}); it is still pending: reject it.`;
    }
  }

  /** Originals that redo replaced, newest first: read-only, restorable by hand (see README). */
  async replaced(): Promise<ReplacedProposal[]> {
    const out = await this.git
      .raw(["for-each-ref", "--sort=-creatordate", "--format=%(refname)%00%(creatordate:iso-strict)%00%(subject)", REPLACED_REF_PREFIX])
      .catch(() => "");
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [ref, createdAt, title] = line.split("\0");
        return { id: ref.slice(REPLACED_REF_PREFIX.length), ref, createdAt, title };
      })
      .filter((r) => ID_PATTERN.test(r.id));
  }

  private redoKey(id: string): string {
    return `${this.kb.bundle.root}\0${id}`;
  }

  /**
   * Discard a review. Returns false when there is no such review, "changed"
   * when `expectedSha` is given and the review's tip is another commit
   * (nothing deleted), "already_merged" for a merged leftover branch (it is
   * removed, see settled()).
   */
  async reject(id: string, expectedSha?: string): Promise<boolean | "changed" | "already_merged"> {
    return this.kb.withWriteLock(async () => {
      if (!(await this.exists(id))) return false;
      const settled = await this.settled(id, expectedSha);
      if (settled) return settled.reason;
      const tip = await this.tip(id);
      await this.git.raw(["update-ref", "-d", `refs/heads/${DREAM_BRANCH_PREFIX}${id}`, tip]);
      return true;
    });
  }

  /** A review branch that is really pending: it exists and is not a merged leftover. */
  private async pendingReview(id: string): Promise<boolean> {
    const tip = ID_PATTERN.test(id) ? await this.tip(id) : "";
    return tip !== "" && (await this.git.raw(["merge-base", "HEAD", tip]).catch(() => "")).trim() !== tip;
  }

  private async exists(id: string): Promise<boolean> {
    return ID_PATTERN.test(id) && refExists(this.git, `refs/heads/${DREAM_BRANCH_PREFIX}${id}`);
  }

  private async describe(id: string): Promise<DreamReview> {
    const branch = DREAM_BRANCH_PREFIX + id;
    const rev = `refs/heads/${branch}`;
    const [meta, base] = await Promise.all([
      this.git.raw(["log", "-1", "--format=%H%x00%aI%x00%s%x00%b", rev]),
      this.mergeBase(rev),
    ]);
    const [sha, createdAt, title, body] = meta.split("\0");
    const [filesChanged, since] = await Promise.all([
      this.changedConcepts(base, rev),
      this.git.raw(["rev-list", "--count", `${base}..HEAD`]),
    ]);
    const kind: ReviewKind = title.trim().startsWith(PROPOSAL_TITLE_PREFIX) ? "proposal" : "dream";
    // The machine tail is a proposal's; a dream's body is shown as it is.
    const { text, redoOf, redoRoot } =
      kind === "proposal" ? splitProposalTail(body ?? "") : { text: (body ?? "").trim(), redoOf: undefined, redoRoot: undefined };
    return {
      id,
      branch,
      kind,
      createdAt: createdAt.trim(),
      title: title.trim(),
      summary: text,
      filesChanged,
      base,
      liveCommitsSince: Number(since.trim()) || 0,
      sha: sha.trim(),
      ...(redoOf ? { redoOf, redoRoot: redoRoot ?? redoOf } : {}),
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
      // Cleanup fixed at "whitespace" (what -m always did), whatever
      // commit.cleanup says: "strip" would drop "#" lines from the readable
      // copy and break the tail check. On stdin: a long body overflows argv.
      await gitStdin(wt, ["commit", "--allow-empty", "--cleanup=whitespace", "-F", "-"], `${outcome.title}\n\n${outcome.body}\n`);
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
    // Ids are never reused: not by a deleted review's archived original either.
    const id = name.slice(DREAM_BRANCH_PREFIX.length);
    if (await refExists(git, REPLACED_REF_PREFIX + id)) continue;
    // Nor an id a family is known by (see familyOf): one a merge commit
    // names, or a redo's Redo-Of/Redo-Root, live, pending or archived.
    if (await idNamed(git, id)) continue;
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

/** Whether any commit in the live history, a review branch or an archived original names review `id`. */
async function idNamed(git: SimpleGit, id: string): Promise<boolean> {
  const out = await git
    .raw([
      "log",
      "-1",
      "--format=%H",
      "-E",
      `--grep=^(Redo-(Of|Root): ${id}$|${DREAM_COMMIT_PREFIX} accept ${DREAM_BRANCH_PREFIX}${id} \\()`,
      "HEAD",
      `--glob=refs/heads/${DREAM_BRANCH_PREFIX}*`,
      `--glob=${REPLACED_REF_PREFIX}*`,
    ])
    .catch(() => "");
  return out.trim() !== "";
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

/** Run git with `input` on stdin; rejects with git's stderr when it exits nonzero. */
function gitStdin(cwd: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `git ${args.join(" ")} exited ${code}`))));
    // git can exit before reading all of stdin (a failing hook): the write
    // then fails with EPIPE. Not fatal; "close" reports git's exit and stderr.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
