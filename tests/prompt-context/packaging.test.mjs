// What ships: one opt-in hook in the Claude Code plugin, disclosed in the README, and no
// Codex packaging in this repository that could carry it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_BUDGET_MS, ENV, budgetMs, isEnabled } from "../../plugins/graphify/hooks/lib/hook.mjs";
import { PLUGIN, ROOT } from "./helpers.mjs";

test("hooks.json registers one UserPromptSubmit command hook with a hard timeout", () => {
  const config = JSON.parse(readFileSync(path.join(PLUGIN, "hooks/hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(config.hooks), ["UserPromptSubmit"]);
  const [group] = config.hooks.UserPromptSubmit;
  assert.equal(config.hooks.UserPromptSubmit.length, 1);
  assert.equal(group.hooks.length, 1);
  const [hook] = group.hooks;
  assert.equal(hook.type, "command");
  assert.match(hook.command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/prompt-context\.mjs/);
  assert.match(hook.command, /\|\| exit 0$/);
  assert.ok(hook.timeout <= 10);
  // The hook's own budget always ends before Claude Code's hard timeout.
  assert.ok(budgetMs({ [ENV.timeout]: "999999" }) + 500 < hook.timeout * 1000);
});

test("off unless explicitly enabled", () => {
  assert.equal(isEnabled({}), false);
  for (const value of ["1", "true", "TRUE", " yes ", "on"]) assert.equal(isEnabled({ [ENV.enable]: value }), true);
  for (const value of ["0", "false", "", "off", "maybe"]) assert.equal(isEnabled({ [ENV.enable]: value }), false);
});

test("time budget is bounded", () => {
  assert.equal(budgetMs({}), DEFAULT_BUDGET_MS);
  assert.equal(budgetMs({ [ENV.timeout]: "50" }), 300);
  assert.equal(budgetMs({ [ENV.timeout]: "1000" }), 1000);
  assert.equal(budgetMs({ [ENV.timeout]: "60000" }), 8000);
  assert.equal(budgetMs({ [ENV.timeout]: "abc" }), DEFAULT_BUDGET_MS);
});

test("the hook never exits with code 2, the code that blocks a prompt", () => {
  const sources = ["hooks/prompt-context.mjs", ...readdirSync(path.join(PLUGIN, "hooks/lib")).map((f) => `hooks/lib/${f}`)];
  for (const file of sources) {
    const text = readFileSync(path.join(PLUGIN, file), "utf8");
    assert.doesNotMatch(text, /exit(?:Code\s*=\s*|\()\s*(?!0\b)\d/, file);
    assert.doesNotMatch(text, /"decision"\s*:|decision:\s*["']block/, file);
  }
});

test("README discloses the hook, what it sends, and how to turn it on and off", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  for (const phrase of [
    "## Prompt context (optional hook)",
    "off by default",
    "### Turn it on",
    "### Turn it off",
    "### What it sends",
    "GRAPHIFY_PROMPT_CONTEXT",
    "GRAPHIFY_API_TOKEN",
    "does not send the text of your prompt",
  ]) {
    assert.ok(readme.includes(phrase), phrase);
  }
  assert.doesNotMatch(readme, /does not install a local server, a hook/);
});

test("the plugin validator passes", () => {
  const out = execFileSync(process.execPath, ["scripts/validate-plugin.mjs"], { cwd: ROOT }).toString();
  assert.match(out, /checks passed/);
});

test("no Codex packaging in this repository can carry the hook", () => {
  for (const codexPath of [".codex-plugin", "plugins/graphify/.codex-plugin", ".agents/plugins", "plugins/graphify/.app.json"]) {
    assert.ok(!existsSync(path.join(ROOT, codexPath)), `${codexPath} must not exist here`);
  }
});
