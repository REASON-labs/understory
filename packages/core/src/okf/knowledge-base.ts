import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { simpleGit, type SimpleGit } from "simple-git";
import { Bundle } from "./bundle.js";
import { Journal } from "./journal.js";
import { pruneEmptyDirs, regenerateIndexChain } from "./indexer.js";
import { appendLog, readLog, scrubLog } from "./logger.js";
import { searchBundle, listTypes, type SearchOptions } from "./search.js";
import { validateBundle } from "./validate.js";
import { lintBundle, type LintReport } from "./lint.js";
import { buildGraph, type GraphData } from "./graph.js";
import type {
  Concept,
  ConceptFrontmatter,
  ConformanceReport,
  LogAction,
  LogEntry,
  SearchHit,
  TreeNode,
} from "./types.js";

export interface KnowledgeBaseOptions {
  /** Commit after each mutation. Requires the bundle to be inside a git repo. */
  gitAutocommit?: boolean;
}

export interface RollbackReport {
  /** Files whose pre-transaction contents were restored. */
  restored: string[];
  /** Files that could NOT be restored — the bundle is inconsistent here. */
  failed: string[];
}

interface TransactionContext {
  journal: Journal;
}

/**
 * Bookkeeping for one agent run, independent of whether it is transactional:
 * which concepts it touched and which git commits it made. A dream sets
 * `commitPrefix` so its commits can be found (and reverted) as a group.
 */
export interface RunScope {
  /** Prepended to every commit message made inside the scope, e.g. "dream:". */
  commitPrefix?: string;
  /** Concept paths written, patched or deleted inside the scope. */
  touched: Set<string>;
  /** Commits made inside the scope, oldest first (full hashes). */
  commits: string[];
}

export interface CommitSummary {
  commit: string;
  date: string;
  message: string;
}

/**
 * The one write-path into the bundle. Spec conformance (index.md, log.md,
 * frontmatter validation, timestamps) is enforced HERE, deterministically —
 * never delegated to the LLM. Mutations are serialized through a queue.
 */
export class KnowledgeBase {
  readonly bundle: Bundle;
  private readonly git: SimpleGit | null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  /**
   * Exclusive bundle-write lock, held for the duration of a transaction.
   *
   * Necessary, not merely nice: rollback restores by path, so if a dream
   * consolidation and a user mutation interleaved inside one journal window,
   * rolling back the failed run would silently revert the other one's work.
   */
  private writeLock: Promise<void> = Promise.resolve();
  /**
   * Propagates the open transaction to nested writeConcept/patch/delete calls
   * made from agent tools, which are several async frames deep inside the AI
   * SDK and have no way to be handed a transaction object explicitly.
   */
  private readonly txContext = new AsyncLocalStorage<TransactionContext>();
  /** The open RunScope, carried the same way as txContext. */
  private readonly runScope = new AsyncLocalStorage<RunScope>();

  constructor(bundleRoot: string, private readonly options: KnowledgeBaseOptions = {}) {
    this.bundle = new Bundle(bundleRoot);
    this.git = options.gitAutocommit ? simpleGit(this.bundle.root) : null;
  }

