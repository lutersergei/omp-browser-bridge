// CLI-layer ergonomics for zen-bridge: shorthand normalization, snapshot line filtering,
// error-first act failure formatting, and actionable hints for common mistakes.
import { actions } from "../firefox/steps.js";

const NAV_ACTIONS = new Set(["back", "forward", "reload"]);
const HTTP_RE = /^https?:\/\//i;

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Return an actionable hint when a user/agent invokes a step action or "text" as a top-level command. */
export function hintForUnknownCommand(cmd) {
  if (actions.includes(cmd)) {
    return `Unknown command "${cmd}". Run page actions via: zen-bridge act HANDLE '{"steps":[{"action":"${cmd}",...}]}' (see: zen-bridge act --help)`;
  }
  if (cmd === "text") {
    return `Unknown command "text". Read page text via: zen-bridge snapshot HANDLE '{"selector":"main"}'`;
  }
  return null;
}

/**
 * Parse trailing CLI arguments after `cmd` and `arg`, supporting optional `--snapshot [JSON]`
 * on `navigate` and `open` without breaking single-JSON-argument checks on other commands.
 */
export function parseCliArgs(argv) {
  const [cmd, arg, ...rest] = argv;
  if (!cmd) return { cmd, arg, raw: undefined, snapshotFlag: undefined };
  if (cmd === "navigate") {
    let raw;
    let snapshotFlag;
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      if (tok === "--snapshot") {
        if (snapshotFlag !== undefined) throw new Error("Duplicate --snapshot flag");
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          snapshotFlag = next;
          i++;
        } else {
          snapshotFlag = true;
        }
        continue;
      }
      if (raw !== undefined) {
        throw new Error("Unexpected argument. Quote the title, URL or JSON as one argument.");
      }
      raw = tok;
    }
    return { cmd, arg, raw, snapshotFlag };
  }
  if (cmd === "open") {
    if (rest.length === 0) return { cmd, arg, raw: undefined, snapshotFlag: undefined };
    if (rest[0] === "--snapshot" && rest.length <= 2) {
      return { cmd, arg, raw: undefined, snapshotFlag: rest[1] ?? true };
    }
    throw new Error("Unexpected argument. Quote the title, URL or JSON as one argument.");
  }
  if (rest.length > 1 || (cmd === "status" && arg !== undefined) ||
      (rest.length > 0 && ["find", "receive", "activate", "close"].includes(cmd))) {
    throw new Error("Unexpected argument. Quote the title, URL or JSON as one argument.");
  }
  return { cmd, arg, raw: rest[0], snapshotFlag: undefined };
}

function normalizeExtractField(spec) {
  if (typeof spec === "string") {
    return spec.trim() === "." ? ":scope" : spec;
  }
  if (!isPlainObject(spec)) return spec;
  const copy = { ...spec };
  if (typeof copy.selector === "string" && copy.selector.trim() === ".") {
    copy.selector = ":scope";
  }
  const keys = Object.keys(copy);
  const onlyKnown = keys.every((k) => k === "selector" || k === "attr" || k === "prop");
  if (!onlyKnown) return copy;
  // {selector: "..."} without attr/prop means plain text extraction.
  if (copy.attr === undefined && copy.prop === undefined) {
    return typeof copy.selector === "string" ? copy.selector : ":scope";
  }
  // {prop: "textContent" | "innerText"} maps cleanly to text extraction.
  if (copy.attr === undefined && (copy.prop === "textContent" || copy.prop === "innerText")) {
    return typeof copy.selector === "string" ? copy.selector : ":scope";
  }
  return copy;
}

function normalizeExtractParams(rawObj) {
  if (!isPlainObject(rawObj)) return rawObj;
  const p = { ...rawObj };

  if (p.kind === undefined) {
    if (p.tableIndex !== undefined) p.kind = "table";
    else if (p.fields !== undefined || p.attr !== undefined || p.prop !== undefined || p.selector !== undefined) {
      p.kind = "items";
    }
  }

  if (p.kind === "items") {
    // Support root shorthand {"selector":"a","attr":"href"} or {"selector":"img","prop":"naturalWidth"}.
    if (p.fields === undefined) {
      const hasAttr = p.attr !== undefined;
      const hasProp = p.prop !== undefined;
      if (hasAttr && !hasProp && typeof p.attr === "string" && p.attr) {
        const key = p.attr === "text" ? "value" : p.attr;
        p.fields = { text: ":scope", [key]: { attr: p.attr } };
        delete p.attr;
      } else if (hasProp && !hasAttr && typeof p.prop === "string" && p.prop) {
        if (p.prop === "textContent" || p.prop === "innerText") {
          p.fields = { text: ":scope" };
        } else {
          const key = p.prop === "text" ? "value" : p.prop;
          p.fields = { text: ":scope", [key]: { prop: p.prop } };
        }
        delete p.prop;
      } else if (!hasAttr && !hasProp) {
        p.fields = { text: ":scope" };
      }
    }

    // Support fields as an array of {name, selector?, attr?, prop?}.
    if (Array.isArray(p.fields) && p.fields.length > 0 &&
        p.fields.every((entry) => isPlainObject(entry) && typeof entry.name === "string" && entry.name.trim())) {
      const mapped = {};
      for (const entry of p.fields) {
        const { name, ...rest } = entry;
        mapped[name] = normalizeExtractField(rest);
      }
      p.fields = mapped;
    } else if (isPlainObject(p.fields)) {
      const mapped = {};
      for (const [key, spec] of Object.entries(p.fields)) {
        mapped[key] = normalizeExtractField(spec);
      }
      p.fields = mapped;
    }
  }

  return p;
}

