#!/usr/bin/env node

import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const root = process.cwd();
const errors = [];

function fail(message) {
  errors.push(message);
}

function readJson(relativePath) {
  const absolute = path.join(root, relativePath);
  if (!existsSync(absolute)) {
    fail(`${relativePath} is missing`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    fail(`${relativePath} is not valid JSON: ${error.message}`);
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(`${relativePath} must be a JSON object`);
    return null;
  }
  return parsed;
}

function requireString(object, key, label) {
  if (!object || typeof object[key] !== "string" || object[key].trim() === "") {
    fail(`${label} must be a nonempty string`);
    return "";
  }
  return object[key];
}

const PLUGIN_DIR = "plugins/graphify";

// The plugin directory refuses an update that changes, adds or removes only some of
// its images, so the icon file must stay byte for byte the one in the published
// version. The directory reads this file as the listing icon only at the first
// submission; the listing icon is changed on the developer portal's Listing tab.
const PUBLISHED_ICON_SHA256 = "2620172c69cc4ac293e39f5e61224d4fb622d949c2b95568909a5a4e1bcfd52e";
const plugin = readJson(`${PLUGIN_DIR}/.claude-plugin/plugin.json`);
const marketplace = readJson(".claude-plugin/marketplace.json");
const mcp = readJson(`${PLUGIN_DIR}/.mcp.json`);

const allowedPluginFields = new Set([
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "icon",
  "privacyPolicyUrl",
  "network",
]);

if (plugin) {
  for (const key of Object.keys(plugin)) {
    if (!allowedPluginFields.has(key)) {
      fail(`plugin.json has unsupported field "${key}"`);
    }
  }
  if (plugin.name !== "graphify") {
    fail('plugin.json name must stay "graphify"');
  }
  requireString(plugin, "version", "plugin.json version");
  requireString(plugin, "description", "plugin.json description");
  if (plugin.license !== "Apache-2.0") {
    fail('plugin.json license must be "Apache-2.0"');
  }
  if (plugin.homepage !== "https://graphify.com") {
    fail('plugin.json homepage must be "https://graphify.com"');
  }
  if (plugin.repository !== "https://github.com/Graphify-Labs/graphify-claude-plugin") {
    fail("plugin.json repository URL is wrong");
  }
  if (!plugin.author || plugin.author.name !== "Graphify Labs") {
    fail('plugin.json author.name must be "Graphify Labs"');
  }
  if (!Array.isArray(plugin.keywords) || plugin.keywords.length === 0) {
    fail("plugin.json keywords must be a nonempty array");
  }
  for (const urlField of ["privacyPolicyUrl"]) {
    const value = requireString(plugin, urlField, `plugin.json ${urlField}`);
    if (value && !value.startsWith("https://")) {
      fail(`plugin.json ${urlField} must be an https URL`);
    }
  }
  const hosts = plugin.network && plugin.network.hosts;
  if (
    !plugin.network ||
    Object.keys(plugin.network).join(",") !== "hosts" ||
    !Array.isArray(hosts) ||
    hosts.join(",") !== "api.graphify.com"
  ) {
    fail('plugin.json network.hosts must be exactly ["api.graphify.com"], the one host the MCP server and the hook reach');
  }
  if (plugin.icon !== "./assets/logo.png") {
    fail('plugin.json icon must be "./assets/logo.png"');
  } else {
    const logo = path.join(root, PLUGIN_DIR, "assets/logo.png");
    if (!existsSync(logo) || !statSync(logo).isFile()) {
      fail("assets/logo.png is missing");
    } else {
      checkIcon(logo);
    }
  }
}

function readImageSize(buffer) {
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(pngSignature)) {
    return { format: "png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      const isSizeMarker =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSizeMarker) {
        return { format: "jpeg", height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + buffer.readUInt16BE(offset + 2);
    }
    return { format: "jpeg", width: 0, height: 0 };
  }
  return null;
}

function checkIcon(file) {
  const buffer = readFileSync(file);
  const size = readImageSize(buffer);
  if (!size) {
    fail("assets/logo.png must be a PNG or JPEG image");
    return;
  }
  if (buffer.length >= 2 * 1024 * 1024) {
    fail("assets/logo.png must be under 2 MB");
  }
  if (size.width !== size.height) {
    fail(`assets/logo.png must be square, but it is ${size.width} by ${size.height}`);
  }
  const digest = createHash("sha256").update(buffer).digest("hex");
  if (digest !== PUBLISHED_ICON_SHA256) {
    fail(
      "assets/logo.png differs from the published icon, and the plugin directory refuses " +
        "an update that changes an image. Restore it, and change the listing icon on the " +
        "developer portal's Listing tab instead",
    );
  }
}

if (marketplace) {
  if (marketplace.name !== "graphify") {
    fail('marketplace.json name must be "graphify"');
  }
  requireString(marketplace, "description", "marketplace.json description");
  if (!marketplace.owner || marketplace.owner.name !== "Graphify Labs") {
    fail('marketplace.json owner.name must be "Graphify Labs"');
  }
  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length !== 1) {
    fail("marketplace.json must list exactly one plugin");
  } else {
    const entry = marketplace.plugins[0];
    if (entry.name !== "graphify") {
      fail('marketplace plugin name must be "graphify"');
    }
    if (entry.source !== "./plugins/graphify") {
      fail('marketplace plugin source must be "./plugins/graphify"');
    }
    requireString(entry, "description", "marketplace plugin description");
  }
}

