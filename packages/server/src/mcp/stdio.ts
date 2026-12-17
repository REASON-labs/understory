#!/usr/bin/env node
/**
 * MCP over stdio — register in Claude Code / Claude Desktop:
 *   claude mcp add ustory -e BUNDLE_ROOT=/path/to/bundle \
 *     -e LLM_API_BASE_URL=http://localhost:8080/v1 -e LLM_API_KEY=... \
 *     -e LLM_API_FORMAT=openai -e LLM_MODEL=... \
 *     -- node <repo>/packages/server/dist/mcp/stdio.js
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { KnowledgeBase, resolveFallbackConfig, resolveLlmTimeout, resolveMaxSteps, resolveModelConfig, resolveMutationDeadline } from "@thelibrary/core";
import { buildMcpServer } from "./server.js";

const bundleRoot = process.env.BUNDLE_ROOT;
if (!bundleRoot) {
  console.error("BUNDLE_ROOT env var is required");
  process.exit(1);
}

// Validate LLM config at startup — fail fast with a clear error. stdio's
// only output channel to the user is stderr; stdout is reserved for the
// MCP protocol stream.
try {
  const primaryConfig = resolveModelConfig();
  console.error(
    `[thelibrary] model: ${primaryConfig.format}:${primaryConfig.model || "auto"} @ ${primaryConfig.baseURL}`
  );
  const fallbackConfig = resolveFallbackConfig();
  if (fallbackConfig) {
    console.error(
      `[thelibrary] fallback: ${fallbackConfig.format}:${fallbackConfig.model || "auto"} @ ${fallbackConfig.baseURL}`
    );
  }
} catch (err) {
  console.error(`[thelibrary] LLM configuration error: ${(err as Error).message}`);
  console.error("[thelibrary] Set LLM_API_BASE_URL + LLM_API_KEY + LLM_API_FORMAT + LLM_MODEL.");
  process.exit(1);
}

const llmTimeout = resolveLlmTimeout();
if (llmTimeout.warning) console.error(`[thelibrary] ${llmTimeout.warning}`);
console.error(`[thelibrary] llm timeout: ${process.env.LLM_TIMEOUT && llmTimeout.ms != null ? process.env.LLM_TIMEOUT.trim() : "none"}`);

const maxSteps = resolveMaxSteps();
if (maxSteps.warning) console.error(`[thelibrary] ${maxSteps.warning}`);
console.error(`[thelibrary] agent max steps: ${maxSteps.steps}`);
const mutationDeadline = resolveMutationDeadline();
if (mutationDeadline.warning) console.error(`[thelibrary] ${mutationDeadline.warning}`);
console.error(`[thelibrary] mutation deadline: ${mutationDeadline.ms ? `${Math.round(mutationDeadline.ms / 1000)}s (write-only from 65%, no tools from 90%)` : "none"}`);

const kb = new KnowledgeBase(bundleRoot, {
  gitAutocommit: process.env.GIT_AUTOCOMMIT !== "false",
});

// Fork default: autocommit on, so readiness is checked unless explicitly disabled.
if (process.env.GIT_AUTOCOMMIT !== "false") {
  const gitReady = await kb.ensureGitReady();
  // stderr: stdout is the MCP protocol stream on this transport.
  if (gitReady.ok && gitReady.note) console.error(`[thelibrary] WARNING: ${gitReady.note}`);
  if (!gitReady.ok) {
    console.error(`[thelibrary] git autocommit is on (the default; set GIT_AUTOCOMMIT=false to disable) but cannot work: ${gitReady.reason}`);
    process.exit(1);
  }
  // stderr: stdout is the MCP protocol stream on this transport.
  console.error("[thelibrary] git autocommit: enabled (bundle history is being recorded)");
}

const server = await buildMcpServer(kb);
await server.connect(new StdioServerTransport());
// stdio transport keeps the process alive; logs must go to stderr only.
console.error(`[thelibrary] serving bundle ${bundleRoot} over stdio`);
