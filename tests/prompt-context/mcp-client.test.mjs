import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_ENDPOINT,
  callExplore,
  exploreFromToolResult,
  parseRpcBody,
  resolveEndpoint,
} from "../../plugins/graphify/hooks/lib/mcp-client.mjs";
import { explorePayload, toolResult } from "./helpers.mjs";

describe("resolveEndpoint", () => {
  test("defaults to the hosted server", () => {
    assert.equal(resolveEndpoint(undefined), DEFAULT_ENDPOINT);
    assert.equal(resolveEndpoint("  "), DEFAULT_ENDPOINT);
  });
  test("https anywhere, http only on loopback", () => {
    assert.equal(resolveEndpoint("https://staging.example.com/mcp"), "https://staging.example.com/mcp");
    assert.equal(resolveEndpoint("http://127.0.0.1:8080/mcp"), "http://127.0.0.1:8080/mcp");
    assert.equal(resolveEndpoint("http://localhost:8080/mcp"), "http://localhost:8080/mcp");
    assert.equal(resolveEndpoint("http://example.com/mcp"), null);
    assert.equal(resolveEndpoint("ftp://example.com"), null);
    assert.equal(resolveEndpoint("https://user:pw@example.com/mcp"), null);
    assert.equal(resolveEndpoint("not a url"), null);
  });
});

describe("parseRpcBody", () => {
  test("JSON and batches", () => {
    assert.deepEqual(parseRpcBody("application/json", '{"jsonrpc":"2.0","id":2,"result":1}', 2).result, 1);
    assert.deepEqual(parseRpcBody("application/json", '[{"id":1},{"id":2,"result":3}]', 2).result, 3);
    assert.equal(parseRpcBody("application/json", '{"id":1}', 2), null);
    assert.equal(parseRpcBody("application/json", "{bad", 2), null);
  });
  test("event streams, skipping other messages", () => {
    const body =
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
      'event: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\r\n\r\n';
    assert.deepEqual(parseRpcBody("text/event-stream; charset=utf-8", body, 2).result, { ok: true });
  });
});

describe("exploreFromToolResult", () => {
  test("text content, as the hosted server returns it", () => {
    const out = exploreFromToolResult(toolResult(explorePayload()));
    assert.equal(out.commitSha, "a".repeat(40));
    assert.equal(out.results[0].query, "Store");
  });
  test("structured content", () => {
    const out = exploreFromToolResult({ structuredContent: { results: [{ query: "A" }] } });
    assert.deepEqual(out, { commitSha: null, results: [{ query: "A" }] });
  });
  test("errors and other shapes are null", () => {
    for (const result of [
      null,
      { isError: true, content: [{ type: "text", text: JSON.stringify(explorePayload()) }] },
      { content: [{ type: "text", text: '{"error":"repository_not_found"}' }] },
      { content: [{ type: "text", text: "plain" }] },
      { content: [] },
      { content: [{ type: "text", text: '{"result":{"results":"x"}}' }] },
    ]) {
      assert.equal(exploreFromToolResult(result), null);
    }
  });
});

describe("callExplore", () => {
  const args = { repository_id: "acme/widgets", symbols: ["Store"], limit: 10 };

  test("returns null when fetch throws (offline)", async () => {
    const out = await callExplore({
      endpoint: DEFAULT_ENDPOINT,
      token: "t",
      arguments: args,
      deadline: Date.now() + 1000,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.equal(out, null);
  });

  test("sends nothing once the deadline has passed", async () => {
    let calls = 0;
    const out = await callExplore({
      endpoint: DEFAULT_ENDPOINT,
      token: "t",
      arguments: args,
      deadline: Date.now() - 1,
      fetchImpl: async () => {
        calls += 1;
        throw new Error("unreachable");
      },
    });
    assert.equal(out, null);
    assert.equal(calls, 0);
  });

  test("never follows a redirect", async () => {
    let seen;
    await callExplore({
      endpoint: DEFAULT_ENDPOINT,
      token: "t",
      arguments: args,
      deadline: Date.now() + 1000,
      fetchImpl: async (_url, init) => {
        seen = init.redirect;
        throw new TypeError("redirect");
      },
    });
    assert.equal(seen, "error");
  });
});