if (mcp) {
  const servers = mcp.mcpServers;
  const server = servers && servers.graphify;
  const keys = server ? Object.keys(server).sort() : [];
  if (
    !servers ||
    Object.keys(mcp).length !== 1 ||
    Object.keys(servers).length !== 1 ||
    !server ||
    keys.join(",") !== "type,url" ||
    server.type !== "http" ||
    server.url !== "https://api.graphify.com/mcp"
  ) {
    fail(
      ' .mcp.json must be mcpServers.graphify with type "http" and url "https://api.graphify.com/mcp" only'
    );
  }
}

const skillPath = path.join(root, PLUGIN_DIR, "skills/graphify/SKILL.md");
if (!existsSync(skillPath)) {
  fail("skills/graphify/SKILL.md is missing");
} else {
  const skill = readFileSync(skillPath, "utf8");
  if (!skill.startsWith("---\n")) {
    fail("SKILL.md is missing YAML frontmatter");
  } else {
    const end = skill.indexOf("\n---\n", 4);
    if (end === -1) {
      fail("SKILL.md frontmatter does not close");
    } else {
      const frontmatter = skill.slice(4, end);
      if (!/^name:\s*graphify\s*$/m.test(frontmatter)) {
        fail('SKILL.md frontmatter name must be "graphify"');
      }
      if (!/^description:\s*\S+/m.test(frontmatter)) {
        fail("SKILL.md frontmatter description must be a single text value");
      }
      if (/^description:\s*\[/m.test(frontmatter) || /^description:\s*$/m.test(frontmatter)) {
        fail("SKILL.md description must not be a list or empty");
      }
    }
  }
}

// The one hook: the opt-in prompt context hook. The plugin directory allows hooks only
// when the README discloses them, so its shape and its disclosure are checked together.
const HOOK_COMMAND =
  '[ -n "$GRAPHIFY_PROMPT_CONTEXT" ] || exit 0; command -v node >/dev/null 2>&1 || exit 0; ' +
  'node "${CLAUDE_PLUGIN_ROOT}/hooks/prompt-context.mjs" || exit 0';
const hooks = readJson(`${PLUGIN_DIR}/hooks/hooks.json`);
if (hooks) {
  const events = hooks.hooks && typeof hooks.hooks === "object" ? Object.keys(hooks.hooks) : [];
  if (events.join(",") !== "UserPromptSubmit") {
    fail("hooks/hooks.json must register only the UserPromptSubmit hook");
  } else {
    const groups = hooks.hooks.UserPromptSubmit;
    const entries = Array.isArray(groups) && groups.length === 1 ? groups[0].hooks : null;
    const hook = Array.isArray(entries) && entries.length === 1 ? entries[0] : null;
    if (!hook || hook.type !== "command" || hook.command !== HOOK_COMMAND) {
      fail("hooks/hooks.json must run only hooks/prompt-context.mjs, skip it when GRAPHIFY_PROMPT_CONTEXT is unset, and exit 0 when node is missing or fails");
    }
    if (!hook || !Number.isInteger(hook.timeout) || hook.timeout < 1 || hook.timeout > 10) {
      fail("hooks/hooks.json timeout must be an integer from 1 to 10 seconds");
    }
  }
  for (const file of ["hooks/prompt-context.mjs", "hooks/lib/hook.mjs"]) {
    if (!existsSync(path.join(root, PLUGIN_DIR, file))) fail(`${file} is missing`);
  }
}

const readmePath = path.join(root, "README.md");
if (!existsSync(readmePath)) {
  fail("README.md is missing");
} else {
  const readme = readFileSync(readmePath, "utf8");
  const prose = readme.replace(/```[\s\S]*?```/g, " ");
  const words = prose.split(/\s+/).filter(Boolean);
  if (words.length < 40) {
    fail("README.md must contain at least 40 words outside code blocks");
  }
  if (hooks) {
    const disclosure = [
      "## Prompt context (optional hook)",
      "UserPromptSubmit",
      "off by default",
      "### Turn it on",
      "### Turn it off",
      "### What it sends",
      "GRAPHIFY_PROMPT_CONTEXT",
      "GRAPHIFY_API_TOKEN",
      "https://api.graphify.com/mcp",
    ];
    for (const phrase of disclosure) {
      if (!readme.includes(phrase)) {
        fail(`README.md must disclose the prompt context hook: "${phrase}" is missing`);
      }
    }
  }
}

if (!existsSync(path.join(root, "LICENSE"))) {
  fail("LICENSE is missing");
}

if (errors.length > 0) {
  console.error("Validation failed:");
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log("JSON and layout checks passed.");
