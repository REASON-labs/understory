import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  KnowledgeBase,
  runMutation,
  runQueryCached,
  explainConcept,
  formatTree,
  forgottenInText,
  formatForget,
  runForget,
  formatExplanation,
  proposeMutation,
  type MutationOutcome,
  type QueryScope,
} from "@thelibrary/core";
import { mayCallTool, PROPOSE_TOOLS } from "../access.js";
import { buildSeedMemory, seedInstructions } from "./seed.js";

/**
 * Build the OKF MCP server. Each knowledge tool internally drives the LLM
 * agent (OKF spec in its system prompt) against the bundle.
 * Transport-agnostic — used by both the stdio bin and the HTTP endpoint.
 *
 * Seed memory: a session-start overview of what the KB contains, injected via
 * BOTH channels that reach the client LLM — the initialize `instructions`
 * field (standards channel) and the memory_query tool description (universal
 * fallback; every tool-calling client loads descriptions). Without it the
 * client model has no signal that memory might hold an answer.
 */
// Behaviour hints for clients (and their permission prompts). They describe the
// tool; they are not a security boundary. That is the read-only token.
const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;
const ADDITIVE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// Appended to the write tools' descriptions for a propose-only caller.
const PROPOSE_NOTE =
  "\n\nPROPOSE-ONLY ACCESS: this change is not applied. It is made in a copy of the memory and waits " +
  "as a review until a human accepts it, so it will not show up in queries until then.";
/**
 * Most tags a filter may name. The limit is what lets zod (4.6.6 or later)
 * refuse an oversized array at once: without one it checks every element and
 * reports each bad one, so a large array of bad values in a small request
 * became a reply of many megabytes (GHSA-mrhx-c7xc-m3w5).
 */
const MAX_TAGS = 50;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

