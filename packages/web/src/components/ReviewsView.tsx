import { useEffect, useRef, useState } from "react";
import { api, type AcceptAllItem, type AcceptResult, type DreamReview, type DreamStatus } from "../api";
import { DreamHistory } from "./DreamHistory";

/**
 * Pending reviews: dreams (DREAM_MODE=review, issue #37) and agents'
 * proposals (AUTH_TOKEN_PROPOSE). Read what one would change, then accept it
 * into the live memory or reject it.
 */
export function ReviewsView({
  status,
  onChanged,
  onMemoryChanged,
  onNavigate,
}: {
  status: DreamStatus | null;
  /** Reload the dream status (and the memory) once a review is finished with. */
  onChanged: () => void;
  /** Reload tree, log and graph right after an accept, while its result is still shown. */
  onMemoryChanged: () => void;
  onNavigate: (path: string) => void;
}) {
  const [batch, setBatch] = useState<AcceptAllItem[] | null>(null);
  /** The tip commit of each review Merge all was sent (results are matched to cards by it, not by id). */
  const [batchShas, setBatchShas] = useState<Record<string, string>>({});
  const [batchError, setBatchError] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);
  /** Progress and results of "Redo all conflicting". */
  const [redoAll, setRedoAll] = useState<RedoAllState | null>(null);
  /** Bumped by Dismiss: a running "Redo all conflicting" stops before its next proposal and stops reporting. */
  const redoRun = useRef(0);
  // Leaving the view stops a running "Redo all conflicting" before its next proposal.
  useEffect(() => () => void redoRun.current++, []);

  if (!status) return <p className="p-6 text-sm text-zinc-500">Loading…</p>;

  /** A review's identity on screen: its tip commit (an id can be reused by a later review), or its id from older servers. */
  const cardKey = (r: DreamReview) => r.sha ?? r.id;
  const pendingKeys = new Set(status.reviews.map(cardKey));
  /** Conflicts Merge all found, for reviews still pending, by the commit that was merged (not the id). */
  const batchConflicts = new Map(
    (batch ?? []).flatMap((b) => {
      const key = batchShas[b.id] ?? b.id;
      return b.status === "conflict" && pendingKeys.has(key) ? [[key, b.conflicts] as const] : [];
    })
  );
  const redoable = status.reviews.filter((r) => r.kind === "proposal" && !r.replacedBy && batchConflicts.has(cardKey(r)));
  /** Merge all offers only what it could merge: a review replaced by a redo is always skipped. */
  const mergeable = status.reviews.filter((r) => !r.replacedBy);

  const mergeAll = async () => {
    // Only what is on screen: a review that arrives after this is not merged unseen.
    const ids = mergeable.map((r) => r.id);
    const shas = Object.fromEntries(mergeable.filter((r) => r.sha).map((r) => [r.id, r.sha!]));
    if (
      !window.confirm(
        `Merge all ${ids.length} pending review(s) shown here into your live memory, oldest first? ` +
          "Each is merged as Accept would; any that clash with your current notes are left as they are."
      )
    )
      return;
    setMerging(true);
    setBatchError(null);
    setRedoAll(null);
    try {
      const result = await api.acceptAllReviews(ids, shas);
      if (result.ok) {
        setBatchShas(shas);
        setBatch(result.results);
        if (result.accepted > 0) onMemoryChanged();
      } else {
        setBatchError(`Not merged: ${result.message ?? result.error ?? JSON.stringify(result)}`);
      }
    } catch (e) {
      setBatchError(String(e));
    } finally {
      setMerging(false);
      onChanged();
    }
  };

  const redoAllConflicting = async () => {
    const shown = redoable.map((r) => ({ id: r.id, sha: r.sha }));
    if (
      !window.confirm(
        `Redo ${shown.length} conflicting proposal(s) on your current notes? Each runs the agent again (one at a time), ` +
          "and each lands as a new review for you to accept; nothing is applied directly. Each original that is redone is archived, no longer pending."
      )
    )
      return;
    const failed: string[] = [];
    const archived: string[] = [];
    const landed: string[] = [];
    const run = ++redoRun.current;
    const total = shown.length;
    setRedoAll({ done: 0, total, failed, archived, landed, running: true });
    for (let i = 0; i < total; i++) {
      if (redoRun.current !== run) break; // dismissed
      const { id, sha } = shown[i];
      try {
        const r = await api.redoReview(id, sha);
        if (!r.ok) failed.push(`${id}: ${"message" in r ? r.message : r.reason}`);
        else if (r.landed) landed.push(id);
        else if (r.archived) archived.push(id);
        else failed.push(`${id}: redone as ${r.id}, but the server did not confirm the original was archived; check it.`);
      } catch (e) {
        failed.push(`${id}: ${String(e)}`);
      }
      if (redoRun.current !== run) break; // dismissed while this one ran
      setRedoAll({ done: i + 1, total, failed: [...failed], archived: [...archived], landed: [...landed], running: i + 1 < total });
      onChanged(); // the archived original leaves the list as it goes
    }
    onChanged();
  };

  return (
    <div className="mx-auto max-w-4xl p-6">
      <div className="mb-2 flex items-center gap-3">
        <h1 className="flex-1 text-2xl font-bold">Reviews</h1>
        {mergeable.length > 0 && (
          <button
            onClick={mergeAll}
            disabled={merging || redoAll?.running === true}
            className="rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
          >
            {merging ? "Merging…" : `Merge all (${mergeable.length})`}
          </button>
        )}
      </div>
      <ModeLine status={status} />
      {batchError && (
        <div className="mt-4 rounded-lg border border-red-900 bg-red-950/40 p-3 text-sm text-red-200">{batchError}</div>
      )}
      {batch && (
        <BatchSummary
          batch={batch}
          redoable={redoable.length}
          redoAll={redoAll}
          onRedoAll={redoAllConflicting}
          onDismiss={() => {
            redoRun.current++;
            setBatch(null);
            setRedoAll(null);
          }}
        />
      )}
      {status.reviews.length === 0 ? (
        <p className="mt-6 text-sm text-zinc-500">No pending reviews.</p>
      ) : (
        <div className="mt-6 space-y-6">
          {status.reviews.map((r) => (
            <ReviewCard
              // By commit: a reused id is another review, so its card starts fresh (diff, outcome).
              key={r.sha ?? r.id}
              review={r}
              batchConflicts={batchConflicts.get(cardKey(r))}
              onChanged={onChanged}
              onMemoryChanged={onMemoryChanged}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      )}
      <DreamHistory status={status} onChanged={onChanged} onMemoryChanged={onMemoryChanged} />
    </div>
  );
}

/** What Merge all did: how many merged, which need a redo, and any errors. */
function BatchSummary({
  batch,
  redoable,
  redoAll,
  onRedoAll,
  onDismiss,
}: {
  batch: AcceptAllItem[];
  /** Conflicting proposals still pending (each can be redone). */
  redoable: number;
  redoAll: RedoAllState | null;
  onRedoAll: () => void;
  onDismiss: () => void;
}) {
  const merged = batch.filter((b) => b.status === "accepted").length;
  const conflicting = batch.filter((b) => b.status === "conflict");
  const proposals = conflicting.filter((b) => b.kind === "proposal").length;
  const dreams = conflicting.length - proposals;
  const errors = batch.filter(
    (b): b is Extract<AcceptAllItem, { status: "error" | "forgotten" }> => b.status === "error" || b.status === "forgotten"
  );
  const skipped = batch.filter((b): b is Extract<AcceptAllItem, { status: "skipped" }> => b.status === "skipped");
  return (
    <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-sm text-zinc-300">
      <div className="flex items-start gap-3">
        <p className="flex-1">
          <span className="text-emerald-300">{merged} merged</span>
          {proposals > 0 && <>, <span className="text-amber-300">{proposals} need a redo</span> (they clash with your current notes)</>}
          {dreams > 0 && (
            <>
              , <span className="text-amber-300">{dreams} dream(s) clash</span>: reject them; the next dream runs against your current notes
            </>
          )}
          {skipped.length > 0 && <>, {skipped.length} skipped</>}
          {errors.length > 0 && <>, <span className="text-red-300">{errors.length} error(s)</span></>}.
          {batch.length === 0 && " Nothing was pending."}
        </p>
        {redoable > 0 && !redoAll?.running && (
          <button
            onClick={onRedoAll}
            className="shrink-0 rounded-lg border border-amber-700 px-3 py-1.5 text-sm text-amber-200 hover:bg-amber-950/60"
          >
            Redo all conflicting ({redoable})
          </button>
        )}
        <button onClick={onDismiss} className="shrink-0 text-xs text-zinc-500 underline hover:text-zinc-300">
          Dismiss
        </button>
      </div>
      {errors.length > 0 && (
        <ul className="mt-2 list-inside list-disc text-xs text-red-200">
          {errors.map((e) => (
            <li key={e.id}>
              <span className="font-mono">{e.id}</span>: {e.message}
            </li>
          ))}
        </ul>
      )}
      {skipped.length > 0 && (
        <ul className="mt-2 list-inside list-disc text-xs text-zinc-400">
          {skipped.map((e) => (
            <li key={e.id}>
              <span className="font-mono">{e.id}</span>: {e.message}
            </li>
          ))}
        </ul>
      )}
      {redoAll && (
        <div className="mt-2 text-xs text-zinc-400">
          {redoAll.running
            ? `Redoing ${redoAll.done + 1} of ${redoAll.total}… each is a full agent run.`
            : [
                `Redid ${redoAll.archived.length} of ${redoAll.total}` +
                  (redoAll.archived.length > 0
                    ? `; the new proposals wait below for you to accept, and these originals are archived (refs/thelibrary/replaced/<id>): ${redoAll.archived.join(", ")}.`
                    : "."),
                redoAll.landed.length > 0 ? ` Already accepted earlier: ${redoAll.landed.join(", ")}.` : "",
                redoAll.failed.length > 0 ? ` Not redone (still pending, unchanged unless the message says otherwise): ${redoAll.failed.length}.` : "",
              ].join("")}
          {redoAll.failed.length > 0 && (
            <ul className="mt-1 list-inside list-disc text-red-200">
              {redoAll.failed.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function ModeLine({ status }: { status: DreamStatus }) {
  if (!status.enabled) {
    return (
      <p className="text-sm text-zinc-400">
        Dreaming is off. Set <code className="text-zinc-200">DREAM_INTERVAL</code> (e.g. 6h) and{" "}
        <code className="text-zinc-200">DREAM_MODE=review</code> to have dreams wait here for you.
      </p>
    );
  }
  const next = status.nextRunAt ? new Date(status.nextRunAt).toLocaleString() : null;
  return (
    <p className="text-sm text-zinc-400">
      {status.mode === "review" ? (
        <>Review mode is on: dreams wait here and change nothing until you accept them.</>
      ) : (
        <>
          Dreams apply directly (<code className="text-zinc-200">DREAM_MODE={status.mode}</code>). Set{" "}
          <code className="text-zinc-200">DREAM_MODE=review</code> to review them here first.
        </>
      )}{" "}
      Every {status.interval}
      {status.running ? "; a dream is running now." : next ? `; next run ${next}.` : "."}
      {status.mode === "review" &&
        status.reviews.some((r) => r.kind !== "proposal") &&
        " Dreaming pauses while a dream review is pending."}
    </p>
  );
}

/** Progress of "Redo all conflicting": which redos archived their original, which had already landed, which failed. */
type RedoAllState = { done: number; total: number; failed: string[]; archived: string[]; landed: string[]; running: boolean };

/**
 * Edit and redo: the last text typed per proposal id, for this page session,
 * so a refused or cancelled edit reopens with it rather than the stored text.
 */
const editedText = new Map<string, string>();

/** Redo refusals after which an edit box stays open with its text: a retry, or a fix to the text, can still work. */
const KEEP_EDIT_OPEN = new Set(["busy", "failed", "error", "nothing_to_change", "too_long", "forgotten", "no_instruction"]);

/** The longest instruction a proposal stores whole (core INSTRUCTION_CAP). */
const INSTRUCTION_MAX = 20000;

/**
 * The readable instruction in a proposal's summary: the text after its first
 * "Instruction:" heading (the same pattern core reads), without a trailing
 * tail-shaped block (Redo-Of/Redo-Root, Instruction-Base64, Instruction-End
 * lines) that did not verify. "" if there is no heading.
 */
function readableInstruction(summary: string): string {
  const m = /(^|\n\n)Instruction:\n/.exec(summary);
  if (!m) return "";
  return summary
    .slice(m.index + m[0].length)
    .replace(/\n\n(?:Redo-Of: \S+\n(?:Redo-Root: \S+\n)?)?Instruction-Base64: [A-Za-z0-9+/=]*\nInstruction-End: [^\n]*\s*$/, "")
    .trim();
}

/** Redo refusals that another try cannot change: the Redo button is not offered again. */
const FINAL_REDO_REFUSALS = new Set([
  "not_found",
  "not_a_proposal",
  "no_instruction",
  "truncated",
  "already_redone",
  "changed",
  "already_merged",
  "forgotten",
]);

type Outcome =
  | { kind: "accepted"; result: Extract<AcceptResult, { ok: true }> }
  | { kind: "error"; text: string; conflicts?: string[]; conflict?: boolean; editable?: boolean }
  | { kind: "redone"; id: string; landed?: boolean };

function conflictText(review: DreamReview): string {
  return review.kind === "proposal"
    ? "Not merged: you changed the same concept(s) since this proposal was made. Nothing was changed. Redo it on your current notes, reject it, or merge the branch by hand."
    : "Not merged: you changed the same concept(s) since this dream ran. Nothing was changed. Reject it (the next dream runs against your current notes), or merge the branch by hand.";
}

function ReviewCard({
  review,
  batchConflicts,
  onChanged,
  onMemoryChanged,
  onNavigate,
}: {
  review: DreamReview;
  /** Concepts Merge all found in conflict for this review, if it did. */
  batchConflicts?: string[];
  onChanged: () => void;
  onMemoryChanged: () => void;
  onNavigate: (path: string) => void;
}) {
  const [diff, setDiff] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  useEffect(() => {
    api.reviewDiff(review.id).then(setDiff).catch((e) => setDiffError(String(e)));
  }, [review.id]);

  const accept = async () => {
    const n = review.filesChanged.length;
    if (!window.confirm(`Merge this ${review.kind === "proposal" ? "proposal" : "dream"} into your live memory? It changes ${n} concept(s).`)) return;
    setBusy(true);
    try {
      const result = await api.acceptReview(review.id, review.sha);
      if (result.ok) {
        setOutcome({ kind: "accepted", result });
        onMemoryChanged();
      } else if (result.reason === "conflict") {
        setOutcome({ kind: "error", text: conflictText(review), conflicts: result.conflicts, conflict: true });
      } else if (result.reason === "busy" || result.reason === "replaced") {
        setOutcome({ kind: "error", text: result.message });
        onChanged(); // the list now shows why (replacedBy, or the redo running)
      } else if (result.reason === "changed" || result.reason === "already_merged") {
        setOutcome({ kind: "error", text: result.message });
        onChanged();
      } else if (result.reason === "forgotten") {
        setOutcome({ kind: "error", text: result.message, conflicts: result.files });
      } else if (result.reason === "not_found") {
        setOutcome({ kind: "error", text: "This review no longer exists." });
        onChanged();
      } else {
        // reason "error", or a server error with some other body shape.
        const r = result as { message?: string; error?: string };
        setOutcome({ kind: "error", text: `Not merged: ${r.message ?? r.error ?? JSON.stringify(result)}` });
      }
    } catch (e) {
      setOutcome({ kind: "error", text: String(e) });
    } finally {
      setBusy(false);
    }
  };

  // Merge all found this review in conflict: show it as a single Accept would.
  useEffect(() => {
    if (batchConflicts) setOutcome({ kind: "error", text: conflictText(review), conflicts: batchConflicts, conflict: true });
  }, [batchConflicts, review.kind]);

  /** Edit and redo: the instruction being edited, or null when the box is closed. */
  const [editing, setEditing] = useState<string | null>(null);

  const redo = async () => {
    if (
      !window.confirm(
        "Run this proposal's instruction again on your current notes? It lands as a new proposal for you to accept, and this one is archived (kept at refs/thelibrary/replaced/, no longer pending). Nothing is applied directly."
      )
    )
      return;
    await runRedo();
  };

  const editAndRedo = async () => {
    if (editing === null || !editing.trim()) return;
    if (
      !window.confirm(
        "Run the instruction as you edited it on your current notes? It lands as a new proposal for you to accept (it stores your text whole), and this one is archived. Nothing is applied directly."
      )
    )
      return;
    await runRedo(editing);
  };

  /** Redo, with `instruction` replacing a stored one that may be cut or is missing (Edit and redo). */
  const runRedo = async (instruction?: string) => {
    setBusy(true);
    try {
      const result = await api.redoReview(review.id, review.sha, instruction);
      if (result.ok) {
        setEditing(null);
        editedText.delete(review.id); // redone: this proposal is archived
        setOutcome({ kind: "redone", id: result.id, landed: result.landed === true });
        onChanged();
      } else {
        // Still in conflict: keep the paths and the Redo button.
        const conflicts = outcome?.kind === "error" ? outcome.conflicts : undefined;
        setOutcome({
          kind: "error",
          text: `Not redone: ${"message" in result ? result.message : "this review no longer exists."}`,
          conflicts,
          // Offer Redo again only when another try could work, not after a final refusal.
          conflict: !FINAL_REDO_REFUSALS.has(result.reason),
          // A stored instruction that may be cut or is missing: offer Edit and redo
          // (and keep it offered while an edited one is refused, e.g. too long).
          editable:
            result.reason === "truncated" ||
            result.reason === "no_instruction" ||
            (instruction !== undefined && (result.reason === "too_long" || result.reason === "forgotten")),
        });
        // Keep the edit box (and its text) while another try can work; close it after a final refusal.
        if (instruction !== undefined && !KEEP_EDIT_OPEN.has(result.reason)) setEditing(null);
        // Not the review shown, or merged already: reload so the card shows what is there now.
        if (result.reason === "changed" || result.reason === "already_merged") onChanged();
      }
    } catch (e) {
      setOutcome({ kind: "error", text: String(e), conflicts: outcome?.kind === "error" ? outcome.conflicts : undefined, conflict: true });
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    const what = review.kind === "proposal" ? "proposal" : "dream";
    if (!window.confirm(`Discard this ${what}? Its changes are deleted and never reach your memory.`)) return;
    setBusy(true);
    try {
      const result = await api.rejectReview(review.id, review.sha);
      if ("error" in result) {
        setOutcome({ kind: "error", text: `Not rejected: ${result.error}` });
        setBusy(false);
        return;
      }
      onChanged();
    } catch (e) {
      setOutcome({ kind: "error", text: String(e) });
      setBusy(false);
    }
  };

  const [summary, signals] = splitSignals(review.summary);

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/60">
      <div className="border-b border-zinc-800 p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="font-mono text-xs text-zinc-500">
              <span
                className={`mr-2 rounded px-1.5 py-0.5 font-sans ${review.kind === "proposal" ? "bg-amber-900/50 text-amber-200" : "bg-cyan-900/50 text-cyan-200"}`}
              >
                {review.kind === "proposal" ? "Agent proposal" : "Dream"}
              </span>
              {review.branch} · {new Date(review.createdAt).toLocaleString()}
            </div>
            <div className="mt-1 text-sm font-medium text-zinc-100">
              {review.title.replace(/^dream: (review|proposal): /, "")}
            </div>
          </div>
          {outcome?.kind !== "accepted" && outcome?.kind !== "redone" && (
            <div className="flex shrink-0 gap-2">
              {review.kind === "proposal" && !review.replacedBy && outcome?.kind === "error" && outcome.conflict && (
                <button
                  onClick={redo}
                  disabled={busy}
                  title="Run the instruction again as a new proposal against your current notes"
                  className="rounded-lg border border-amber-700 px-3 py-1.5 text-sm text-amber-200 hover:bg-amber-950/60 disabled:opacity-50"
                >
                  Redo on current notes
                </button>
              )}
              <button
                onClick={reject}
                disabled={busy}
                className="rounded-lg border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
              >
                Reject
              </button>
              {!review.replacedBy && (
                <button
                  onClick={accept}
                  disabled={busy}
                  className="rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                >
                  {busy ? "Working…" : "Accept"}
                </button>
              )}
            </div>
          )}
        </div>

        {summary && <p className="mt-3 whitespace-pre-wrap text-sm text-zinc-300">{summary}</p>}
        {signals && <p className="mt-2 text-xs text-zinc-500">{signals}</p>}

        <div className="mt-3 flex flex-wrap gap-1.5">
          {review.filesChanged.map((f) => (
            <button
              key={f}
              onClick={() => onNavigate(f)}
              title="Open the live version"
              className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 hover:text-cyan-300"
            >
              {f}
            </button>
          ))}
        </div>
        {review.liveCommitsSince > 0 && (
          <p className="mt-2 text-xs text-amber-300/80">
            {review.liveCommitsSince} change(s) landed in your memory since this dream started; accept will merge them.
          </p>
        )}

        {outcome?.kind === "accepted" && (
          <div className="mt-3 rounded-lg border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-200">
            Merged into your memory ({outcome.result.filesChanged.length} concept(s)). To undo, run in the bundle:
            <code className="mt-1 block select-all break-all font-mono text-xs text-emerald-100">
              {outcome.result.revertCommand}
            </code>
            <button onClick={onChanged} className="mt-2 text-xs text-emerald-300 underline hover:text-emerald-100">
              Done
            </button>
          </div>
        )}
        {outcome?.kind === "redone" && (
          <div className="mt-3 rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
            {outcome.landed ? (
              <>
                Its redo (<span className="font-mono">{outcome.id}</span>) was already accepted; nothing more to do here.
              </>
            ) : (
              <>
                Redone: a new proposal (<span className="font-mono">{outcome.id}</span>) waits for you to accept it. This one is
                archived at <span className="font-mono">refs/thelibrary/replaced/{review.id}</span>.
              </>
            )}
          </div>
        )}
        {review.replacedBy && (
          <p className="mt-2 text-xs text-amber-300/80">
            {review.replacedMerged ? (
              <>
                A redo of this (commit <span className="font-mono">{review.replacedBy}</span>) was already accepted: Reject this.
              </>
            ) : (
              <>
                Replaced by <span className="font-mono">{review.replacedBy}</span>: check it, then Reject this.
              </>
            )}
          </p>
        )}
        {review.redoOf && (
          <p className="mt-2 text-xs text-zinc-500">
            Redo of <span className="font-mono">{review.redoOf}</span>
            {review.redoOfPending === true ? (
              <>; the original is still pending (this redo was cut short before archiving it): check this one, then reject the original.</>
            ) : review.redoOfPending === false ? (
              <>
                ; the original is no longer pending (archived at <span className="font-mono">refs/thelibrary/replaced/{review.redoOf}</span> unless
                it was accepted or rejected).
              </>
            ) : (
              "."
            )}
          </p>
        )}
        {outcome?.kind === "error" && (
          <div className="mt-3 rounded-lg border border-red-900 bg-red-950/40 p-3 text-sm text-red-200">
            {outcome.text}
            {outcome.conflicts && (
              <ul className="mt-1 list-inside list-disc font-mono text-xs">
                {outcome.conflicts.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            )}
            {outcome.editable && editing === null && review.kind === "proposal" && (
              <button
                onClick={() => setEditing(editedText.get(review.id) ?? readableInstruction(review.summary))}
                disabled={busy}
                className="mt-2 block rounded-lg border border-amber-700 px-3 py-1.5 text-sm text-amber-200 hover:bg-amber-950/60 disabled:opacity-50"
              >
                Edit and redo
              </button>
            )}
          </div>
        )}
        {editing !== null && (
          <div className="mt-3 rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-100">
            <p className="text-xs text-amber-200/90">
              This is the instruction as this proposal stored it. It may be cut short (older proposals kept only the first
              2000 characters) or be missing: check it and complete it before you redo. Your text is run on your current notes
              and stored whole in the new proposal.
            </p>
            <textarea
              value={editing}
              onChange={(e) => {
                editedText.set(review.id, e.target.value);
                setEditing(e.target.value);
              }}
              rows={10}
              className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-xs text-zinc-100"
            />
            <div className="mt-2 flex items-center gap-3">
              <span className={`flex-1 text-xs ${editing.trim().length > INSTRUCTION_MAX ? "text-red-300" : "text-zinc-500"}`}>
                {editing.trim().length} / {INSTRUCTION_MAX} characters
              </span>
              <button onClick={() => setEditing(null)} disabled={busy} className="text-xs text-zinc-400 underline hover:text-zinc-200">
                Cancel
              </button>
              <button
                onClick={editAndRedo}
                disabled={busy || !editing.trim() || editing.trim().length > INSTRUCTION_MAX}
                className="rounded-lg border border-amber-700 px-3 py-1.5 text-sm text-amber-200 hover:bg-amber-950/60 disabled:opacity-50"
              >
                {busy ? "Working…" : "Redo with this instruction"}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="p-4">
        {diffError && <p className="text-sm text-red-400">{diffError}</p>}
        {!diffError && diff === null && <p className="text-sm text-zinc-500">Loading diff…</p>}
        {diff !== null && <Diff text={diff} />}
      </div>
    </div>
  );
}

/** The review body ends with a "Signals: ..." line; show it apart from the dream's own summary. */
function splitSignals(body: string): [string, string | null] {
  const m = body.match(/\n*(Signals: .*)\s*$/);
  return m ? [body.slice(0, m.index).trim(), m[1]] : [body.trim(), null];
}

interface FileDiff {
  path: string;
  status: "added" | "deleted" | "modified";
  lines: string[];
}

export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let current: FileDiff | null = null;
  let inHunks = false;
  for (const line of text.split("\n")) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      current = { path: "/" + header[2], status: "modified", lines: [] };
      files.push(current);
      inHunks = false;
      continue;
    }
    if (!current) continue;
    if (!inHunks) {
      if (line.startsWith("new file mode")) current.status = "added";
      else if (line.startsWith("deleted file mode")) current.status = "deleted";
      else if (line.startsWith("@@")) {
        inHunks = true;
        current.lines.push(line);
      }
      continue;
    }
    current.lines.push(line);
  }
  for (const f of files) while (f.lines.length && f.lines[f.lines.length - 1] === "") f.lines.pop();
  return files;
}

const STATUS_STYLE: Record<FileDiff["status"], string> = {
  added: "bg-emerald-900/60 text-emerald-300",
  deleted: "bg-red-900/60 text-red-300",
  modified: "bg-cyan-900/60 text-cyan-300",
};

function lineClass(line: string): string {
  if (line.startsWith("@@")) return "text-cyan-400/70";
  if (line.startsWith("+")) return "bg-emerald-950/60 text-emerald-200";
  if (line.startsWith("-")) return "bg-red-950/60 text-red-200";
  if (line.startsWith("\\")) return "text-zinc-600";
  return "text-zinc-400";
}

function Diff({ text }: { text: string }) {
  const files = parseDiff(text);
  if (files.length === 0) return <p className="text-sm text-zinc-500">No concept changes.</p>;
  return (
    <div className="space-y-4">
      {files.map((f) => (
        <div key={f.path} className="overflow-hidden rounded-lg border border-zinc-800">
          <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-1.5">
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLE[f.status]}`}>{f.status}</span>
            <span className="font-mono text-xs text-zinc-300">{f.path}</span>
          </div>
          <pre className="overflow-x-auto text-xs leading-5">
            {f.lines.map((l, i) => (
              <div key={i} className={`px-3 ${lineClass(l)}`}>
                {l || " "}
              </div>
            ))}
          </pre>
        </div>
      ))}
    </div>
  );
}
