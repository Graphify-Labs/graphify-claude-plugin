// End-to-end: the real hook script, run as Claude Code runs it, against a scripted MCP
// server on 127.0.0.1 and throwaway git checkouts.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  TOKEN,
  cleanupTemps,
  contextOf,
  directiveProblems,
  enabledEnv,
  explorePayload,
  framingLines,
  headOf,
  makeCheckout,
  runHook,
  startMcpServer,
  tempDir,
  toolResult,
} from "./helpers.mjs";

const PROMPT = "Who implements `Store`, and where is NoSuchThing defined? My secret plan is in this sentence.";

let server;
let small;
let medium;

before(async () => {
  server = await startMcpServer();
  small = makeCheckout({ files: 3 });
  medium = makeCheckout({ files: 450 });
});

after(async () => {
  await server.close();
  cleanupTemps();
});

function reset(behavior = () => toolResult(explorePayload({ commitSha: headOf(medium) }))) {
  server.requests.length = 0;
  server.state.behavior = behavior;
  server.state.initialize = null;
}

function toolCalls() {
  return server.requests.filter((r) => r.rpc?.method === "tools/call");
}

function assertSilent(result) {
  assert.equal(result.code, 0, `exit code ${result.code}, stderr: ${result.stderr}`);
  assert.equal(result.stdout, "", "nothing is attached");
}

describe("default off", () => {
  test("with nothing set, the hook sends nothing and attaches nothing", async () => {
    reset();
    const result = await runHook({ prompt: PROMPT, cwd: medium, env: { GRAPHIFY_MCP_URL: server.url } });
    assertSilent(result);
    assert.equal(server.requests.length, 0);
  });

  test("a token alone does not turn it on", async () => {
    reset();
    const result = await runHook({
      prompt: PROMPT,
      cwd: medium,
      env: { GRAPHIFY_API_TOKEN: TOKEN, GRAPHIFY_MCP_URL: server.url },
    });
    assertSilent(result);
    assert.equal(server.requests.length, 0);
  });

  for (const value of ["0", "false", "off", "no", "", "enabled", "2"]) {
    test(`GRAPHIFY_PROMPT_CONTEXT=${JSON.stringify(value)} stays off`, async () => {
      reset();
      const result = await runHook({
        prompt: PROMPT,
        cwd: medium,
        env: enabledEnv(server, { GRAPHIFY_PROMPT_CONTEXT: value }),
      });
      assertSilent(result);
      assert.equal(server.requests.length, 0);
    });
  }
});