  /**
   * Verify autocommit can actually work (issue #21: a missing git binary made
   * GIT_AUTOCOMMIT=true silently commit nothing). Call at startup and fail
   * loudly on the result. A bundle that isn't a repo yet is initialized with
   * a first commit of the current state — that's what the operator asked for.
   */
  async ensureGitReady(): Promise<{ ok: boolean; reason?: string; note?: string }> {
    if (!this.git) return { ok: true }; // autocommit not requested
    const version = await this.git.version().catch(() => ({ installed: false }));
    if (!version.installed) {
      return {
        ok: false,
        reason:
          "git binary not found in PATH — autocommit cannot work (the official Docker image ships git as of this fix; rebuild/re-pull, or install git)",
      };
    }
    try {
      const isRepo = await this.git.checkIsRepo();
      if (!isRepo) await this.git.init();
      // Environments without a global committer identity (fresh containers,
      // CI) get a repo-local fallback — same identity the Docker image sets
      // at system scope.
      const email = await this.git.raw(["config", "--get", "user.email"]).catch(() => "");
      if (!email.trim()) {
        await this.git.addConfig("user.name", "thelibrary");
        await this.git.addConfig("user.email", "thelibrary@localhost");
      }
      if (!isRepo) {
        // --allow-empty: always produces the commit and proves committing
        // works, independent of staging quirks; the first real mutation's
        // add+commit captures the existing content.
        await this.git.raw(["commit", "--allow-empty", "-m", "chore: initialize memory history"]);
      }
      // Surface identity/ownership problems now, not on the first mutation.
      await this.git.raw(["rev-parse", "--git-dir"]);
      // A bundle that is a SUBFOLDER of another repository has no history of its
      // own: every autocommit lands in that repository. Legitimate (a bundle kept
      // inside a notes repo) but easy to do by accident, e.g. running the README's
      // BUNDLE_ROOT=./sample-bundle example from inside a clone. Say so; never
      // refuse, since a deployment may do it on purpose.
      const top = (await this.git.raw(["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
      const same = (a: string, b: string) => {
        const norm = (x: string) => path.resolve(x).replace(/\\/g, "/").replace(/\/+$/, "");
        return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
      };
      if (top && !same(top, this.bundle.root)) {
        return {
          ok: true,
          note:
            `the bundle at ${this.bundle.root} is inside the git repository at ${top}, so autocommits are made in THAT repository. ` +
            `If that is not intended, move the bundle out or set GIT_AUTOCOMMIT=false.`,
        };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  // ── Reads (no queue) ────────────────────────────────────────────────

  readConcept(conceptPath: string): Promise<Concept> {
    return this.bundle.readConcept(conceptPath);
  }

  listTree(dir?: string): Promise<TreeNode> {
    return this.bundle.listTree(dir ?? "/");
  }

  search(query: string, options?: SearchOptions): Promise<SearchHit[]> {
    return searchBundle(this.bundle, query, options);
  }

  listTypes(): Promise<string[]> {
    return listTypes(this.bundle);
  }

  readLog(): Promise<LogEntry[]> {
    return readLog(this.bundle);
  }

  validate(): Promise<ConformanceReport> {
    return validateBundle(this.bundle);
  }

  /**
   * Commit history for one concept, newest first. Empty when autocommit is off
   * or the file has no commits; callers fall back to the update log.
   */
  async history(
    conceptPath: string,
    limit = 20
  ): Promise<{ date: string; summary: string; commit: string }[]> {
    if (!this.git) return [];
    try {
      const file = this.bundle.toBundlePath(conceptPath).replace(/^\//, "");
      const log = await this.git.log({ file, maxCount: limit });
      return log.all.map((c) => ({
        date: c.date.slice(0, 10),
        summary: c.message,
        commit: c.hash.slice(0, 7),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Commits whose message starts with `prefix`, newest first. Empty when
   * autocommit is off. Survives restarts, unlike the dreamer's run history.
   */
  async commitsWithPrefix(prefix: string, limit = 20): Promise<CommitSummary[]> {
    if (!this.git) return [];
    try {
      // --first-parent: the live line only. A merged review's inner commits
      // are not listed; its merge commit is, once.
      const out = await this.git.raw([
        "log",
        "--first-parent",
        "--fixed-strings",
        `--grep=${prefix}`,
        `-n${limit * 4}`,
        "--format=%H%x09%aI%x09%s",
      ]);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [commit, date, ...rest] = line.split("\t");
          return { commit, date, message: rest.join("\t") };
        })
        // --grep matches anywhere in the message; only the prefix counts.
        .filter((c) => c.message.startsWith(prefix))
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  /**
   * Run `fn` with a RunScope: every write inside records the concept it
   * touched, and every commit inside gets the scope's prefix and is collected.
   */
  withRunScope<T>(scope: RunScope, fn: () => Promise<T>): Promise<T> {
    return this.runScope.run(scope, fn);
  }

  /** Drop log.md bullets linking to these concepts (forget). Run under the write lock. */
  scrubLog(conceptPaths: string[]): Promise<void> {
    return this.enqueue(() => scrubLog(this.bundle, conceptPaths));
  }

  /** Commit any uncommitted changes (e.g. a log scrub). No-op without autocommit. */
  commitPending(message: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.git) return;
      try {
        await this.git.add(".");
        const status = await this.git.status();
        if (!status.isClean()) await this.commit(`update: ${message}`);
      } catch (err) {
        console.error(`[thelibrary] git commit failed: ${(err as Error).message}`);
      }
    });
  }

  /** Graph health: orphaned concepts + broken links (deterministic, no LLM). */
  lint(): Promise<LintReport> {
    return lintBundle(this.bundle);
  }

  /** Inter-concept link graph (nodes + edges) for visualization. */
  graph(): Promise<GraphData> {
    return buildGraph(this.bundle);
  }

  // ── Transactions ───────────────────────────────────────────────────

  /**
   * Run `fn` as an all-or-nothing bundle transaction.
   *
   * Every write inside is journalled; if `fn` throws, the bundle is restored
   * to its pre-transaction state and the error is rethrown with a
   * `rollback` report attached. This is the answer to partial mutations: an
   * agent run that dies at step 7 of 12 used to leave the first six writes
   * behind permanently, with no rollback and no way to tell which half of a
   * multi-concept edit landed.
   *
   * Holds the exclusive write lock for the whole run — see `writeLock`.
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireWriteLock();
    const journal = new Journal();
    this.bundle.setJournal(journal);
    try {
      return await this.txContext.run({ journal }, fn);
    } catch (err) {
      const report = await this.rollback(journal);
      (err as Error & { rollback?: RollbackReport }).rollback = report;
      throw err;
    } finally {
      this.bundle.setJournal(null);
      release();
    }
  }

  /** True when every mutation is committed to git (GIT_AUTOCOMMIT). */
  get gitEnabled(): boolean {
    return this.git !== null;
  }

  /**
   * Run `fn` holding the exclusive bundle write lock, for writes that bypass
   * the KB's own write path (e.g. merging an accepted dream review). No
   * journal: `fn` is responsible for leaving the bundle consistent.
   */
  async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireWriteLock();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** True while a transaction is open on this async call path. */
  get inTransaction(): boolean {
    return this.txContext.getStore() !== undefined;
  }

  private async rollback(journal: Journal): Promise<RollbackReport> {
    const entries = journal.entries();
    const failed = await this.bundle.restore(entries);
    const restored = entries.map((e) => e.path).filter((p) => !failed.includes(p));

    if (failed.length > 0) {
      console.error(
        `[thelibrary] ROLLBACK INCOMPLETE — could not restore: ${failed.join(", ")}`
      );
    }

    // Autocommit already committed the intermediate states, so leave the
    // rollback in history too rather than a dirty tree that looks like an
    // uncommitted human edit.
    if (this.git && restored.length > 0) {
      try {
        await this.git.add(".");
        await this.commit(`revert: roll back failed mutation (${restored.length} file(s))`);
      } catch (err) {
        console.error(`[thelibrary] rollback commit failed: ${(err as Error).message}`);
      }
    }

    return { restored, failed };
  }

  private acquireWriteLock(): Promise<() => void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitFor = this.writeLock;
    this.writeLock = waitFor.then(() => held, () => held);
    return waitFor.then(
      () => release,
      () => release
    );
  }

  // ── Mutations (serialized; auto index + log + optional commit) ──────

  writeConcept(
    conceptPath: string,
    frontmatter: ConceptFrontmatter,
    body: string,
    logSummary: string
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const existed = await this.bundle.exists(conceptPath);
      const concept = await this.bundle.writeConcept(conceptPath, frontmatter, body);
      await this.afterMutation(concept.path, existed ? "Update" : "Creation", logSummary);
      return concept;
    });
  }

  patchConcept(
    conceptPath: string,
    changes: Parameters<Bundle["patchConcept"]>[1],
    logSummary: string
  ): Promise<Concept> {
    return this.enqueue(async () => {
      const concept = await this.bundle.patchConcept(conceptPath, changes);
      await this.afterMutation(concept.path, "Update", logSummary);
      return concept;
    });
  }

  deleteConcept(conceptPath: string, logSummary: string): Promise<void> {
    return this.enqueue(async () => {
      const canonical = this.bundle.toBundlePath(conceptPath);
      await this.bundle.deleteConcept(canonical);
      await this.afterMutation(canonical, "Deletion", logSummary);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    // Inside a transaction the exclusive write lock already guarantees
    // serialization. Going through the queue here would deadlock: the queue
    // may be waiting on work that is itself waiting for the lock we hold.
    if (this.txContext.getStore()) return fn();
    // Outside a transaction, still take the write lock: a standalone write
    // must not land in the middle of an open transaction's journal window,
    // or a rollback would revert it along with the failed run.
    const run = async (): Promise<T> => {
      const release = await this.acquireWriteLock();
      try {
        return await fn();
      } finally {
        release();
      }
    };
    const next = this.mutationQueue.then(run, run);
    this.mutationQueue = next.catch(() => {});
    return next;
  }

  private async afterMutation(
    conceptPath: string,
    action: LogAction,
    logSummary: string
  ): Promise<void> {
    // Sweep husks first (dirs holding only their auto-generated index.md) so
    // the reindex below never resurrects a pruned directory. Whole-bundle:
    // cheap at this scale, and it also heals husks from before this feature.
    await pruneEmptyDirs(this.bundle);
    await regenerateIndexChain(this.bundle, path.posix.dirname(conceptPath));
    const linked = `[${conceptPath.split("/").pop()}](${conceptPath})`;
    await appendLog(this.bundle, action, logSummary || `${action} of ${linked}.`);
    this.runScope.getStore()?.touched.add(conceptPath);
    if (this.git) {
      try {
        await this.git.add(".");
        await this.commit(`${action.toLowerCase()}: ${logSummary || conceptPath}`);
      } catch (err) {
        // Autocommit is best-effort; the KB write itself already succeeded.
        console.error(`[thelibrary] git autocommit failed: ${(err as Error).message}`);
      }
    }
  }

  /** Commit staged changes, applying and recording the open RunScope. Caller has a git. */
  private async commit(message: string): Promise<void> {
    const scope = this.runScope.getStore();
    const result = await this.git!.commit(scope?.commitPrefix ? `${scope.commitPrefix} ${message}` : message);
    if (scope && result.commit) scope.commits.push(result.commit);
  }
}