export async function buildMcpServer(
  kb: KnowledgeBase,
  abortSignal?: AbortSignal,
  options: {
    readOnly?: boolean;
    /**
     * Propose-only caller: the read tools plus memory_add, memory_update and
     * memory_maintain, whose changes wait as a review instead of landing.
     */
    propose?: boolean;
  } = {}
): Promise<McpServer> {
  // Seed generation must never prevent the server from starting — a missing
  // or empty bundle root degrades to a minimal seed, not a crash.
  const seed = await buildSeedMemory(kb).catch((err: Error) => {
    console.error(`[thelibrary] seed generation failed: ${err.message}`);
    return "(memory overview unavailable — the bundle may be empty or unreadable; memory_status can diagnose)";
  });

  const queryDescription = (s: string) =>
    `Ask a natural-language question. An internal agent searches the OKF knowledge base, ` +
    `reads relevant concepts, and answers with cited bundle paths.\n\n` +
    `CURRENT MEMORY OVERVIEW:\n${s}`;

  const server = new McpServer(
    { name: "thelibrary", version: "0.1.0" },
    { instructions: seedInstructions(seed) }
  );

  // Restricted access: register every tool, then disable the ones the caller
  // may not use, so tools/list shows only what it may use and a call is refused.
  const access = options.propose ? "propose" : options.readOnly ? "read" : "full";
  const registerAll = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: never, cb: never) => {
    const c = config as { description?: string };
    const proposing = access === "propose" && PROPOSE_TOOLS.has(name);
    const shown = proposing ? ({ ...c, description: `${c.description ?? ""}${PROPOSE_NOTE}` } as never) : config;
    const tool = registerAll(name, shown, cb);
    if (!mayCallTool(access, name)) tool.disable();
    return tool;
  }) as typeof server.registerTool;

  const queryTool = server.registerTool(
    "memory_query",
    {
      title: "Query the knowledge base",
      annotations: READ_ONLY,
      description: queryDescription(seed),
      inputSchema: {
        question: z.string().describe("The question to answer"),
        // These mirror the filters the internal agent's search tool has always
        // had. Before this, they were reachable only by the inner agent's own
        // choice, so an external caller could ask for precision but not get it.
        type: z
          .string()
          .optional()
          .describe(
            "Restrict the search to concepts of this exact type (see memory_status for the types in use)"
          ),
        tags: z
          .array(z.string())
          .max(MAX_TAGS)
          .optional()
          .describe("Restrict to concepts carrying ALL of these tags"),
        directory: z
          .string()
          .optional()
          .describe(
            'Restrict to one directory subtree, bundle-relative, e.g. "/services". Also shrinks the context the internal agent works from.'
          ),
      },
    },
    async ({ question, type, tags, directory }) => {
      const refused = dotDirectory(directory);
      if (refused) return refused;
      const scope = buildScope({ type, tags, directory });
      const { answer, source } = await runQueryCached(kb, question, {
        ...(scope ? { scope } : {}),
        abortSignal,
      });
      const marker = source === "cache" ? "\n\n(cached answer)" : source === "hot" ? "\n\n(hot memory)" : "";
      const scopeNote = scope ? `\n\n(scoped: ${describeScope(scope)})` : "";
      return {
        content: [{ type: "text", text: `${answer}${marker}${scopeNote}` }],
      };
    }
  );

  /**
   * Re-derive the seed after a mutation and push it into memory_query's
   * description; RegisteredTool.update() emits tools/list_changed so
   * long-lived (stdio) sessions see the fresh overview. Best-effort — a
   * refresh failure must never fail the mutation that triggered it.
   * (Instructions can't be updated mid-session; they refresh per session.)
   */
  const refreshSeed = async () => {
    try {
      const fresh = await buildSeedMemory(kb);
      queryTool.update({ description: queryDescription(fresh) });
    } catch (err) {
      console.error(`[thelibrary] seed refresh failed: ${(err as Error).message}`);
    }
  };

  /**
   * Refuse input that mentions a forgotten source. The tombstone is also
   * enforced in the write tools, but only when a model cites the source;
   * checking the instruction itself closes the uncited-restatement gap.
   */
  const forgottenInputResponse = async (text: string) => {
    const hits = await forgottenInText(kb.bundle.root, text);
    if (hits.length === 0) return null;
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Refusing: this mentions source(s) that were forgotten at the owner's request: ${hits.join(", ")}. ` +
            `Nothing was written. To allow them again, remove the matching entries from .forgotten.json in the bundle.`,
        },
      ],
      isError: true,
    };
  };

  const mutationOutcomeResponse = (outcome: MutationOutcome) => {
    if (outcome.ok) {
      const { summary, filesChanged } = outcome.result;
      return {
        content: [
          {
            type: "text" as const,
            text: `${summary}\n\nFiles changed:\n${filesChanged.map((f) => `- ${f}`).join("\n") || "- none"}`,
          },
        ],
      };
    }
    if (outcome.status === "partial") {
      return {
        content: [
          {
            type: "text" as const,
            text: `⚠ Partial mutation: ${outcome.filesChanged.length} file(s) written before failure.\nFiles: ${outcome.filesChanged.join(", ")}\nError: ${outcome.error}`,
          },
        ],
      };
    }
    if (outcome.status === "rolled_back") {
      return {
        content: [
          {
            type: "text" as const,
            text: `Mutation failed and was rolled back; no changes were kept (${outcome.filesReverted.length} file(s) restored).\nError: ${outcome.error}`,
          },
        ],
        isError: true,
      };
    }
    return {
      content: [{ type: "text" as const, text: `Mutation failed: ${outcome.error}` }],
      isError: true,
    };
  };

  /** Propose-only: run the write in a copy of the bundle and report the review it waits in. */
  const proposalResponse = async (instruction: string) => {
    try {
      const { outcome, review } = await proposeMutation(kb, instruction, { abortSignal });
      if (!outcome.ok) return mutationOutcomeResponse(outcome);
      const files = outcome.result.filesChanged.map((f) => `- ${f}`).join("\n") || "- none";
      if (!review) {
        return {
          content: [
            { type: "text" as const, text: `${outcome.result.summary}\n\nNothing changed, so there is nothing to review.` },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text:
              `PROPOSED, NOT APPLIED. Review ${review.id} waits for a human to accept or reject it; ` +
              `until then the memory is unchanged.\n\n${outcome.result.summary}\n\nFiles in the proposal:\n${files}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Cannot propose: ${(err as Error).message}` }],
        isError: true,
      };
    }
  };

  /** Run a write instruction: for real, or as a proposal for a propose-only caller. */
  const mutate = async (instruction: string) => {
    if (options.propose) return proposalResponse(instruction);
    const outcome = await runMutation(kb, instruction, { abortSignal });
    await refreshSeed();
    return mutationOutcomeResponse(outcome);
  };

  server.registerTool(
    "memory_add",
    {
      title: "Add knowledge",
      annotations: ADDITIVE,
      description:
        "Provide free-form knowledge (facts, docs, decisions, runbooks). An internal agent searches for overlap, then creates or extends OKF concepts; indexes and the update log are maintained automatically.",
      inputSchema: {
        content: z.string().describe("The knowledge to record, in any prose form"),
        suggested_path: z
          .string()
          .optional()
          .describe('Optional bundle path hint, e.g. "/apis/payments.md"'),
      },
    },
    async ({ content, suggested_path }) => {
      const refused = await forgottenInputResponse(content);
      if (refused) return refused;
      // Wrap the payload as an explicit directive. Bare content (e.g. a plain
      // fact like "The user's name is Anirban Kar.") otherwise reads as a chat
      // message and the agent replies conversationally instead of persisting it.
      const instruction =
        `Persist the following knowledge into the knowledge base. First search for ` +
        `related or owning concepts. If this is an attribute or detail of an ` +
        `existing concept, patch it into that concept rather than creating a new ` +
        `one. Only a distinct stand-alone entity or substantial topic gets its own ` +
        `concept — and then you must also patch the related existing concepts to ` +
        `link back to it. This is content to store, not a message to answer — you ` +
        `must use the write tools.\n\n` +
        `KNOWLEDGE TO RECORD:\n${content}` +
        (suggested_path ? `\n\nIf it fits, place new content at ${suggested_path}.` : "");
      return mutate(instruction);
    }
  );

  server.registerTool(
    "memory_update",
    {
      title: "Update knowledge",
      annotations: DESTRUCTIVE,
      description:
        "Instruct a change to existing knowledge (correct a fact, deprecate a concept, restructure). An internal agent locates the concepts and applies targeted edits.",
      inputSchema: {
        instruction: z.string().describe("What to change, in natural language"),
      },
    },
    async ({ instruction }) => {
      const refused = await forgottenInputResponse(instruction);
      if (refused) return refused;
      return mutate(instruction);
    }
  );

  server.registerTool(
    "memory_status",
    {
      title: "Knowledge base status",
      annotations: READ_ONLY,
      description:
        "Deterministic (no LLM): bundle statistics and OKF conformance report.",
      inputSchema: {},
    },
    async () => {
      const [report, lint, types] = await Promise.all([kb.validate(), kb.lint(), kb.listTypes()]);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                conformant: report.conformant,
                concepts: report.conceptCount,
                directories: report.directoryCount,
                types,
                errors: report.issues.filter((i) => i.severity === "error"),
                warnings: report.issues.filter((i) => i.severity === "warning").length,
                graph: {
                  links: lint.linkCount,
                  orphans: lint.orphans.length,
                  brokenLinks: lint.brokenLinks.length,
                  healthy: lint.healthy,
                },
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "memory_explain",
    {
      title: "Explain a concept",
      annotations: READ_ONLY,
      description:
        "Deterministic (no LLM): why the knowledge base holds a concept — its recorded sources (with the agent run that wrote it), its change history, and what links to and from it. Use it to check where a fact came from before relying on it. Gaps in the evidence are reported, not guessed.",
      inputSchema: {
        path: z.string().describe('Bundle path of the concept, e.g. "/services/billing.md"'),
      },
    },
    async ({ path }) => {
      try {
        const explanation = await explainConcept(kb, path);
        return { content: [{ type: "text", text: formatExplanation(explanation) }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Cannot explain ${path}: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  /**
   * Model-free reads (search, read, list). memory_query routes every question
   * through the internal agent, which costs a model call and, on a local
   * model, seconds to minutes. An agent that only needs to find or quote a
   * concept can use these instead: plain keyword search and file reads, the
   * same ones the internal agent uses, answered at once.
   */
  server.registerTool(
    "memory_search",
    {
      title: "Search concepts (no model)",
      annotations: READ_ONLY,
      description:
        "Deterministic (no LLM), instant: keyword search over the knowledge base. Returns ranked concepts with path, type, title, description and a snippet. Matching is literal, not semantic, so try synonyms before concluding something is absent; use memory_query for a reasoned answer. Read a hit in full with memory_read.",
      inputSchema: {
        query: z.string().describe("Keywords. May be empty when filtering by type, tags or directory only."),
        type: z.string().optional().describe("Exact concept type filter"),
        tags: z.array(z.string()).max(MAX_TAGS).optional().describe("Require ALL of these tags"),
        directory: z.string().optional().describe('Restrict to one directory subtree, e.g. "/services"'),
        limit: z.number().int().min(1).max(50).optional().describe("Most hits to return (default 10, max 50)"),
      },
    },
    async ({ query, type, tags, directory, limit }) => {
      const refused = dotDirectory(directory);
      if (refused) return refused;
      const scope = buildScope({ type, tags, directory });
      const hits = await kb.search(query, { ...(scope ?? {}), limit: limit ?? 10 });
      if (hits.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                `No keyword matches for "${query}"${scope ? ` (scoped: ${describeScope(scope)})` : ""}. ` +
                `The search is literal: try other words, list the layout with memory_list, or ask memory_query.`,
            },
          ],
        };
      }
      return { content: [{ type: "text", text: JSON.stringify(hits, null, 2) }] };
    }
  );

  server.registerTool(
    "memory_read",
    {
      title: "Read a concept (no model)",
      annotations: READ_ONLY,
      description:
        "Deterministic (no LLM), instant: one concept in full, frontmatter and markdown body, exactly as stored. Use memory_explain to see where its facts came from.",
      inputSchema: {
        path: z.string().describe('Bundle path of the concept, e.g. "/services/billing.md"'),
      },
    },
    async ({ path }) => {
      // Concepts only: never a dotfile or a dot-folder (.git config can hold
      // remote credentials; .traces and .forgotten.json are internal state).
      if (!path.endsWith(".md") || path.split(/[\\/]/).some((seg) => seg.startsWith("."))) {
        return {
          content: [{ type: "text", text: `Cannot read ${path}: only concept files (.md, outside dot-folders) can be read.` }],
          isError: true,
        };
      }
      try {
        const c = await kb.readConcept(path);
        return {
          content: [
            { type: "text", text: JSON.stringify({ path: c.path, frontmatter: c.frontmatter, body: c.body }, null, 2) },
          ],
        };
      } catch (err) {
        return { content: [{ type: "text", text: `Cannot read ${path}: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "memory_list",
    {
      title: "List the layout (no model)",
      annotations: READ_ONLY,
      description:
        "Deterministic (no LLM), instant: the directory tree with each concept's file name and type. Pass a directory to list one subtree; use memory_search or memory_read for titles and content.",
      inputSchema: {
        directory: z.string().optional().describe('Directory to list, e.g. "/services". Default: the whole bundle.'),
      },
    },
    async ({ directory }) => {
      const refused = dotDirectory(directory);
      if (refused) return refused;
      try {
        return { content: [{ type: "text", text: formatTree(await kb.listTree(directory?.trim() || "/")) }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Cannot list ${directory}: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "memory_forget",
    {
      title: "Forget a source or concept",
      annotations: DESTRUCTIVE,
      description:
        "Retract knowledge at the owner's request and everything derived from it: concepts whose only provenance is the target are deleted, mixed ones are rewritten, run traces are deleted, caches are cleared, and the source is tombstoned so it cannot be cited again. Give exactly one of source (URL, trace:<id>, or bundle path) or path. DEFAULTS TO A DRY RUN that only lists what would change; call again with dry_run=false to apply. Git history is not rewritten.",
      inputSchema: {
        source: z.string().optional().describe("A source ref recorded in concept sources (URL, trace:<id>, bundle path)"),
        path: z.string().optional().describe('A concept to forget, e.g. "/people/alice.md"'),
        dry_run: z.boolean().optional().describe("Default true. Set false to actually apply."),
      },
    },
    async ({ source, path, dry_run }) => {
      try {
        const result = await runForget(kb, { source, path }, { dryRun: dry_run !== false });
        if (result.status === "forgotten") await refreshSeed();
        return {
          content: [{ type: "text", text: formatForget(result) }],
          isError: result.status === "aborted",
        };
      } catch (err) {
        return { content: [{ type: "text", text: `Cannot forget: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "memory_maintain",
    {
      title: "Maintain / repair memory",
      annotations: DESTRUCTIVE,
      description:
        "Health-check and repair the knowledge graph: an internal agent wires orphaned concepts (nothing links to them) into related concepts and fixes broken links. Run periodically to counter drift. No-op when the graph is already healthy.",
      inputSchema: {},
    },
    async () => {
      const before = await kb.lint();
      if (before.healthy) {
        return {
          content: [
            {
              type: "text",
              text: `Memory is healthy — ${before.conceptCount} concepts, ${before.linkCount} links, no orphans, no broken links. Nothing to repair.`,
            },
          ],
        };
      }

      const orphanList =
        before.orphans.map((o) => `- ${o.path}${o.title ? ` (${o.title})` : ""}`).join("\n") ||
        "(none)";
      const brokenList =
        before.brokenLinks.map((b) => `- ${b.path} → ${b.target} (missing)`).join("\n") ||
        "(none)";
      const instruction =
        `Repair the knowledge graph. This is a maintenance task — use the write tools.\n\n` +
        `ORPHANED CONCEPTS (no other concept links to them). For each, read it and the ` +
        `concepts it relates to, then wire it in: patch a genuinely related concept to ` +
        `reference it, and/or add outbound links from it to related concepts. Do NOT ` +
        `invent relationships that don't exist — if an orphan genuinely relates to ` +
        `nothing, leave it.\n${orphanList}\n\n` +
        `BROKEN LINKS (target does not exist). Fix the path if the target was renamed/moved, ` +
        `or remove the link if the target is gone.\n${brokenList}\n\n` +
        `Follow the enrich / link-both-ways rules. Read concepts before editing.`;

      // A proposal leaves the live graph as it was, so there is no after.
      if (options.propose) return proposalResponse(instruction);
      const outcome = await runMutation(kb, instruction, { abortSignal });
      await refreshSeed();
      if (!outcome.ok) return mutationOutcomeResponse(outcome);
      const { summary, filesChanged } = outcome.result;
      const after = await kb.lint();
      return {
        content: [
          {
            type: "text",
            text:
              `${summary}\n\n` +
              `Graph health: orphans ${before.orphans.length} → ${after.orphans.length}, ` +
              `broken links ${before.brokenLinks.length} → ${after.brokenLinks.length}.\n` +
              `Files changed:\n${filesChanged.map((f) => `- ${f}`).join("\n") || "- none"}`,
          },
        ],
      };
    }
  );

  return server;
}

/**
 * Build a QueryScope from the tool arguments, or null when nothing meaningful
 * was supplied. Returning null rather than an empty object matters: an empty
 * scope would still change the cache key and still suppress hot-memory Q&A
 * reuse, penalising every unscoped caller for no benefit.
 */
/**
 * Dot-folders (.git, .traces, ...) hold internal state, not concepts: a
 * directory argument pointing into one is refused, as memory_read refuses
 * a dot path.
 */
function dotDirectory(directory: string | undefined) {
  if (!directory || !directory.split(/[\\/]/).some((seg) => seg.startsWith("."))) return null;
  return {
    content: [{ type: "text" as const, text: `Cannot use ${directory}: folders starting with "." are internal, not memory.` }],
    isError: true,
  };
}

function buildScope(args: {
  type?: string;
  tags?: string[];
  directory?: string;
}): QueryScope | null {
  const type = args.type?.trim() || undefined;
  const tags = args.tags?.map((t) => t.trim()).filter(Boolean);
  const directory = args.directory?.trim() || undefined;
  if (!type && !tags?.length && !directory) return null;
  return { type, tags: tags?.length ? tags : undefined, directory };
}

/** Human-readable scope, echoed back so the caller can see it was applied. */
function describeScope(scope: QueryScope): string {
  return [
    scope.type ? `type=${scope.type}` : null,
    scope.tags?.length ? `tags=${scope.tags.join("+")}` : null,
    scope.directory ? `directory=${scope.directory}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}
