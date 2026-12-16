import {
  parseDuration,
  resolveDreamMaxChanges,
  resolveDreamMode,
  resolveDreamSignals,
  runDream,
  type DreamReport,
  type KnowledgeBase,
} from "@understory/core";

const MIN_INTERVAL_MS = 5 * 60_000;
const MAX_HISTORY = 20;

export interface DreamRunRecord {
  startedAt: string;
  durationMs: number;
  ran: boolean;
  outcome?: DreamReport["outcome"];
  reason?: string;
  summary?: string;
  filesChanged: string[];
  signals: { kind: string; count: number }[];
  suppressed: { kind: string; count: number }[];
  error?: string;
  /** Git commits this run made, oldest first. */
  commits?: string[];
  /** Undoes exactly this run; run it in the bundle directory. */
  revertCommand?: string;
  /** DREAM_MODE=review: the branch awaiting accept or reject. */
  reviewBranch?: string;
  /** Which memory ran, when several are hosted (profiles). */
  label?: string;
}

export interface DreamStatus {
  enabled: boolean;
  /** Raw DREAM_INTERVAL as configured, for echoing back to the operator. */
  interval: string | null;
  intervalMs: number | null;
  clamped: boolean;
  signals: string[];
  /** DREAM_MAX_CHANGES: concepts one dream may change before it is rolled back. */
  maxChanges: number;
  /** DREAM_MODE: "apply" commits live; "review" leaves a dream/* branch to accept. */
  mode: string;
  running: boolean;
  nextRunAt: string | null;
  lastRun: DreamRunRecord | null;
  history: DreamRunRecord[];
}

/**
 * In-memory run history. Dreams write traces like any other mutation, but a
 * trace answers "what did this run do" — not "has it been running at all, and
 * how often does it fail". That second question is the one you have while
 * dialing the feature in, and there was no way to ask it.
 *
 * Deliberately not persisted: it describes this process's behaviour, and a
 * stale history read from disk after a restart would be misleading.
 */
/**
 * A run record plus which memory it belongs to. `root` is the bundle path and
 * never leaves this module: with profiles one process dreams for several
 * memories, and a caller must only ever see the runs of its own.
 */
type StoredRun = DreamRunRecord & { root?: string };
const history: StoredRun[] = [];
let state = {
  enabled: false,
  interval: null as string | null,
  intervalMs: null as number | null,
  clamped: false,
  running: false,
  nextRunAt: null as number | null,
};

/**
 * @param root the bundle the caller may see. Without it every memory's runs are
 *   returned (operator/test view); the HTTP API always passes the caller's own.
 */
export function getDreamStatus(root?: string): DreamStatus {
  const visible = (root === undefined ? history : history.filter((r) => r.root === root)).map(
    ({ root: _root, ...run }): DreamRunRecord => run
  );
  let signals: string[] = [];
  let signalError: string | undefined;
  try {
    signals = [...resolveDreamSignals()].sort();
  } catch (err) {
    signalError = (err as Error).message;
  }
  return {
    enabled: state.enabled,
    interval: state.interval,
    intervalMs: state.intervalMs,
    clamped: state.clamped,
    signals: signalError ? [`(invalid: ${signalError})`] : signals,
    maxChanges: resolveDreamMaxChanges().limit,
    mode: safeMode(),
    running: state.running,
    nextRunAt: state.nextRunAt ? new Date(state.nextRunAt).toISOString() : null,
    lastRun: visible[0] ?? null,
    history: visible,
  };
}

/** Test hook. */
export function resetDreamState(): void {
  history.length = 0;
  state = {
    enabled: false,
    interval: null,
    intervalMs: null,
    clamped: false,
    running: false,
    nextRunAt: null,
  };
}

function record(entry: StoredRun): void {
  history.unshift(entry);
  // Capped per memory, so one busy profile cannot push out another's history.
  let n = 0;
  for (let i = 0; i < history.length; i++) {
    if (history[i].root === entry.root && ++n > MAX_HISTORY) history.splice(i--, 1);
  }
}

