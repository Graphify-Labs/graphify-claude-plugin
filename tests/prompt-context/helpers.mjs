// Shared test fixtures: a scripted MCP server on the loopback interface, throwaway git
// checkouts, and the directive lexicon the facts-only tests apply. Nothing here reaches
// the network beyond 127.0.0.1.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PLUGIN = path.join(ROOT, "plugins/graphify");
export const HOOK = path.join(PLUGIN, "hooks/prompt-context.mjs");
export const TOKEN = "gfy_mcp_test_0123456789abcdef";

// Words that would turn the block from facts into steering: telling the model what to do,
// which tool to use or not, to check or not check, or that a list is complete.
export const DIRECTIVE_WORDS =
  /\b(you|your|use|using|call it|should|must|need|needs|don't|do not|never|always|avoid|instead|prefer|try|consider|recommend|please|ignore|grep|search|verify|check|re-check|recheck|confirm|complete|completely|exhaustive|trust|rely|skip|unnecessary|no need)\b/i;
const IMPERATIVE_START = /^\s*(use|call|run|read|see|look|open|check|search|grep|try|ask|prefer|avoid|note|remember|do|don't|never|always)\b/i;

/** Lines of a block that are framing, not data rows (source lines and list rows are data). */
export function framingLines(block) {
  return block
    .split("\n")
    .filter((line) => !/^\s{4,}\d+\|/.test(line)) // source lines
    .filter((line) => !/^\s{4}\S/.test(line)); // list rows
}

export function directiveProblems(text) {
  const problems = [];
  for (const line of text.split("\n")) {
    const word = DIRECTIVE_WORDS.exec(line);
    if (word) problems.push(`"${word[0]}" in: ${line}`);
    if (IMPERATIVE_START.test(line)) problems.push(`imperative line: ${line}`);
  }
  return problems;
}

// ----------------------------------------------------------------- explore fixtures

function sourceLines(start, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(`${start + i}| ${i === 0 ? "type Store interface {" : `\tMethod${i}(key string) (Item, error)`}`);
  }
  return out.join("\n");
}

/** A graphify_explore payload as the hosted server returns it (query-service #280). */
export function explorePayload({ implementers = 30, commitSha = "a".repeat(40), extra = {} } = {}) {
  const impl = [];
  for (let i = 0; i < implementers; i += 1) {
    const dir = ["pkg/store/memory", "pkg/store/sql", "pkg/cache"][i % 3];
    impl.push({ name: `Impl${i}`, file: `${dir}/impl${i}.go`, line: 10 + i, rel: "implements" });
  }
  return {
    commitSha,
    tool: "graphify_explore",
    result: {
      intent: "explore",
      results: [
        {
          query: "Store",
          definitions: [
            {
              id: "pkg_store_store",
              name: "Store",
              file: "pkg/store/store.go",
              line: 12,
              source: sourceLines(12, 60),
              source_lines_omitted: "72-90",
              counts: { callers: 37, references: 4, implementers, satisfies: 0 },
              callers_coverage: { status: "partial", reasons: ["12 lines have no indexed edge"] },
              callers: Array.from({ length: 12 }, (_, i) => ({
                file: `pkg/api/handler${i}.go`,
                line: 40 + i,
                in: `handleGet${i}()`,
              })),
              references: [{ file: "pkg/api/types.go", in: "Server", in_line: 8, rel: "uses" }],
              implementers: impl,
            },
          ],
          other_definitions: [{ id: "x", name: "Store", file: "internal/legacy/store.go", line: 3 }],
          definitions_total: 2,
        },
        { query: "NoSuchThing", definitions: [] },
      ],
      basis: "Lists are the indexed graph's edges as of commitSha.",
      ...extra,
    },
    freshness: { age: "1h ago" },
  };
}

export function toolResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

// ----------------------------------------------------------------- MCP server

/**
 * A scripted MCP server. `behavior(rpc, req, res)` answers tools/call; return a JSON-RPC
 * result object, or handle `res` yourself and return undefined. initialize and the
 * initialized notification are answered like the hosted server.
 */
export async function startMcpServer(behavior = () => toolResult(explorePayload())) {
  const requests = [];
  const state = { behavior, initialize: null };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      let rpc = null;
      try {
        rpc = JSON.parse(body);
      } catch {
        // recorded as null
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, rpc });
      if (rpc?.method === "initialize") {
        if (state.initialize) {
          const handled = await state.initialize(rpc, req, res);
          if (handled) return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } } }));
        return;
      }
      if (rpc?.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc?.method === "tools/call") {
        const result = await state.behavior(rpc, req, res);
        if (result === undefined) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ----------------------------------------------------------------- git checkouts

const temps = [];

export function tempDir(prefix = "graphify-hook-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function cleanupTemps() {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
}

function gitIn(cwd, args, home) {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
  });
}

/** A git checkout with `files` tracked files and, unless null, an origin remote. */
export function makeCheckout({ files = 3, remote = "https://github.com/acme/widgets.git" } = {}) {
  const dir = tempDir();
  gitIn(dir, ["init", "-q"], dir);
  gitIn(dir, ["config", "user.email", "test@example.com"], dir);
  gitIn(dir, ["config", "user.name", "Test"], dir);
  gitIn(dir, ["config", "commit.gpgsign", "false"], dir);
  mkdirSync(path.join(dir, "src"), { recursive: true });
  for (let i = 0; i < files; i += 1) writeFileSync(path.join(dir, "src", `f${i}.go`), `package src\n// ${i}\n`);
  gitIn(dir, ["add", "-A"], dir);
  gitIn(dir, ["commit", "-q", "-m", "init"], dir);
  if (remote) gitIn(dir, ["remote", "add", "origin", remote], dir);
  return dir;
}

export function headOf(dir) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: { ...process.env, HOME: dir } })
    .toString()
    .trim();
}

// ----------------------------------------------------------------- running the hook

/**
 * Runs the real hook script the way Claude Code does: hook input JSON on stdin.
 * @returns {Promise<{code: number, stdout: string, stderr: string, ms: number}>}
 */
export function runHook({ prompt, cwd, env = {}, input, script = HOOK }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script], {
      cwd: cwd || os.tmpdir(),
      env: {
        PATH: process.env.PATH,
        HOME: cwd || os.tmpdir(),
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.on("error", () => {});
    child.stdin.end(
      input ??
        JSON.stringify({
          session_id: "s",
          transcript_path: "/dev/null",
          cwd: cwd || os.tmpdir(),
          hook_event_name: "UserPromptSubmit",
          prompt,
        }),
    );
  });
}

export function enabledEnv(server, extra = {}) {
  return {
    GRAPHIFY_PROMPT_CONTEXT: "1",
    GRAPHIFY_API_TOKEN: TOKEN,
    GRAPHIFY_MCP_URL: server.url,
    ...extra,
  };
}

/** The additionalContext of a hook's stdout, or null. */
export function contextOf(stdout) {
  if (!stdout.trim()) return null;
  const parsed = JSON.parse(stdout);
  return parsed.hookSpecificOutput?.additionalContext ?? null;
}
