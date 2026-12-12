const target = ["ref", "selector", "frameSelector"];
const input = [...target, "value"];
const stepFields = {
  click: target, dblclick: target, hover: target, focus: target,
  fill: input, type: input, press: input, select: input,
  check: target, uncheck: target, submit: target, scroll: input,
  wait: ["selector", "frameSelector", "text", "exactText", "exactValue", "url", "gone", "timeoutMs"],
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

// Validate the whole batch before the first click or file upload. Field names in
// items.fields and objects inside eval.args are user data, not bridge options.
export function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new Error("act requires a nonempty steps array");
  for (const [i, step] of steps.entries()) {
    const path = `act.steps[${i}]`;
    if (!actions.includes(step?.action)) throw new Error(`${path}: expected action: ${actions.join(", ")}`);
    checkKeys(step, ["action", ...stepFields[step.action]], path);
    if (step.action === "wait" && (step.exactText !== undefined || step.exactValue !== undefined)) {
      if (!step.selector || step.text !== undefined || step.gone || (step.exactText !== undefined && step.exactValue !== undefined)) {
        throw new Error(`${path}: exact waits require selector and either exactText or exactValue, without text or gone:true`);
      }
    }
  }
}

export function validateOptions(command, options) {
  if (command === "extract") {
    const table = options?.kind === "table";
    checkKeys(options, [...extract, table ? "tableIndex" : "fields"], command);
    if (!table && options.kind !== "items") throw new Error("extract: kind must be table or items");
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