/** A memory the dreamer should consolidate; `label` names it in the logs. */
export interface DreamTarget {
  kb: KnowledgeBase;
  label: string | null;
}

/**
 * Background dreamer: runs a consolidation pass every DREAM_INTERVAL
 * (e.g. "6h"). Opt-in — unset means no background token spend. The first
 * run happens one interval after boot (or DREAM_FIRST_RUN, at least a
 * minute), never at startup. With several
 * memories hosted, they are dreamed one after another, never in parallel:
 * a local model serves one run at a time.
 */
export function startDreamer(targets: () => Promise<DreamTarget[]>): void {
  const raw = process.env.DREAM_INTERVAL;
  const interval = parseDuration(raw);
  if (!interval) {
    if (raw) console.error(`[understory] invalid DREAM_INTERVAL "${raw}" — dreaming disabled`);
    else console.log("[understory] dreaming: disabled (set DREAM_INTERVAL, e.g. 6h, to enable)");
    return;
  }

  // Validate the signal config at startup rather than discovering a typo one
  // interval later, when the run silently does less than expected.
  let signals: string[];
  try {
    signals = [...resolveDreamSignals()].sort();
  } catch (err) {
    console.error(`[understory] dreaming disabled: ${(err as Error).message}`);
    return;
  }
  if (signals.length === 0) {
    console.error("[understory] dreaming disabled: DREAM_SIGNALS enables nothing");
    return;
  }

  let mode: string;
  try {
    mode = resolveDreamMode();
  } catch (err) {
    console.error(`[understory] dreaming disabled: ${(err as Error).message}`);
    return;
  }
  const maxChanges = resolveDreamMaxChanges();
  if (maxChanges.warning) console.error(`[understory] ${maxChanges.warning}`);

  const every = Math.max(interval, MIN_INTERVAL_MS);
  const clamped = every !== interval;
  console.log(
    `[understory] dreaming: every ${raw}${clamped ? " (clamped to 5m minimum)" : ""} — signals: ${signals.join(", ")}; at most ${maxChanges.limit} concepts changed per run` +
      (mode === "review" ? "; REVIEW mode: changes wait on a dream/* branch for accept or reject" : "")
  );
  if (!signals.includes("duplicates")) {
    console.log(
      "[understory] dreaming: duplicate-merge is OFF (it is the only signal that deletes; enable with DREAM_SIGNALS=all)"
    );
  }

  state = {
    enabled: true,
    interval: raw ?? null,
    intervalMs: every,
    clamped,
    running: false,
    nextRunAt: Date.now() + every,
  };

  // The first dream runs DREAM_FIRST_RUN after boot (default: one interval),
  // then every interval after the previous one started.
  const first = resolveFirstRun(every);
  state = { ...state, nextRunAt: Date.now() + first };
  if (first !== every) {
    console.log(`[understory] dreaming: first run ${Math.round(first / 1000)}s after start (DREAM_FIRST_RUN)`);
  }

  const tick = async () => {
    state.nextRunAt = Date.now() + every;
    schedule(every);
    if (state.running) return; // never overlap dreams (a "Dream now" may be running)
    await dreamPass(targets);
  };
  const schedule = (ms: number) => {
    const timer = setTimeout(() => void tick(), ms);
    timer.unref(); // never keep the process alive just to dream
  };
  schedule(first);
}

/**
 * DREAM_FIRST_RUN: how long after start the first dream runs. Unset means one
 * interval, as before. A typo is reported and ignored, not a reason to stop
 * dreaming.
 */
function resolveFirstRun(every: number): number {
  const raw = process.env.DREAM_FIRST_RUN?.trim();
  if (!raw) return every;
  const ms = parseDuration(raw);
  if (ms == null) {
    console.error(`[understory] invalid DREAM_FIRST_RUN "${raw}" — first dream after one interval`);
    return every;
  }
  return Math.max(ms, 60_000); // at least a minute, so a restart loop cannot dream in a loop
}

