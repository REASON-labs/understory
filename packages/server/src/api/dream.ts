import express, { type Router } from "express";
import { DREAM_COMMIT_PREFIX, DreamReviews, proposeMutation, runDream, type KnowledgeBase } from "@thelibrary/core";
import { getDreamStatus, startDreamNow } from "../dreamer.js";

/**
 * Operator surface for the background dreamer.
 *
 * Dreaming is the one part of theLibrary that mutates the bundle with nobody
 * watching, on a timer, hours apart. Two questions were previously
 * unanswerable without reading stdout: "is it actually running, and how did
 * the last few runs go", and "what would it do if it ran right now".
 * With DREAM_MODE=review (issue #34) a dream's changes wait on a branch, and
 * the review routes below are how a human reads, accepts or rejects them.
 *
 * All routes sit under /api, so AUTH_TOKEN protects them when set.
 */
/** A full commit id (sha-1 or sha-256). */
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The optional {"sha": "<tip>"} of a single-review action: the review's tip
 * commit as the caller saw it (DreamReview.sha). Undefined when absent; null
 * when malformed.
 */
function bodySha(body: unknown): string | undefined | null {
  const sha = (body as { sha?: unknown } | undefined)?.sha;
  if (sha === undefined) return undefined;
  return typeof sha === "string" && SHA.test(sha) ? sha : null;
}

const BAD_SHA = { ok: false, reason: "bad_request", error: 'sha must be the full commit id of the review (its "sha" field)' };