function normalizeActStep(step) {
  if (!isPlainObject(step)) return step;
  const copy = { ...step };
  if (copy.action === "press" && copy.value === undefined && typeof copy.key === "string") {
    copy.value = copy.key;
    delete copy.key;
  }
  if (copy.action === "select" && copy.value === undefined && typeof copy.label === "string") {
    copy.value = copy.label;
    delete copy.label;
  }
  return copy;
}

function normalizeActParams(parsed) {
  let p = parsed;
  if (Array.isArray(parsed)) {
    p = { steps: parsed };
  } else if (isPlainObject(parsed) && parsed.steps === undefined && typeof parsed.action === "string") {
    const { diff, ...step } = parsed;
    p = diff !== undefined ? { steps: [step], diff } : { steps: [step] };
  }
  if (isPlainObject(p) && Array.isArray(p.steps)) {
    return { ...p, steps: p.steps.map(normalizeActStep) };
  }
  return p;
}

/**
 * Extract CLI-only snapshot options (match, contextLines) and normalize selector:"body"
 * so older add-on builds (0.3.10) do not fail with "No element matches selector body".
 */
export function prepareSnapshotParams(rawObj, path = "snapshot") {
  if (!isPlainObject(rawObj)) return { params: rawObj, filter: null };
  const params = { ...rawObj };
  let filter = null;

  if (typeof params.selector === "string" && params.selector.trim().toLowerCase() === "body") {
    delete params.selector;
  }

  if (params.match !== undefined || params.contextLines !== undefined) {
    if (params.match === undefined) {
      throw new Error(`${path}: contextLines requires match`);
    }
    if (typeof params.match !== "string" || !params.match.trim()) {
      throw new Error(`${path}: match must be a non-empty regex or text string`);
    }
    let regex;
    try {
      regex = new RegExp(params.match, "i");
    } catch (e) {
      throw new Error(`${path}: invalid match regex: ${e instanceof Error ? e.message : String(e)}`);
    }
    const contextLines = params.contextLines ?? 1;
    if (!Number.isSafeInteger(contextLines) || contextLines < 0 || contextLines > 10) {
      throw new Error(`${path}: contextLines must be an integer from 0 to 10`);
    }
    filter = { pattern: params.match, regex, contextLines };
    delete params.match;
    delete params.contextLines;
  }

  return { params, filter };
}

/** Parse and normalize raw JSON or shorthand string for a CLI command. */
export function parseCommandPayload(cmd, raw) {
  if (cmd === "navigate" && typeof raw === "string") {
    const trimmed = raw.trim();
    if (HTTP_RE.test(trimmed)) return { url: trimmed };
    if (NAV_ACTIONS.has(trimmed)) return { action: trimmed };
  }
  if (cmd === "eval" && typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed && !trimmed.startsWith("{")) {
      throw new Error(`eval expects a JSON object, e.g. '{"code":"return document.title"}' (requires "Allow page JavaScript" in Zen Bridge popup)`);
    }
  }
  const parsed = JSON.parse(raw ?? "{}");
  if (cmd === "extract") return normalizeExtractParams(parsed);
  if (cmd === "act") return normalizeActParams(parsed);
  return parsed;
}

/** Filter snapshot text lines by regex with surrounding context lines. */
export function filterSnapshotText(fullText, { pattern, regex, contextLines }, maxChars = 10_000) {
  const lines = fullText.split("\n");
  const matchedIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (regex.test(lines[i])) matchedIndices.push(i);
  }
  if (!matchedIndices.length) {
    return { text: "", match: pattern, matchedLines: 0, totalLines: lines.length, truncated: false };
  }

  const ranges = [];
  for (const idx of matchedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const chunks = ranges.map(([start, end]) => lines.slice(start, end + 1).join("\n"));
  const joined = chunks.join("\n...\n");
  const truncated = joined.length > maxChars;
  const text = truncated ? `${joined.slice(0, maxChars)}\n... [truncated; narrow match or increase maxChars]` : joined;
  return { text, match: pattern, matchedLines: matchedIndices.length, totalLines: lines.length, truncated };
}

/** Build the CLI response for a filtered snapshot, explicitly flagging incomplete scans. */
export function buildFilteredSnapshotResponse(firstPage, filtered, scannedChars, nextOffset, explicitOffset) {
  const out = {
    title: firstPage.title,
    url: firstPage.url,
    documentId: firstPage.documentId,
    ...filtered,
    ...(explicitOffset !== undefined ? { offset: firstPage.offset } : {}),
    total: firstPage.total,
    scannedChars,
    nextOffset,
    refs: firstPage.refs,
  };
  if (nextOffset !== null) out.scanTruncated = true;
  return out;
}

/** Strip noisy ` options: ...` suffix from completed select step summaries in failure output. */
function compactStepSummary(stepText) {
  if (typeof stepText !== "string") return stepText;
  const idx = stepText.indexOf(" options: ");
  return idx === -1 ? stepText : stepText.slice(0, idx);
}

/**
 * Format an `act` failure with `error` and `failedStep` FIRST so line-truncating runtimes
 * (such as omp's 768-byte single-line truncation) never hide the actual error message.
 */
export function formatActFailure(result) {
  const steps = Array.isArray(result.steps) ? result.steps : [];
  const out = { error: result.error };
  if (result.failedStep !== undefined) out.failedStep = result.failedStep;
  if (result.code !== undefined) out.code = result.code;
  out.completedCount = steps.length;
  out.steps = steps.map(compactStepSummary);
  if (result.scrolls !== undefined) out.scrolls = result.scrolls;
  if (result.tab !== undefined) out.tab = result.tab;
  if (result.tabError !== undefined) out.tabError = result.tabError;
  return out;
}
