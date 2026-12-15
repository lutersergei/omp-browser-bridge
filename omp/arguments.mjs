import { checkKeys, extractProperties, target, validateSteps, validateTimeout } from "../firefox/steps.js";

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

function waitConditions(step) {
  return Array.isArray(step.anyOf) ? [step, ...step.anyOf] : [step];
}

export function checkWaitSupport(info, steps) {
  if (!info?.scopedWait && steps.some(s => s.scope !== undefined)) {
    throw new Error("Update the Firefox add-on to use scoped waits before running this batch");
  }
  if (!info?.waitAnyOf && steps.some(s => s.anyOf !== undefined)) throw new Error("Update the Firefox add-on to use wait.anyOf");
  if (!info?.exactWait && steps.some(s => waitConditions(s).some(c => c.exactText !== undefined || c.exactValue !== undefined))) {
    throw new Error("Update the Firefox add-on to use exact waits");
  }
  if (!info?.imageWait && steps.some(s => waitConditions(s).some(c => c.image !== undefined || c.previousSrc !== undefined))) {
    throw new Error("Update the Firefox add-on to wait for decoded images");
  }
}

export function checkAttributeSupport(info, fields) {
  if (!fields || typeof fields !== "object") return;
  const descriptors = Object.values(fields).filter(field => field && typeof field === "object");
  if (!info?.extractAttributes && descriptors.some(field => field.attr !== undefined)) {
    throw new Error("Update the Firefox add-on to extract attributes");
  }
  if (!info?.extractProperties && descriptors.some(field => field.prop !== undefined)) {
    throw new Error("Update the Firefox add-on to extract element properties");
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
        checkKeys(spec, ["selector", "attr", "prop"], path);
        const hasAttr = spec.attr !== undefined;
        const hasProp = spec.prop !== undefined;
        if (hasAttr === hasProp) throw new Error(`${path}: provide either attr or prop`);
        if (hasAttr && (typeof spec.attr !== "string" || !spec.attr)) throw new Error(`${path}: attr is required`);
        if (hasProp && (typeof spec.prop !== "string" || !extractProperties.includes(spec.prop))) {
          throw new Error(`${path}: unknown prop ${JSON.stringify(spec.prop)}, expected: ${extractProperties.join(", ")}`);
        }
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
