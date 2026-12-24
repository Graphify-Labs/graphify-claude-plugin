// A minimal MCP Streamable HTTP client for one graphify_explore call.
//
// Every failure (offline, timeout, 401, a server without graphify_explore, a repository
// the token cannot read, a malformed answer) resolves to null. Nothing here throws to
// the caller and nothing is retried: the prompt must never wait on Graphify.

export const DEFAULT_ENDPOINT = "https://api.graphify.com/mcp";
export const TOOL = "graphify_explore";
const PROTOCOL_VERSION = "2025-06-18";
/** Largest answer read; a bigger one is dropped rather than parsed. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * The endpoint to call, or null when the configured one is not allowed: https only, plus
 * plain http to the loopback interface (local tests and self-hosted proxies).
 */
export function resolveEndpoint(configured) {
  const text = (configured || "").trim() || DEFAULT_ENDPOINT;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "https:") return url.toString();
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && loopback) return url.toString();
  return null;
}

async function readBody(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new Error("aborted");
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("response too large");
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/** The JSON-RPC message with `id` from a JSON or text/event-stream body, or null. */
export function parseRpcBody(contentType, body, id) {
  const candidates = [];
  if ((contentType || "").includes("text/event-stream")) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) candidates.push(data);
    }
  } else {
    candidates.push(body);
  }
  for (const text of candidates) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      continue;
    }
    for (const item of Array.isArray(message) ? message : [message]) {
      if (item && typeof item === "object" && item.id === id) return item;
    }
  }
  return null;
}

/**
 * The parsed graphify_explore payload ({ commitSha, result: { results, ... } }) from a
 * tools/call result, or null when the call failed or the answer has another shape.
 */
export function exploreFromToolResult(result) {
  if (!result || typeof result !== "object" || result.isError) return null;
  let payload = result.structuredContent;
  if (!payload || typeof payload !== "object") {
    const text = Array.isArray(result.content)
      ? result.content.find((c) => c && c.type === "text" && typeof c.text === "string")?.text
      : null;
    if (!text) return null;
    try {
      payload = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object") return null;
  if (payload.error || payload.refusal) return null;
  const inner = payload.result && typeof payload.result === "object" ? payload.result : payload;
  if (!Array.isArray(inner.results)) return null;
  return {
    commitSha: typeof payload.commitSha === "string" ? payload.commitSha : null,
    results: inner.results,
  };
}

/**
 * Calls graphify_explore once.
 * @param {object} options
 * @param {string} options.endpoint  from resolveEndpoint
 * @param {string} options.token     the Graphify workspace API token
 * @param {object} options.arguments graphify_explore arguments
 * @param {number} options.deadline  Date.now() value after which nothing more is sent
 * @param {string} options.version   plugin version, for clientInfo
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<{commitSha: string|null, results: object[]}|null>}
 */
export async function callExplore({ endpoint, token, arguments: args, deadline, version, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== "function" || !endpoint || !token) return null;
  let sessionId = null;

  async function post(message, { expectReply }) {
    const remaining = deadline - Date.now();
    if (remaining <= 50) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "MCP-Protocol-Version": PROTOCOL_VERSION,
      };
      if (sessionId) headers["Mcp-Session-Id"] = sessionId;
      const response = await doFetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) {
        response.body?.cancel?.().catch(() => {});
        return null;
      }
      const id = response.headers.get("mcp-session-id");
      if (id && /^[\x21-\x7e]{1,256}$/.test(id)) sessionId = id;
      if (!expectReply) {
        response.body?.cancel?.().catch(() => {});
        return true;
      }
      const body = await readBody(response, controller.signal);
      return parseRpcBody(response.headers.get("content-type"), body, message.id);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  const init = await post(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "graphify-claude-plugin-prompt-context", version: version || "0" },
      },
    },
    { expectReply: true },
  );
  if (!init || init.error || !init.result) return null;
  const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { expectReply: false });
  if (!ack) return null;
  const call = await post(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: TOOL, arguments: args } },
    { expectReply: true },
  );
  if (!call || call.error) return null;
  return exploreFromToolResult(call.result);
}
