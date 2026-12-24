// Turns a graphify_explore answer into the <graphify-context> block.
//
// The block states facts read from the index and nothing else: where each definition is,
// its source lines, who calls or references it, its type relations, and how fresh the
// index is. It never tells the model what to do, which tool to use or skip, or that a
// list needs no checking, and it never calls a list complete. Every sentence of framing
// the block can contain is in FRAMING below, so tests can audit all of it.

export const OPEN_TAG = "graphify-context";

/** Every fixed phrase the block can contain, besides the data itself. */
export const FRAMING = {
  intro: "Graphify index lookup for identifiers named in the prompt.",
  basis:
    "Lists are the indexed graph's edges as of the index commit. A call or reference the " +
    "indexer could not resolve statically has no edge and is not listed.",
  headMatches: "Checkout HEAD equals the index commit.",
  headDiffers: (head) => `Checkout HEAD is ${head}, a different commit from the index commit.`,
  headUnknown: "Checkout HEAD is unknown.",
  definitionsTotal: (total, shown) => `${total} definitions in the index, ${shown} shown in full.`,
  noRelations: "no callers, references or type relations indexed",
  listed: (label, total, shown) =>
    shown < total ? `${label} (${total}, ${shown} listed):` : `${label} (${total}):`,
  partialCoverage: "callers coverage: partial",
  sourceHeader: (start, end) => `source, lines ${start}-${end}:`,
  sourceNotShown: (range) => `source lines ${range} not shown`,
  sourceUnavailable: (reason) => `source unavailable: ${reason}`,
  otherDefinitions: (count) => `other definitions (${count}):`,
  misses: "No definition in the index for:",
  cut: (chars) => `[block cut at ${chars} characters]`,
};

const MAX_FIELD_CHARS = 300;
const MAX_SOURCE_LINE_CHARS = 240;
const GROUP_AT = 12;

