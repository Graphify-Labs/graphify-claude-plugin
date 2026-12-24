// Picks the code identifiers and file paths a prompt names, and nothing else.
//
// Only these extracted strings ever leave the machine: the prompt text itself is never
// sent. The rules follow the Dec 23 MCP report (recommendation 3b): example text and test
// files are dropped, and path qualifiers in the prompt are kept so lookups can be narrowed.

/** Characters of the prompt that are read at all. */
export const MAX_PROMPT_CHARS = 8000;
/** Longest identifier or path that is ever sent. */
const MAX_TOKEN_CHARS = 160;

// "for example `foo.Store`", "e.g. bar_baz", "such as FooBar": the named thing is an
// illustration, not the subject. Removed up to the end of the sentence, line or bracket.
const EXAMPLE_TEXT =
  /\b(?:for example|for instance|e\.g\.|eg\.|such as)[,:]?\s+[\s\S]*?(?=[.!?](?:\s|$)|\n|\)|$)/gi;

const FENCE = /```[\s\S]*?(?:```|$)/g;
const BACKTICK = /`([^`\n]{1,200})`/g;
const URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;

// Extensions that make a token a file rather than a dotted name. Mirrors the server's
// own list (query-service symbol_refs._FILE_EXTENSIONS).
const FILE_EXTENSIONS = new Set(
  (
    "py pyi js jsx mjs cjs ts tsx mts cts go rs java kt kts scala rb php cs fs vb swift " +
    "m mm c cc cpp cxx h hh hpp hxx ex exs erl hrl clj cljs dart lua r jl pl pm sh bash zsh " +
    "ps1 sql vue svelte astro gd zig nim hs ml mli elm groovy gradle tf proto graphql gql " +
    "md mdx rst txt yaml yml json toml ini cfg xml html css scss sass less"
  ).split(" "),
);

// Last segments that make a dotted token a domain or an abbreviation, not code.
const NOT_CODE_SUFFIXES = new Set(
  "com org net io dev ai app co uk us de fr jp cn gov edu info biz me sh ly gg tv".split(" "),
);

// Mixed-case words that are product names, not identifiers.
const NOT_CODE_WORDS = new Set(
  (
    "javascript typescript github gitlab bitbucket postgresql mysql mongodb graphql " +
    "openai chatgpt macos ios ipados iphone ipad youtube linkedin wordpress nodejs " +
    "devops fastapi pytorch numpy openapi oauth webpack vscode jetbrains intellij " +
    "graphify claude anthropic sqlite redis kubernetes dockerfile powershell " +
    "ok etc"
  ).split(" "),
);

// Prefixes and shapes of credentials. A match is never sent anywhere.
const SECRET_SHAPES = [
  /^(?:sk|pk|rk)[-_]/i,
  /^(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|gfy|xox[abprs]|AKIA|ASIA|AIza|ya29|eyJ)/,
  /^[A-Fa-f0-9]{32,}$/,
];

const TEST_PATH = [
  /(?:^|\/)(?:tests?|__tests__|spec|specs|testdata|fixtures?)\//i,
  /(?:^|\/)test_[^/]*$/i,
  /_test\.[a-z0-9]+$/i,
  /\.(?:test|spec)\.[a-z0-9]+$/i,
  /(?:^|\/)conftest\.py$/i,
  /Tests?\.(?:java|kt|cs|swift|scala)$/,
];

const TEST_NAME = [/^test_/i, /^Test[A-Z_]/, /_test$/i, /^[A-Z]\w*Tests?$/, /^(?:it|describe)$/];

function looksSecret(token) {
  if (SECRET_SHAPES.some((shape) => shape.test(token))) return true;
  // A long run with no separators that mixes digits and letters is a key, not a name.
  if (/^[A-Za-z0-9+/=]{24,}$/.test(token) && /\d/.test(token) && /[A-Za-z]/.test(token)) {
    return true;
  }
  return false;
}

export function isTestPath(path) {
  return TEST_PATH.some((pattern) => pattern.test(path));
}

function isTestName(name) {
  const last = name.split(/::|[.#]/).pop() || name;
  return TEST_NAME.some((pattern) => pattern.test(last));
}

function extensionOf(token) {
  const last = token.split("/").pop() || "";
  const at = last.lastIndexOf(".");
  return at > 0 ? last.slice(at + 1) : "";
}

/** A repository-relative file path as written, or null. */
function asFilePath(token) {
  let path = token.replace(/\\/g, "/").replace(/[:,;]+$/, "");
  // `store.go:42` and `store.go#L42` name a line; the file is what is looked up.
  path = path.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, "");
  while (path.startsWith("./")) path = path.slice(2);
  if (!path || path.startsWith("/") || path.startsWith("~") || path.includes("..")) return null;
  if (!/^[\w.@+\-/]+$/.test(path)) return null;
  // As the server reads paths: a short lowercase extension (`pkg/store.Store` is a name).
  const ext = extensionOf(path);
  if (!ext || !/^[a-z0-9]{1,10}$/.test(ext)) return null;
  if (!path.includes("/") && !FILE_EXTENSIONS.has(ext)) return null;
  if (path.includes("/") && !FILE_EXTENSIONS.has(ext) && ext.length > 5) return null;
  return path;
}

