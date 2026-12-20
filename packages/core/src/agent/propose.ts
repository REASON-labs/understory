import type { KnowledgeBase } from "../okf/knowledge-base.js";
import { runMutation, type AgentOptions, type MutationOutcome } from "./agent.js";
import { PROPOSAL_TITLE_PREFIX, proposalBody, runInDreamWorktree } from "./dream-review.js";

export interface ProposalResult {
  /** What the agent run did in its throwaway copy of the bundle. */
  outcome: MutationOutcome;
  /**
   * The review the change waits in, when the run succeeded and changed
   * something. Null means nothing was kept: the run failed (and its writes
   * went with the copy) or it had nothing to change.
   */
  review: { id: string; branch: string } | null;
}

/**
 * Run a write instruction (memory_add, memory_update, memory_maintain)
 * without touching the live memory. The agent works in a git worktree of the
 * bundle, and a successful run is kept as a review branch that a human
 * accepts or rejects like a dream review. Used for callers holding a
 * propose-only token, so an agent can suggest changes but cannot make them.
 *
 * A run that fails part-way leaves nothing behind, which is safer than the
 * live path: there a partial run can leave files written.
 */
export async function proposeMutation(
  kb: KnowledgeBase,
  instruction: string,
  /** Agent options; `redoOf` marks the proposal as a redo of that review id (see DreamReviews.redo). */
  options: AgentOptions & { redoOf?: string; redoRoot?: string } = {},
  /** The agent run; injectable for tests, like runDream's. */
  runner: typeof runMutation = runMutation
): Promise<ProposalResult> {
  if (!kb.gitEnabled) {
    throw new Error("proposals need GIT_AUTOCOMMIT=true (a proposal is a git branch waiting for review)");
  }
  const { redoOf, redoRoot, ...agentOptions } = options;
  let outcome!: MutationOutcome;
  const { branch } = await runInDreamWorktree(kb, async (worktreeKb) => {
    outcome = await runner(worktreeKb, instruction, agentOptions);
    const changed = outcome.ok ? outcome.result.filesChanged : [];
    const firstLine = outcome.ok
      ? outcome.result.summary.split("\n").find((l) => l.trim())?.trim() ?? ""
      : "";
    return {
      keep: outcome.ok && changed.length > 0 && outcome.result.commits.length > 0,
      title: `${PROPOSAL_TITLE_PREFIX} ${changed.length} concept(s): ${firstLine.slice(0, 72)}`,
      body: proposalBody(outcome.ok ? outcome.result.summary : "", instruction, redoOf, redoRoot),
    };
  });
  return {
    outcome,
    review: branch ? { id: branch.slice(branch.indexOf("/") + 1), branch } : null,
  };
}