/**
 * Dream each memory once, one after another, recording each run. The running
 * flag is set before the first await, so a "Dream now" and a scheduled pass
 * can never both get past their `state.running` check.
 */
async function dreamPass(list: () => Promise<DreamTarget[]>): Promise<void> {
  state.running = true;
  try {
    let targets: DreamTarget[];
    try {
      targets = await list();
    } catch (err) {
      // Listing the memories itself failed.
      const message = (err as Error).message;
      record({
        startedAt: new Date().toISOString(),
        durationMs: 0,
        ran: false,
        reason: "threw",
        filesChanged: [],
        signals: [],
        suppressed: [],
        error: message,
      });
      console.error(`[understory] dream failed: ${message}`);
      return;
    }
    // One memory after another: a local model serves one run at a time.
    for (const { kb, label } of targets) await dreamOne(kb, label);
  } finally {
    state.running = false;
  }
}

/**
 * "Dream now": run one memory's dream at once, in the background, sharing the
 * schedule's guard so two dreams never overlap. Works whether or not
 * DREAM_INTERVAL is set; it follows DREAM_MODE, DREAM_SIGNALS and the rest
 * like a scheduled run, and lands in the same history.
 */
export function startDreamNow(target: DreamTarget): { started: true } | { started: false; reason: string } {
  if (state.running) return { started: false, reason: "a dream is running now" };
  void dreamPass(async () => [target]).catch((err: Error) => console.error(`[understory] dream now failed: ${err.message}`));
  return { started: true };
}

async function dreamOne(kb: KnowledgeBase, label: string | null): Promise<void> {
  const tag = label ? ` [${label}]` : "";
  const memStart = new Date();
  const memT0 = Date.now();
  try {
    const report = await runDream(kb);
    record({
      startedAt: memStart.toISOString(),
      durationMs: Date.now() - memT0,
      ran: report.ran,
      outcome: report.outcome,
      reason: report.reason,
      summary: report.summary,
      filesChanged: report.filesChanged ?? [],
      signals: report.signals?.map((s) => ({ kind: s.kind, count: s.count })) ?? [],
      suppressed: report.suppressed ?? [],
      ...(label ? { label } : {}),
      root: kb.bundle.root,
      ...commitFields(report.commits),
      ...(report.review ? { reviewBranch: report.review.branch } : {}),
    });
    if (!report.ran) {
      console.log(`[understory] dream skipped${tag}: ${report.reason}`);
    } else if (report.review) {
      console.log(
        `[understory] dream ready for review${tag}: ${report.review.branch}, ${report.filesChanged?.length ?? 0} concept(s) — see /api/dream/reviews`
      );
    } else if (report.outcome === "success") {
      console.log(
        `[understory] dream complete${tag}: ${report.filesChanged?.length ?? 0} file(s) changed — ${truncate(report.summary ?? "", 200)}`
      );
    } else {
      // Anything other than success is worth stderr: this ran unattended.
      console.error(
        `[understory] dream ${report.outcome}${tag}: ${truncate(report.summary ?? "", 200)}`
      );
    }
  } catch (err) {
    const message = (err as Error).message;
    record({
      startedAt: memStart.toISOString(),
      durationMs: Date.now() - memT0,
      ran: false,
      reason: "threw",
      filesChanged: [],
      signals: [],
      suppressed: [],
      error: message,
      ...(label ? { label } : {}),
      root: kb.bundle.root,
    });
    console.error(`[understory] dream failed${tag}: ${message}`);
  }
}

function safeMode(): string {
  try {
    return resolveDreamMode();
  } catch (err) {
    return `(invalid: ${(err as Error).message})`;
  }
}

function commitFields(commits: string[] | undefined): Pick<DreamRunRecord, "commits" | "revertCommand"> {
  if (!commits || commits.length === 0) return {};
  // A dream holds the bundle write lock for its whole run, so its commits are
  // contiguous: one range revert undoes exactly this run.
  const first = commits[0];
  const last = commits[commits.length - 1];
  return { commits, revertCommand: `git revert --no-edit ${first}^..${last}` };
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