describe("opted in", () => {
  test("attaches a bounded facts block for identifiers the index resolves", async () => {
    reset();
    const result = await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    const block = parsed.hookSpecificOutput.additionalContext;
    assert.match(block, /^<graphify-context repository="acme\/widgets" index-commit="[0-9a-f]{12}" size-tier="medium">\n/);
    assert.match(block, /\n<\/graphify-context>$/);
    assert.equal(block.match(/<graphify-context/g).length, 1);
    assert.match(block, /- Store pkg\/store\/store\.go:12/);
    assert.match(block, /callers \(37, 10 listed\):/);
    assert.match(block, /Checkout HEAD equals the index commit\./);
    assert.match(block, /No definition in the index for: `NoSuchThing`/);
  });

  test("sends only identifiers, file paths and the repository, never the prompt", async () => {
    reset();
    await runHook({
      prompt: `${PROMPT} See pkg/store/store.go and tests/test_store.py.`,
      cwd: medium,
      env: enabledEnv(server),
    });
    const calls = toolCalls();
    assert.equal(calls.length, 1);
    const { name, arguments: args } = calls[0].rpc.params;
    assert.equal(name, "graphify_explore");
    assert.deepEqual(args, {
      repository_id: "acme/widgets",
      symbols: ["Store", "NoSuchThing"],
      limit: 10,
      files: ["pkg/store/store.go"],
    });
    for (const request of server.requests) {
      assert.doesNotMatch(request.body, /secret plan/);
      assert.doesNotMatch(request.body, /test_store/);
    }
    assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[0].headers["mcp-session-id"], "session-1");
  });

  test("the block carries facts only: no directive or steering language", async () => {
    reset();
    const result = await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) });
    const block = contextOf(result.stdout);
    assert.ok(block);
    assert.deepEqual(directiveProblems(framingLines(block).join("\n")), []);
    // The fixture's own data is neutral too, so the whole block passes as well.
    assert.deepEqual(directiveProblems(block), []);
  });

  test("reads an event-stream answer", async () => {
    reset((rpc, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: toolResult(explorePayload()) })}\n\n`);
      return undefined;
    });
    const result = await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) });
    assert.match(contextOf(result.stdout), /- Store pkg\/store\/store\.go:12/);
  });

  test("states a different checkout HEAD as a fact", async () => {
    reset(() => toolResult(explorePayload({ commitSha: "b".repeat(40) })));
    const result = await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) });
    const block = contextOf(result.stdout);
    assert.match(block, new RegExp(`Checkout HEAD is ${headOf(medium).slice(0, 12)}, a different commit from the index commit\\.`));
  });

  test("GRAPHIFY_REPOSITORY overrides the remote", async () => {
    reset();
    await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server, { GRAPHIFY_REPOSITORY: "acme/other" }) });
    assert.equal(toolCalls()[0].rpc.params.arguments.repository_id, "acme/other");
  });

  test("a prompt that names no identifiers makes no request", async () => {
    reset();
    const result = await runHook({ prompt: "Summarise what this project does, please.", cwd: medium, env: enabledEnv(server) });
    assertSilent(result);
    assert.equal(server.requests.length, 0);
  });

  test("nothing is attached when nothing resolves", async () => {
    reset(() =>
      toolResult({ commitSha: "a".repeat(40), result: { intent: "explore", results: [{ query: "Store", definitions: [] }] } }),
    );
    assertSilent(await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) }));
  });
});

describe("fails open", () => {
  const cases = {
    "401 signed out or revoked token": (_rpc, _req, res) => {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer error="invalid_token"' });
      res.end(JSON.stringify({ error: "invalid_token" }));
    },
    "500 server error": (_rpc, _req, res) => {
      res.writeHead(500);
      res.end("boom");
    },
    "tool not on this server (graphify_explore not released)": (rpc, _req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Unknown tool: graphify_explore" }] } }));
    },
    "JSON-RPC error": (rpc, _req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }));
    },
    "repository not indexed in Graphify": () => ({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: "repository_not_found", message: "acme/widgets is not a repository you can query" }) }],
    }),
    "malformed answer": (_rpc, _req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not json");
    },
    "answer of another shape": () => ({ content: [{ type: "text", text: "plain words" }] }),
  };
  for (const [name, behavior] of Object.entries(cases)) {
    test(name, async () => {
      reset((...args) => behavior(...args));
      assertSilent(await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) }));
    });
  }

  test("401 at initialize (signed out)", async () => {
    reset();
    server.state.initialize = (_rpc, _req, res) => {
      res.writeHead(401);
      res.end();
      return true;
    };
    assertSilent(await runHook({ prompt: PROMPT, cwd: medium, env: enabledEnv(server) }));
    assert.equal(toolCalls().length, 0);
  });

  test("a slow server is abandoned within the time budget", async () => {
    reset(() => new Promise(() => {})); // never answers
    const result = await runHook({
      prompt: PROMPT,
      cwd: medium,
      env: enabledEnv(server, { GRAPHIFY_PROMPT_CONTEXT_TIMEOUT_MS: "600" }),
    });
    assertSilent(result);
    assert.ok(result.ms < 3000, `took ${result.ms} ms`);
  });

  test("offline: nothing listening", async () => {
    reset();
    const result = await runHook({
      prompt: PROMPT,
      cwd: medium,
      env: enabledEnv(server, { GRAPHIFY_MCP_URL: "http://127.0.0.1:9/mcp" }),
    });
    assertSilent(result);
  });

  test("no token, or not a Graphify workspace token", async () => {
    for (const token of [undefined, "", "ghp_abcdefghijklmnopqrstuvwxyz", "gfy_ci_abcdefghijkl", "gfy_mcp_short"]) {
      reset();
      const env = enabledEnv(server);
      if (token === undefined) delete env.GRAPHIFY_API_TOKEN;
      else env.GRAPHIFY_API_TOKEN = token;
      assertSilent(await runHook({ prompt: PROMPT, cwd: medium, env }));
      assert.equal(server.requests.length, 0, `token ${token}`);
    }
  });

  test("a plain-http endpoint off this machine is refused before anything is sent", async () => {
    reset();
    const result = await runHook({
      prompt: PROMPT,
      cwd: medium,
      env: enabledEnv(server, { GRAPHIFY_MCP_URL: "http://example.com/mcp" }),
    });
    assertSilent(result);
  });

  test("not a git checkout", async () => {
    reset();
    assertSilent(await runHook({ prompt: PROMPT, cwd: tempDir(), env: enabledEnv(server) }));
    assert.equal(server.requests.length, 0);
  });

  test("a checkout with no remote Graphify could index", async () => {
    for (const remote of [null, "/srv/git/widgets.git", "file:///srv/git/widgets.git"]) {
      reset();
      const dir = makeCheckout({ files: 2, remote });
      assertSilent(await runHook({ prompt: PROMPT, cwd: dir, env: enabledEnv(server) }));
      assert.equal(server.requests.length, 0, `remote ${remote}`);
    }
  });

  test("input that is not JSON, or has no prompt", async () => {
    for (const input of ["not json", "{}", JSON.stringify({ prompt: 42 })]) {
      reset();
      assertSilent(await runHook({ input, cwd: medium, env: enabledEnv(server) }));
      assert.equal(server.requests.length, 0);
    }
  });
});

describe("scales with repository size", () => {
  test("small repository: fewer lookups, one line per definition, no source or lists", async () => {
    reset();
    const result = await runHook({
      prompt: "Compare `Store`, `Cache` and `Index`.",
      cwd: small,
      env: enabledEnv(server),
    });
    const args = toolCalls()[0].rpc.params.arguments;
    assert.deepEqual(args.symbols, ["Store", "Cache"]);
    assert.equal(args.limit, 1);
    const block = contextOf(result.stdout);
    assert.match(block, /size-tier="small"/);
    assert.match(block, /callers 37, references 4, implementers 30/);
    assert.doesNotMatch(block, /source, lines/);
    assert.doesNotMatch(block, /handleGet/);
    assert.ok(block.length <= 1500, `${block.length} characters`);
  });

  test("medium repository: source and capped lists", async () => {
    reset();
    const result = await runHook({
      prompt: "Compare `Store`, `Cache`, `Index` and `Queue`.",
      cwd: medium,
      env: enabledEnv(server),
    });
    const args = toolCalls()[0].rpc.params.arguments;
    assert.deepEqual(args.symbols, ["Store", "Cache", "Index"]);
    assert.equal(args.limit, 10);
    const block = contextOf(result.stdout);
    assert.match(block, /size-tier="medium"/);
    assert.match(block, /source, lines 12-31:/);
    assert.match(block, /source lines 32-90 not shown/);
    assert.match(block, /implementers \(30, 20 listed\):/);
    assert.ok(block.length <= 6000, `${block.length} characters`);
  });
});

describe("hooks.json command", () => {
  test("with GRAPHIFY_PROMPT_CONTEXT unset the shell exits before node starts", async () => {
    const { readFileSync, writeFileSync, chmodSync, mkdirSync } = await import("node:fs");
    const { execFile } = await import("node:child_process");
    const { PLUGIN } = await import("./helpers.mjs");
    const command = JSON.parse(readFileSync(`${PLUGIN}/hooks/hooks.json`, "utf8")).hooks.UserPromptSubmit[0].hooks[0].command;
    // A fake `node` on PATH that leaves a mark if it is ever started.
    const bin = tempDir();
    const mark = `${bin}/started`;
    mkdirSync(bin, { recursive: true });
    writeFileSync(`${bin}/node`, `#!/bin/sh\ntouch "${mark}"\n`);
    chmodSync(`${bin}/node`, 0o755);
    const run = (env) =>
      new Promise((resolve) => {
        const child = execFile("/bin/sh", ["-c", command], { env: { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_PLUGIN_ROOT: PLUGIN, ...env } }, () => {});
        child.on("close", resolve);
        child.stdin.on("error", () => {});
        child.stdin.end("{}");
      });
    const { existsSync } = await import("node:fs");
    assert.equal(await run({}), 0);
    assert.equal(existsSync(mark), false);
    assert.equal(await run({ GRAPHIFY_PROMPT_CONTEXT: "1" }), 0);
    assert.equal(existsSync(mark), true);
  });

  test("exits 0 when node is not on PATH", async () => {
    const { readFileSync } = await import("node:fs");
    const { execFile } = await import("node:child_process");
    const { PLUGIN } = await import("./helpers.mjs");
    const config = JSON.parse(readFileSync(`${PLUGIN}/hooks/hooks.json`, "utf8"));
    const command = config.hooks.UserPromptSubmit[0].hooks[0].command;
    const code = await new Promise((resolve) => {
      const child = execFile("/bin/sh", ["-c", command], {
        env: { PATH: "/nonexistent", CLAUDE_PLUGIN_ROOT: PLUGIN, GRAPHIFY_PROMPT_CONTEXT: "1" },
      }, () => {});
      child.on("close", resolve);
      child.stdin.on("error", () => {});
      child.stdin.end("{}");
    });
    assert.equal(code, 0);
  });
});