export function dreamRouter(kb: KnowledgeBase, label: string | null = null): Router {
  const router = express.Router();
  // Reviews are git branches; without autocommit there are none.
  const reviews = () => (kb.gitEnabled ? new DreamReviews(kb) : null);

  /**
   * Config, schedule, the recent run history, this memory's recent dream
   * commits and pending reviews. A few git calls, no concept reads. The run
   * history resets with the process; commits and reviews come from git, so
   * they survive restarts.
   */
  router.get("/dream/status", async (_req, res) => {
    const commits = await kb.commitsWithPrefix(DREAM_COMMIT_PREFIX, 20);
    const pending = (await reviews()?.list()) ?? [];
    res.json({
      // Only this memory's runs: with profiles the history is process-wide.
      ...getDreamStatus(kb.bundle.root),
      commits,
      reviews: pending,
      undo:
        "POST /api/dream/undo/<commit> undoes one dream commit listed under commits (an accepted review " +
        "or a commit an apply-mode dream made) as a new commit. By hand: each history entry with commits " +
        "has a revertCommand that undoes exactly that run; run it in the bundle directory.",
    });
  });

  /**
   * Dry run: detect signals and report what a dream would work through,
   * without invoking the agent. No tokens, no writes. Safe to poll, though it
   * does lint + graph + a full concept scan, so don't poll it hard.
   */
  router.get("/dream/preview", async (_req, res) => {
    try {
      const report = await runDream(kb, { dryRun: true });
      res.json({
        wouldRun: (report.signals?.length ?? 0) > 0,
        reason: report.reason,
        signals: report.signals ?? [],
        suppressed: report.suppressed ?? [],
      });
    } catch (err) {
      // Most likely an invalid DREAM_SIGNALS value; the message names it.
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** Pending dream reviews, newest first. */
  router.get("/dream/reviews", async (_req, res) => {
    res.json((await reviews()?.list()) ?? []);
  });

  /**
   * Merge all: accept the reviews named in the body, {"ids": [...]} (the ones
   * the human saw), oldest first, each as a single accept would. Ids no longer
   * pending, proposals replaced by a pending redo and ones being redone are
   * skipped; a conflicting review is left untouched. One failing never stops
   * the rest. 200 with a per-review outcome; 400 when ids is missing or empty.
   * An approval route (APPROVAL_ROUTES). Registered before the :id routes.
   */
  // express.json() here only matters when the router is mounted on its own
  // (tests); in the app the parser mounted on /api, after the token check, has already read the body.
  router.post("/dream/reviews/accept-all", express.json(), async (req, res) => {
    const r = reviews();
    if (!r) return void res.status(404).json({ ok: false, reason: "not_found", error: "reviews need GIT_AUTOCOMMIT=true" });
    const ids = (req.body as { ids?: unknown } | undefined)?.ids;
    // Optional {"shas": {"<id>": "<tip>"}}: merge each only if it is still the review that was shown.
    const shas = (req.body as { shas?: unknown } | undefined)?.shas ?? {};
    if (
      typeof shas !== "object" ||
      shas === null ||
      Array.isArray(shas) ||
      !Object.values(shas).every((x) => typeof x === "string" && SHA.test(x))
    ) {
      return void res.status(400).json({ ...BAD_SHA, error: 'shas must map review ids to their full commit ids: {"<id>": "<sha>"}' });
    }
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((x) => typeof x === "string" && x)) {
      return void res.status(400).json({
        ok: false,
        reason: "bad_request",
        error: 'send {"ids": [...]}: the ids of the pending reviews to merge (1 to 1000)',
      });
    }
    try {
      res.json({ ok: true, ...(await r.acceptAll(ids as string[], shas as Record<string, string>)) });
    } catch (err) {
      res.status(500).json({ ok: false, reason: "error", message: (err as Error).message });
    }
  });

  /**
   * Originals that Redo replaced (archived at refs/thelibrary/replaced/<id>),
   * newest first. Read-only; the README shows the one-line git restore.
   */
  router.get("/dream/replaced", async (_req, res) => {
    res.json((await reviews()?.replaced()) ?? []);
  });

  router.get("/dream/reviews/:id", async (req, res) => {
    const review = await reviews()?.get(req.params.id);
    if (!review) return void res.status(404).json({ error: "no such review" });
    res.json(review);
  });

  /** The review's changes as a plain-text unified diff (readable with curl). */
  router.get("/dream/reviews/:id/diff", async (req, res) => {
    const diff = await reviews()?.diff(req.params.id);
    if (diff == null) return void res.status(404).json({ error: "no such review" });
    res.type("text/plain").send(diff || "(no concept changes)\n");
  });

  /** Merge the review into the live memory. 409 when the dream and the live memory changed the same concept. */
  /** Optional body {"sha": "<tip>"}: 409 "changed" unless the review is still at that commit. */
  router.post("/dream/reviews/:id/accept", express.json(), async (req, res) => {
    const r = reviews();
    if (!r) return void res.status(404).json({ error: "no such review" });
    const sha = bodySha(req.body);
    if (sha === null) return void res.status(400).json(BAD_SHA);
    const result = await r.accept(req.params.id, sha);
    if (result.ok) return void res.json(result);
    const status = result.reason === "not_found" ? 404 : result.reason === "error" ? 500 : 409;
    res.status(status).json(result);
  });

  /**
   * Redo a proposal on current notes: run its stored instruction again as a
   * new proposal (the propose path, nothing applied), marked redoOf. The
   * original is then archived at refs/thelibrary/replaced/<id> (no longer
   * pending, restorable by hand), so one instruction never has two pending
   * reviews. Waits for the whole agent run. 409 when refused (a dream, a
   * missing or possibly cut instruction, already running, nothing to change,
   * or obsolete: the original was accepted or rejected meanwhile and the redo
   * was discarded). An approval route.
   * Optional body {"instruction": "..."} (Edit and redo): only for a proposal
   * whose stored instruction may be cut or is missing (409 not_editable
   * otherwise); empty is 409 no_instruction, over 20000 characters 400 too_long.
   */
  router.post("/dream/reviews/:id/redo", express.json(), async (req, res) => {
    const r = reviews();
    if (!r) return void res.status(404).json({ ok: false, reason: "not_found" });
    const sha = bodySha(req.body);
    if (sha === null) return void res.status(400).json(BAD_SHA);
    // Edit and redo: an optional {"instruction": "..."} replaces a stored
    // instruction that may be cut or is missing (core refuses it otherwise).
    const instruction = (req.body as { instruction?: unknown } | undefined)?.instruction;
    if (instruction !== undefined && typeof instruction !== "string") {
      return void res.status(400).json({ ok: false, reason: "bad_request", error: "instruction must be a string" });
    }
    const result = await r.redo(
      req.params.id,
      (text, redoOf, redoRoot) => proposeMutation(kb, text, { redoOf, redoRoot }),
      sha,
      instruction
    );
    if (result.ok) return void res.json(result);
    const status =
      result.reason === "not_found"
        ? 404
        : result.reason === "too_long"
          ? 400
          : result.reason === "error" || result.reason === "failed"
            ? 500
            : 409;
    res.status(status).json(result);
  });

  /** Discard the review. Optional body {"sha": "<tip>"}: 409 "changed" unless it is still at that commit. */
  router.post("/dream/reviews/:id/reject", express.json(), async (req, res) => {
    const sha = bodySha(req.body);
    if (sha === null) return void res.status(400).json(BAD_SHA);
    const rejected = (await reviews()?.reject(req.params.id, sha)) ?? false;
    if (rejected === "changed") {
      return void res.status(409).json({
        ok: false,
        reason: "changed",
        error: "This review is not the one you saw (another review now has this id). Nothing was rejected; reload the list.",
      });
    }
    if (rejected === "already_merged") {
      return void res.status(409).json({
        ok: false,
        reason: "already_merged",
        error: "This review was already merged into your memory; its leftover branch was removed.",
      });
    }
    if (!rejected) return void res.status(404).json({ error: "no such review" });
    res.json({ ok: true, rejected: `dream/${req.params.id}` });
  });

  /**
   * Undo one dream commit in the live memory, as a new commit. 409 when a
   * concept it changed was changed again since, it is already undone, or it
   * changed no concept.
   * An approval route: with AUTH_TOKEN_APPROVE set, only that token may undo.
   */
  router.post("/dream/undo/:commit", async (req, res) => {
    const r = reviews();
    if (!r) return void res.status(404).json({ error: "undo needs GIT_AUTOCOMMIT=true" });
    const result = await r.undo(req.params.commit);
    if (result.ok) return void res.json(result);
    const status = result.reason === "not_found" ? 404 : result.reason === "error" ? 500 : 409;
    res.status(status).json(result);
  });

  /**
   * Dream now: start one dream of this memory in the background, following
   * DREAM_MODE and the other dream settings. 202 when started; 409 while a
   * dream is already running. Poll /dream/status for the result.
   */
  router.post("/dream/run", (_req, res) => {
    const started = startDreamNow({ kb, label });
    if (!started.started) return void res.status(409).json({ error: started.reason });
    res.status(202).json({ started: true, status: "/api/dream/status" });
  });

  return router;
}
