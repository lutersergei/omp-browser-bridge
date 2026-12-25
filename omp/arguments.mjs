import { checkKeys, extractProperties, target, validateSteps, validateTimeout } from "../firefox/steps.js";

const snapshot = ["selector", "frameSelector", "mode", "scope", "offset", "maxChars", "includePopovers"];
const extract = ["kind", "selector", "frameSelector", "offset", "limit", "maxTextChars"];
const fields = {
  snapshot,
  act: ["steps", "diff", "timeoutMs"],
  download: [...target, "expectedUrl", "timeoutMs"],
  saveImage: [...target, "timeoutMs"],
  screenshot: [...target, "fullPage", "format", "quality", "scale"],
  navigate: ["url", "action", "timeoutMs"],
  eval: ["code", "args", "frameSelector", "timeoutMs"],
};

function waitConditions(step) {
  if (step?.action !== "wait") return [];
  return Array.isArray(step.anyOf) ? [step, ...step.anyOf] : [step];
}

export function checkActSupport(info, steps) {
  if (!info?.roleName && steps.some(s => s.role !== undefined)) throw new Error("Update the Firefox add-on to use role and name");
  if (!info?.pointerOffsets && steps.some(s => s.offsetX !== undefined)) throw new Error("Update the Firefox add-on to use pointer offsets");
  if (!info?.delayMs && steps.some(s => s.delayMs !== undefined)) throw new Error("Update the Firefox add-on and native host to use delayMs");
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
  if (!info?.blur && steps.some(s => s.action === "blur")) {
    throw new Error("Update the Firefox add-on to use blur");
  }
  if (!info?.actionText && steps.some(s => s.action !== "wait" && (s.text !== undefined || s.exactText !== undefined))) {
    throw new Error("Update the Firefox add-on to target actions by text before running this batch");
  }
}

export const checkWaitSupport = checkActSupport;

export function checkSaveImageSupport(info) {
  if (!info?.saveImage) {
    throw new Error("Update the Firefox add-on to use save-image");
  }
}

export function checkSnapshotSupport(info, options) {
  if (options && typeof options === "object" && options.includePopovers === true && !info?.snapshotPopovers) {
    throw new Error("Update the Firefox add-on to use includePopovers");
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
  if (command === "save-image") command = "saveImage";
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
  if (command === "snapshot") {
    if (options.includePopovers !== undefined && typeof options.includePopovers !== "boolean") {
      throw new Error("snapshot: includePopovers must be boolean");
    }
    return;
  }
  if (command === "act") {
    if (options.diff !== undefined && typeof options.diff !== "boolean") {
      checkKeys(options.diff, snapshot, "act.diff");
      if (options.diff.selector !== undefined && (typeof options.diff.selector !== "string" || !options.diff.selector.trim())) {
        throw new Error("act.diff: invalid selector");
      }
      if (options.diff.frameSelector !== undefined && (typeof options.diff.frameSelector !== "string" || !options.diff.frameSelector.trim())) {
        throw new Error("act.diff: invalid frameSelector");
      }
      if (options.diff.includePopovers !== undefined && typeof options.diff.includePopovers !== "boolean") {
        throw new Error("act.diff: includePopovers must be boolean");
      }
    }
    return validateSteps(options.steps, options.timeoutMs);
  }
  if (command === "saveImage") {
    const { ref, selector, frameSelector, timeoutMs } = options;
    if ((ref === undefined) === !selector) throw new Error("save-image: provide either ref or selector");
    if (ref !== undefined && (!Number.isSafeInteger(ref) || ref < 1)) throw new Error("save-image: invalid ref");
    if (selector !== undefined && (typeof selector !== "string" || !selector.trim())) throw new Error("save-image: invalid selector");
    if (frameSelector !== undefined) {
      if (ref !== undefined) throw new Error("save-image: use frameSelector with selector, not ref");
      if (typeof frameSelector !== "string" || !frameSelector.trim()) throw new Error("save-image: invalid frameSelector");
    }
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000)) {
      throw new Error("save-image: timeoutMs must be between 1000 and 300000");
    }
    return;
  }
  validateTimeout(options.timeoutMs, command, 5000);
}

// Older add-ons accept tableIndex but always return the first table.
export function checkTableResult(request, result) {
  if (request.kind === "table" && request.tableIndex !== undefined && result?.tableIndex !== request.tableIndex) {
    throw new Error("Update the Firefox add-on to use tableIndex; the requested table could not be verified");
  }
}
