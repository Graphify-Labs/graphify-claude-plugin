// Graphify prompt context: an OPT-IN UserPromptSubmit hook for Claude Code.
//
// Off unless GRAPHIFY_PROMPT_CONTEXT=1 and GRAPHIFY_API_TOKEN holds a Graphify workspace
// API token (gfy_mcp_...). When on, and the prompt names code identifiers, it looks them
// up with Graphify's graphify_explore tool for the repository of the current checkout and
// attaches the facts it finds in a <graphify-context> block. Nothing is attached when
// nothing resolves.
//
// It fails open: any problem (off, no token, not a git checkout, offline, timeout, 401, a
// server without graphify_explore, a repository Graphify does not index) ends the hook
// with exit code 0 and no output, so the prompt goes ahead unchanged. It never exits 2,
// which is the code that would block a prompt.
//
// Sent to Graphify, only when on and only when the prompt names identifiers: the
// identifiers (at most 4), repository-relative file paths named in the prompt (at most
// 4), and the repository's owner/name from the origin remote. The prompt text is not sent.

import { readFileSync } from "node:fs";
import { extractLookups } from "./identifiers.mjs";
import { inspectCheckout, tierFor } from "./repository.mjs";
import { callExplore, resolveEndpoint } from "./mcp-client.mjs";
import { renderContext } from "./render.mjs";

export const ENV = {
  enable: "GRAPHIFY_PROMPT_CONTEXT",
  token: "GRAPHIFY_API_TOKEN",
  endpoint: "GRAPHIFY_MCP_URL",
  repository: "GRAPHIFY_REPOSITORY",
  timeout: "GRAPHIFY_PROMPT_CONTEXT_TIMEOUT_MS",
  debug: "GRAPHIFY_PROMPT_CONTEXT_DEBUG",
};

export const DEFAULT_BUDGET_MS = 2500;
const MIN_BUDGET_MS = 300;
// Below the 10 second timeout hooks.json gives Claude Code, so the hook always ends itself.
const MAX_BUDGET_MS = 8000;
const MAX_STDIN_BYTES = 1024 * 1024;

const TOKEN_SHAPE = /^gfy_mcp_[\x21-\x7e]{8,512}$/;
const REPOSITORY_SHAPE = /^(?:[\w.-]+(?:\/[\w.-]+)+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** True only for an explicit opt-in: 1, true, yes or on. Anything else, or unset, is off. */
export function isEnabled(env) {
  return ["1", "true", "yes", "on"].includes(String(env[ENV.enable] ?? "").trim().toLowerCase());
}

export function budgetMs(env) {
  const value = Number.parseInt(String(env[ENV.timeout] ?? ""), 10);
  if (!Number.isFinite(value)) return DEFAULT_BUDGET_MS;
  return Math.min(MAX_BUDGET_MS, Math.max(MIN_BUDGET_MS, value));
}

function pluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "0";
  } catch {
    return "0";
  }
}

/**
 * The hook's stdout for one prompt, or null to attach nothing.
 * @param {object} options
 * @param {() => Promise<string>} options.readInput  the hook input JSON from Claude Code
 * @param {Record<string, string|undefined>} options.env
 * @param {(message: string) => void} [options.log]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function run({ readInput, env, log = () => {}, fetchImpl }) {
  if (!isEnabled(env)) return null; // off by default: no input read, no git, no network
  const token = String(env[ENV.token] ?? "").trim();
  if (!TOKEN_SHAPE.test(token)) {
    log(`${ENV.token} is not set to a Graphify workspace API token (gfy_mcp_...)`);
    return null;
  }
  const endpoint = resolveEndpoint(env[ENV.endpoint]);
  if (!endpoint) {
    log(`${ENV.endpoint} must be an https URL`);
    return null;
  }
  const deadline = Date.now() + budgetMs(env);

  let input;
  try {
    input = JSON.parse(await readInput());
  } catch {
    log("hook input is not JSON");
    return null;
  }
  const prompt = typeof input?.prompt === "string" ? input.prompt : "";
  const lookups = extractLookups(prompt);
  if (lookups.symbols.length === 0) {
    log("the prompt names no code identifiers");
    return null;
  }

  const override = String(env[ENV.repository] ?? "").trim();
  if (override && !REPOSITORY_SHAPE.test(override)) {
    log(`${ENV.repository} must be owner/name or a repository id`);
    return null;
  }
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const checkout = await inspectCheckout(cwd, {
    timeoutMs: Math.max(100, Math.min(1000, deadline - Date.now())),
    repositoryOverride: override || undefined,
  });
  if (!checkout) {
    log("not inside a git checkout");
    return null;
  }
  if (!checkout.repository) {
    log("no origin remote names a repository");
    return null;
  }

  const tier = tierFor(checkout.trackedFiles);
  const args = {
    repository_id: checkout.repository,
    symbols: lookups.symbols.slice(0, tier.maxSymbols),
    limit: tier.limit,
  };
  const files = lookups.files.slice(0, tier.maxFiles);
  if (files.length) args.files = files;

  const explore = await callExplore({
    endpoint,
    token,
    arguments: args,
    deadline,
    version: pluginVersion(),
    fetchImpl,
  });
  if (!explore) {
    log("Graphify returned no usable answer (offline, timed out, signed out, or not indexed)");
    return null;
  }
  const text = renderContext(explore, tier, {
    repository: checkout.repository,
    head: checkout.head,
    directories: lookups.directories,
  });
  if (!text) {
    log("nothing in the prompt resolved in the index");
    return null;
  }
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text },
    suppressOutput: true,
  });
}

function readStdin(timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => reject(new Error("stdin timed out")), timeoutMs);
    process.stdin.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_STDIN_BYTES) {
        clearTimeout(timer);
        reject(new Error("stdin too large"));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export async function main() {
  const env = process.env;
  const debug = env[ENV.debug] === "1";
  const log = debug ? (message) => process.stderr.write(`graphify prompt context: ${message}\n`) : () => {};
  // Hard stop: whatever is still pending, the hook ends quietly once its budget is spent.
  setTimeout(() => process.exit(0), budgetMs(env) + 500).unref();
  try {
    const output = await run({ readInput: () => readStdin(1000), env, log });
    if (output) process.stdout.write(`${output}\n`);
  } catch (error) {
    log(`skipped after an unexpected error: ${error?.message ?? error}`);
  }
  process.exitCode = 0;
}
