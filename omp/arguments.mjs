import { checkKeys, target, validateSteps, validateTimeout } from "../firefox/steps.js";

const snapshot = ["selector", "frameSelector", "mode", "scope", "offset", "maxChars"];
const extract = ["kind", "selector", "frameSelector", "offset", "limit", "maxTextChars"];
const fields = {
  snapshot,
  act: ["steps", "diff", "timeoutMs"],
  download: [...target, "expectedUrl", "timeoutMs"],
  screenshot: [...target, "fullPage", "format", "quality", "scale"],
  navigate: ["url", "action", "timeoutMs"],
  eval: ["code", "args", "frameSelector", "timeoutMs"],
};

export function checkWaitSupport(info, steps) {
  if (!info?.waitAnyOf && steps.some(s => s.anyOf !== undefined)) throw new Error("Update the Firefox add-on to use wait.anyOf");
  if (!info?.exactWait && steps.some(s => s.exactText !== undefined || s.exactValue !== undefined)) {
    throw new Error("Update the Firefox add-on to use exact waits");
  }
}

export function checkAttributeSupport(info, fields) {
  if (!info?.extractAttributes && fields && Object.values(fields).some(field => typeof field !== "string")) {
    throw new Error("Update the Firefox add-on to extract attributes");
  }
}

export function validateOptions(command, options) {
  if (command === "extract") {
    const table = options?.kind === "table";
    checkKeys(options, [...extract, table ? "tableIndex" : "fields"], command);
    if (!table && options.kind !== "items") throw new Error("extract: kind must be table or items");
    if (!table && options.fields) {
      for (const [key, spec] of Object.entries(options.fields)) {
        if (typeof spec === "string") continue;
        const path = `extract.fields.${key}`;
        checkKeys(spec, ["selector", "attr"], path);
        if (typeof spec.attr !== "string" || !spec.attr) throw new Error(`${path}: attr is required`);
      }
    }
    if (table && options.tableIndex !== undefined && (!Number.isSafeInteger(options.tableIndex) || options.tableIndex < 0)) {
      throw new Error("extract: tableIndex must be a non-negative integer (zero-based)");
    }
    return;
  }
  if (!Object.hasOwn(fields, command)) throw new Error("Unknown operation; see zen-bridge --help");
  checkKeys(options, fields[command], command);
  if (command === "act") {
    if (options.diff !== undefined && typeof options.diff !== "boolean") checkKeys(options.diff, snapshot, "act.diff");
    return validateSteps(options.steps, options.timeoutMs);
  }
  validateTimeout(options.timeoutMs, command, 5000);
}

// Older add-ons accept tableIndex but always return the first table.
export function checkTableResult(request, result) {
  if (request.kind === "table" && request.tableIndex !== undefined && result?.tableIndex !== request.tableIndex) {
    throw new Error("Update the Firefox add-on to use tableIndex; the requested table could not be verified");
  }
}