/** One line of server data: no control characters, no block markers, bounded. */
export function clean(value, max = MAX_FIELD_CHARS) {
  if (value === null || value === undefined) return "";
  let text = String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = neutralizeMarkers(text);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Keeps data from opening or closing the block: `<graphify-context` loses its `<`. */
export function neutralizeMarkers(text) {
  return text.replace(/<(\/?\s*graphify-context)/gi, "‹$1");
}

function cleanSourceLine(line) {
  let text = String(line).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
  text = neutralizeMarkers(text.replace(/\t/g, "    "));
  return text.length > MAX_SOURCE_LINE_CHARS ? `${text.slice(0, MAX_SOURCE_LINE_CHARS - 1)}…` : text;
}

function int(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function shortSha(sha) {
  return typeof sha === "string" && /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 12) : null;
}

function location(row) {
  const file = clean(row?.file);
  if (!file) return "";
  const line = int(row?.line);
  const repo = clean(row?.repo, 120);
  return `${repo ? `${repo}::` : ""}${file}${line ? `:${line}` : ""}`;
}

function inDirectory(file, directories) {
  if (!file) return false;
  const path = String(file).replace(/\\/g, "/").toLowerCase();
  return directories.some((dir) => {
    const d = dir.toLowerCase();
    return path.startsWith(`${d}/`) || path.includes(`/${d}/`);
  });
}

function callerLine(row) {
  const where = location(row);
  if (!where) return null;
  const within = clean(row.in, 160);
  return `${where}${within ? ` in ${within}` : ""}`;
}

function referenceLine(row) {
  const file = clean(row?.file);
  if (!file) return null;
  const line = int(row.in_line);
  const within = clean(row.in, 160);
  const rel = clean(row.rel, 40);
  return `${file}${line ? `:${line}` : ""}${within ? ` in ${within}` : ""}${rel ? ` (${rel})` : ""}`;
}

function relationLine(row) {
  const name = clean(row?.name, 160);
  const where = location(row);
  if (!name && !where) return null;
  return `${name}${where ? ` ${where}` : ""}`;
}

/** Long implementer lists grouped by directory, `dir/: Name:line, Name:line`. */
function groupedRelations(rows) {
  const groups = new Map();
  for (const row of rows) {
    const file = clean(row?.file);
    const name = clean(row?.name, 160);
    if (!name) continue;
    const slash = file.lastIndexOf("/");
    const dir = slash > 0 ? `${file.slice(0, slash)}/` : file ? "./" : "?";
    const base = slash >= 0 ? file.slice(slash + 1) : file;
    const line = int(row.line);
    const entry = `${name}${base ? ` ${base}` : ""}${line ? `:${line}` : ""}`;
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(entry);
  }
  return [...groups].map(([dir, entries]) => `${dir}: ${entries.join(", ")}`);
}

function list(lines, label, total, rows, render, max, indent) {
  if (!max || !Array.isArray(rows) || rows.length === 0) return;
  const shown = rows.slice(0, max).map(render).filter(Boolean);
  if (shown.length === 0) return;
  lines.push(`${indent}${FRAMING.listed(label, Math.max(total ?? 0, shown.length), shown.length)}`);
  for (const line of shown) lines.push(`${indent}  ${line}`);
}

function relationList(lines, label, total, rows, max, indent) {
  if (!max || !Array.isArray(rows) || rows.length === 0) return;
  const take = rows.slice(0, max);
  if (take.length <= GROUP_AT) {
    list(lines, label, total, take, relationLine, max, indent);
    return;
  }
  const grouped = groupedRelations(take);
  lines.push(`${indent}${FRAMING.listed(label, Math.max(total ?? 0, take.length), take.length)}`);
  for (const line of grouped) lines.push(`${indent}  ${line}`);
}

function countsSummary(counts) {
  const parts = [];
  for (const key of ["callers", "references", "implementers", "satisfies"]) {
    const n = int(counts?.[key]);
    if (n) parts.push(`${key} ${n}`);
  }
  return parts.length ? parts.join(", ") : FRAMING.noRelations;
}

function sourceLines(lines, definition, tier, indent) {
  if (!tier.sourceLines) return;
  if (typeof definition.source !== "string" || !definition.source) {
    if (definition.source_unavailable) {
      lines.push(`${indent}${FRAMING.sourceUnavailable(clean(definition.source_unavailable, 120))}`);
    }
    return;
  }
  const all = definition.source.split("\n");
  const shown = all.slice(0, tier.sourceLines);
  const numberOf = (line) => {
    const match = /^(\d+)\|/.exec(line);
    return match ? Number(match[1]) : null;
  };
  const start = numberOf(shown[0]);
  const end = numberOf(shown[shown.length - 1]);
  lines.push(
    `${indent}${start && end ? FRAMING.sourceHeader(start, end) : FRAMING.sourceHeader("?", "?")}`,
  );
  for (const line of shown) lines.push(`${indent}    ${cleanSourceLine(line)}`);
  // Lines held back: ours, then the ones the server left out or never stored.
  let lastKnown = numberOf(all[all.length - 1]);
  const omitted = /^(\d+)-(\d+|\?)$/.exec(String(definition.source_lines_omitted || ""));
  if (omitted && omitted[2] !== "?") lastKnown = Number(omitted[2]);
  if (end && lastKnown && lastKnown > end) {
    lines.push(`${indent}${FRAMING.sourceNotShown(`${end + 1}-${lastKnown}`)}`);
  }
  const missing = clean(definition.source_cut?.missing_lines, 40);
  if (missing && /^\d+-(\d+|\?)$/.test(missing)) {
    lines.push(`${indent}${FRAMING.sourceUnavailable(`lines ${missing} are not in the stored body`)}`);
  }
}

function renderDefinition(lines, definition, tier, { withSource }) {
  const name = clean(definition?.name, 160) || clean(definition?.id, 160);
  const where = location(definition);
  if (!name && !where) return false;
  lines.push(`- ${name}${where ? ` ${where}` : ""}`);
  const indent = "  ";
  if (tier.name === "small") {
    lines.push(`${indent}${countsSummary(definition.counts)}`);
    return true;
  }
  const counts = definition.counts || {};
  if (!int(counts.callers) && !int(counts.references) && !int(counts.implementers) && !int(counts.satisfies)) {
    lines.push(`${indent}${FRAMING.noRelations}`);
  }
  list(lines, "callers", int(counts.callers), definition.callers, callerLine, tier.listRows, indent);
  const coverage = definition.callers_coverage;
  // A list is never called complete here; only a partial one is described, with why.
  if (coverage && coverage.status === "partial") {
    const reasons = Array.isArray(coverage.reasons)
      ? coverage.reasons.slice(0, 3).map((r) => clean(r, 160)).filter(Boolean)
      : [];
    lines.push(`${indent}${FRAMING.partialCoverage}${reasons.length ? `: ${reasons.join("; ")}` : ""}`);
  }
  list(lines, "references", int(counts.references), definition.references, referenceLine, tier.listRows, indent);
  relationList(lines, "implementers", int(counts.implementers), definition.implementers, tier.relationRows, indent);
  relationList(lines, "satisfies", int(counts.satisfies), definition.satisfies, tier.relationRows, indent);
  if (withSource) sourceLines(lines, definition, tier, indent);
  return true;
}

function renderResult(lines, entry, tier, directories) {
  let definitions = Array.isArray(entry.definitions) ? entry.definitions.filter(Boolean) : [];
  if (definitions.length === 0) return false;
  if (directories.length) {
    // Definitions under a directory the prompt names come first; none is dropped.
    definitions = [...definitions].sort(
      (a, b) => Number(inDirectory(b.file, directories)) - Number(inDirectory(a.file, directories)),
    );
  }
  const query = clean(entry.query, 160);
  const total = int(entry.definitions_total);
  const shownInFull = tier.name === "small" ? Math.min(definitions.length, 1) : definitions.length;
  lines.push("");
  lines.push(`\`${query || "?"}\`${total && total > shownInFull ? `: ${FRAMING.definitionsTotal(total, shownInFull)}` : ""}`);
  let rendered = false;
  definitions.slice(0, shownInFull).forEach((definition, i) => {
    rendered = renderDefinition(lines, definition, tier, { withSource: i === 0 }) || rendered;
  });
  const others = [
    ...definitions.slice(shownInFull),
    ...(Array.isArray(entry.other_definitions) ? entry.other_definitions : []),
  ];
  if (others.length && tier.listRows) {
    list(lines, "other definitions", total ? total - shownInFull : others.length, others,
      (row) => relationLine(row), tier.listRows, "");
  }
  return rendered;
}

/**
 * The context block, or "" when nothing resolved (then nothing is attached).
 * @param {{commitSha: string|null, results: object[]}} explore
 * @param {object} tier one of repository.TIERS
 * @param {{repository: string, head: string|null, directories?: string[]}} checkout
 */
export function renderContext(explore, tier, { repository, head, directories = [] }) {
  if (!explore || !Array.isArray(explore.results)) return "";
  const body = [];
  const misses = [];
  let resolved = 0;
  for (const entry of explore.results) {
    if (!entry || typeof entry !== "object" || typeof entry.query !== "string") continue;
    if (renderResult(body, entry, tier, directories)) resolved += 1;
    else misses.push(`\`${clean(entry.query, 160)}\``);
  }
  if (resolved === 0) return "";

  const commit = shortSha(explore.commitSha);
  const local = shortSha(head);
  const attrs = [`repository="${clean(repository, 200).replace(/"/g, "")}"`];
  if (commit) attrs.push(`index-commit="${commit}"`);
  attrs.push(`size-tier="${tier.name}"`);

  const lines = [`<${OPEN_TAG} ${attrs.join(" ")}>`, FRAMING.intro, FRAMING.basis];
  if (commit && local) {
    const [a, b] = [explore.commitSha.toLowerCase(), head.toLowerCase()];
    lines.push(a.startsWith(b) || b.startsWith(a) ? FRAMING.headMatches : FRAMING.headDiffers(local));
  } else if (commit) {
    lines.push(FRAMING.headUnknown);
  }
  lines.push(...body);
  if (misses.length) {
    lines.push("");
    lines.push(`${FRAMING.misses} ${misses.join(", ")}`);
  }

  const close = `</${OPEN_TAG}>`;
  let text = lines.join("\n");
  if (text.length + close.length + 1 > tier.maxChars) {
    const marker = FRAMING.cut(tier.maxChars);
    const room = tier.maxChars - close.length - marker.length - 2;
    const at = text.lastIndexOf("\n", room);
    text = `${text.slice(0, at > 0 ? at : room)}\n${marker}`;
  }
  return `${text}\n${close}`;
}