/** A directory path such as `pkg/store/` or `internal/api`, or null. */
function asDirectory(token) {
  let path = token.replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (!path.includes("/") || path.startsWith("/") || path.includes("..")) return null;
  if (!/^[\w.@+\-/]+$/.test(path)) return null;
  path = path.replace(/\/+$/, "");
  if (!path || extensionOf(path)) return null;
  const parts = path.split("/");
  if (parts.some((part) => !part || !/^[\w.@+-]+$/.test(part))) return null;
  // `and/or`, `read/write`: two short words are prose, not a package path.
  if (parts.length === 2 && !token.endsWith("/") && parts.every((p) => /^[a-z]{1,6}$/.test(p))) {
    return null;
  }
  return path;
}

const IDENTIFIER = /^\.?[A-Za-z_$][\w$]*(?:(?:::|[.#])[A-Za-z_$][\w$]*)*(?:\(\s*\))?$/;

/** An identifier as the server accepts it (`name`, `pkg.Name`, `path.py::fn`), or null. */
function asIdentifier(token, { explicit }) {
  let text = token.trim().replace(/\(\s*\)$/, "");
  if (text.startsWith(".")) text = text.slice(1);
  if (!text || text.length > MAX_TOKEN_CHARS || looksSecret(text)) return null;

  // `path/to/file.go::Store`: a path-qualified symbol, sent as written.
  const pathRef = text.match(/^([\w.@+\-/]+)::([A-Za-z_$][\w$]*(?:[.#][A-Za-z_$][\w$]*)*)$/);
  if (pathRef && asFilePath(pathRef[1])) return text;

  if (!IDENTIFIER.test(text)) return null;
  const parts = text.split(/::|[.#]/);
  const last = parts[parts.length - 1];
  if (parts.length > 1) {
    if (FILE_EXTENSIONS.has(last.toLowerCase()) && /^[a-z0-9]+$/.test(last)) return null;
    if (NOT_CODE_SUFFIXES.has(last.toLowerCase()) && /^[a-z]+$/.test(last)) return null;
    if (parts.every((part) => part.length <= 2)) return null; // e.g., i.e, U.S
    return text;
  }
  if (NOT_CODE_WORDS.has(text.toLowerCase())) return null;
  if (explicit) return text.length >= 2 ? text : null;
  // Outside backticks only shapes that read as code count.
  if (/^_*[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*[A-Za-z0-9]$/.test(text)) return text; // snake_case
  if (/^[a-z]+[A-Z0-9][A-Za-z0-9]*$/.test(text) && /[A-Z]/.test(text)) return text; // camelCase
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$/.test(text)) return text; // PascalCase, 2+ humps
  if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(text)) return text; // CONSTANT_CASE
  return null;
}

function addUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

function scan(text, explicit, out) {
  for (const raw of text.split(/[\s"'()[\]{}<>,;!?|*]+/)) {
    // Sentence punctuation around a token is not part of it. A leading dot (`.method()`)
    // is kept inside backticks, where asIdentifier drops it.
    let token = raw.replace(/[`:.]+$/, "").replace(/^[`:]+/, "");
    if (!explicit && !/^\.{1,2}\//.test(token)) token = token.replace(/^\.+/, "");
    if (!token || token.length > MAX_TOKEN_CHARS) continue;
    if (/[/\\]/.test(token) || /\.[A-Za-z0-9]{1,10}(?::\d+|#L\d+)?$/.test(token)) {
      const file = asFilePath(token);
      if (file) {
        if (!isTestPath(file) && !looksSecret(file)) addUnique(out.files, file);
        continue;
      }
      if (token.includes("::")) {
        const ref = asIdentifier(token, { explicit });
        if (ref) {
          const [path] = ref.split("::");
          if (!isTestPath(path)) addUnique(out.symbols, ref);
          continue;
        }
      }
      const directory = asDirectory(token);
      if (directory) {
        if (!isTestPath(`${directory}/`)) addUnique(out.directories, directory);
        continue;
      }
      // `pkg/store.Store`: a package path and a qualified name in one token.
      const slash = token.lastIndexOf("/");
      if (slash > 0) {
        const dir = asDirectory(token.slice(0, slash + 1));
        const name = asIdentifier(token.slice(slash + 1), { explicit: true });
        if (dir && name && name.includes(".") && !isTestPath(`${dir}/`)) {
          addUnique(out.directories, dir);
          if (!isTestName(name)) addUnique(out.symbols, name);
        }
        continue;
      }
    }
    const name = asIdentifier(token, { explicit });
    if (name && !isTestName(name)) addUnique(out.symbols, name);
  }
}

/**
 * The lookups a prompt names.
 * @returns {{symbols: string[], files: string[], directories: string[]}}
 *   symbols in the order they were named, backticked ones first; repository-relative
 *   files and directories named in the prompt, test paths left out.
 */
export function extractLookups(prompt) {
  const out = { symbols: [], files: [], directories: [] };
  if (typeof prompt !== "string" || !prompt.trim()) return out;
  let text = prompt.slice(0, MAX_PROMPT_CHARS);

  // Code blocks are read after the prose: what the prompt names in words comes first.
  const blocks = [];
  text = text.replace(FENCE, (block) => {
    blocks.push(block.replace(/^```[^\n]*\n?|```$/g, ""));
    return "\n";
  });
  const clean = (part) => part.replace(URL, " ").replace(EMAIL, " ").replace(EXAMPLE_TEXT, " ");
  text = clean(text);

  const explicit = [];
  const prose = text.replace(BACKTICK, (_match, inner) => {
    explicit.push(inner);
    return " ";
  });
  for (const inner of explicit) {
    if (/\s/.test(inner.trim())) continue; // a code snippet, not a name
    scan(inner, true, out);
  }
  scan(prose, false, out);
  for (const block of blocks) scan(clean(block), false, out);
  return out;
}
