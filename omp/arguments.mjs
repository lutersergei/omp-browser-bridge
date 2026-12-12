const target = ["ref", "selector", "frameSelector"];
const input = [...target, "value"];
const condition = ["selector", "frameSelector", "text", "exactText", "exactValue", "url", "gone"];
const stepFields = {
  click: target, dblclick: target, hover: target, focus: target,
  fill: input, type: input, press: input, select: input,
  check: target, uncheck: target, submit: target, scroll: input,
  wait: [...condition, "timeoutMs", "anyOf"],
  upload: [...target, "files"],
};
export const actions = /** @type {[string, ...string[]]} */ (Object.keys(stepFields));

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

function checkKeys(object, allowed, path) {
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error(`${path}: expected a JSON object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      throw new Error(`${path}: unknown field ${JSON.stringify(key)}, expected: ${allowed.join(", ")}`);
    }
  }
}

function validateCondition(c, path) {
  for (const key of condition) {
    if (c[key] !== undefined && typeof c[key] !== (key === "gone" ? "boolean" : "string")) {
      throw new Error(`${path}: invalid ${key}`);
    }
  }
  if (!c.selector && !c.text && !c.url) throw new Error(`${path}: wait needs selector, text, or url`);
  if (c.exactText !== undefined || c.exactValue !== undefined) {
    if (!c.selector || c.text !== undefined || c.gone || (c.exactText !== undefined && c.exactValue !== undefined)) {
      throw new Error(`${path}: exact waits require selector and either exactText or exactValue, without text or gone:true`);
    }
  }
}

// Validate the whole batch before the first click or file upload.
export function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new Error("act requires a nonempty steps array");
  for (const [i, step] of steps.entries()) {
    const path = `act.steps[${i}]`;
    if (!actions.includes(step?.action)) throw new Error(`${path}: expected action: ${actions.join(", ")}`);
    checkKeys(step, ["action", ...stepFields[step.action]], path);
    if (step.action !== "wait") continue;
    if (step.timeoutMs !== undefined && (!Number.isSafeInteger(step.timeoutMs) || step.timeoutMs < 0)) {
      throw new Error(`${path}: timeoutMs must be a non-negative integer`);
    }
    if (step.anyOf === undefined) {
      validateCondition(step, path);
      continue;
    }
    // A matched error or confirmation must not trigger the next unconditional click.
    if (i !== steps.length - 1) throw new Error(`${path}: wait with anyOf must be the last step`);
    checkKeys(step, ["action", "timeoutMs", "anyOf"], path);
    if (!Array.isArray(step.anyOf) || step.anyOf.length < 2 || step.anyOf.length > 16) {
      throw new Error(`${path}: anyOf needs 2 to 16 named conditions`);
    }
    const names = new Set();
    for (const [j, entry] of step.anyOf.entries()) {
      const label = `${path}.anyOf[${j}]`;
      checkKeys(entry, ["name", ...condition], label);
      if (typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 64 || names.has(entry.name)) {
        throw new Error(`${label}: provide a unique name (1 to 64 characters)`);
      }
      names.add(entry.name);
      validateCondition(entry, label);
    }
  }
}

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
    validateSteps(options.steps);
    if (options.diff !== undefined && typeof options.diff !== "boolean") checkKeys(options.diff, snapshot, "act.diff");
  }
}

// Older add-ons accept tableIndex but always return the first table.
export function checkTableResult(request, result) {
  if (request.kind === "table" && request.tableIndex !== undefined && result?.tableIndex !== request.tableIndex) {
    throw new Error("Update the Firefox add-on to use tableIndex; the requested table could not be verified");
  }
}
