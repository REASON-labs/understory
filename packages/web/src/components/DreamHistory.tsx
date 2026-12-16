import { useEffect, useState } from "react";
import { api, type DreamStatus } from "../api";

/**
 * Below the reviews: a "Dream now" button, this process's recent runs, and
 * the dream commits in the live memory, each with Undo. Undo is an approval
 * route, so with AUTH_TOKEN_APPROVE set it asks for that token.
 */
export function DreamHistory({
  status,
  onChanged,
  onMemoryChanged,
}: {
  status: DreamStatus;
  onChanged: () => void;
  onMemoryChanged: () => void;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // While a dream runs, re-read the status more often than the app's minute.
  useEffect(() => {
    if (!status.running) return;
    const t = setInterval(onChanged, 5_000);
    return () => clearInterval(t);
  }, [status.running, onChanged]);

  const dreamNow = async () => {
    setBusy("run");
    setMessage(null);
    try {
      const result = await api.dreamNow();
      setMessage("error" in result ? `Not started: ${result.error}` : "Dream started. This page updates when it finishes.");
      onChanged();
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(null);
    }
  };

  const undo = async (commit: string, label: string) => {
    if (!window.confirm(`Undo "${label}"? Its changes are taken back out of your memory as a new change, which can itself be undone.`)) return;
    setBusy(commit);
    setMessage(null);
    try {
      const r = await api.undoDream(commit);
      if (r.ok) {
        setMessage(`Undone: ${r.filesChanged.length} concept(s) put back.`);
        onMemoryChanged();
        onChanged();
      } else if (r.reason === "conflict") {
        setMessage(`Not undone: these were changed again since, so nothing was changed: ${r.conflicts.join(", ")}`);
      } else if (r.reason === "already_undone") {
        setMessage("Already undone.");
      } else if (r.reason === "forgotten") {
        setMessage(r.message);
      } else if (r.reason === "nothing_to_undo") {
        setMessage("Nothing to undo: that change did not touch any concept.");
      } else if (r.reason === "not_found") {
        setMessage("That change is not in the live memory.");
      } else {
        const x = r as { message?: string; error?: string };
        setMessage(`Not undone: ${x.message ?? x.error ?? JSON.stringify(r)}`);
      }
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(null);
    }
  };

  const commits = status.commits ?? [];
  const runs = (status.history ?? []).slice(0, 5);

  return (
    <div className="mt-10 border-t border-zinc-800 pt-6">
      <div className="flex items-center gap-3">
        <h2 className="flex-1 text-lg font-semibold">Dream history</h2>
        <button
          onClick={dreamNow}
          disabled={busy !== null || status.running}
          className="rounded-lg border border-zinc-700 px-3 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
        >
          {status.running ? "Dreaming…" : "Dream now"}
        </button>
      </div>
      {message && <p className="mt-3 text-sm text-zinc-300">{message}</p>}

      {runs.length > 0 && (
        <div className="mt-4">
          <h3 className="text-xs uppercase tracking-wide text-zinc-500">Recent runs (since the server started)</h3>
          <ul className="mt-2 space-y-1 text-sm text-zinc-300">
            {runs.map((r) => (
              <li key={r.startedAt}>
                <span className="text-zinc-500">{new Date(r.startedAt).toLocaleString()}</span>{" "}
                {r.ran
                  ? r.reviewBranch
                    ? `waiting for review, ${r.filesChanged.length} concept(s)`
                    : `${r.outcome ?? "done"}, ${r.filesChanged.length} concept(s)`
                  : `skipped: ${r.error ?? r.reason ?? "nothing to do"}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-4">
        <h3 className="text-xs uppercase tracking-wide text-zinc-500">Dream changes in your memory</h3>
        {commits.length === 0 ? (
          <p className="mt-2 text-sm text-zinc-500">None yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-zinc-800 text-sm">
            {commits.map((c) => (
              <li key={c.commit} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-zinc-200">{c.message.replace(/^dream: /, "")}</div>
                  <div className="font-mono text-xs text-zinc-500">
                    {c.commit.slice(0, 8)} · {new Date(c.date).toLocaleString()}
                  </div>
                </div>
                <button
                  onClick={() => undo(c.commit, c.message.replace(/^dream: /, ""))}
                  disabled={busy !== null}
                  className="shrink-0 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                >
                  {busy === c.commit ? "Undoing…" : "Undo"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
