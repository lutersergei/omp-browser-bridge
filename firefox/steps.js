// The add-on accepts native clients directly. Keep its preflight identical to OMP and the CLI.
export const target = ["ref", "selector", "frameSelector"];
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

export function checkKeys(object, allowed, path) {
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error(`${path}: expected a JSON object`);
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      throw new Error(`${path}: unknown field ${JSON.stringify(key)}, expected: ${allowed.join(", ")}`);
    }
  }
}

// A delay beyond the signed 32-bit timer range can fire immediately instead.
export function validateTimeout(ms, path, reserve = 0) {
  if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647 - reserve)) {
    throw new Error(`${path}: timeoutMs must be a non-negative integer up to ${2_147_483_647 - reserve}`);
  }
}

function nonempty(s) {
  return typeof s === "string" && s.trim().length > 0;
}

function validateSelectors(step, path, probe) {
  for (const key of ["selector", "frameSelector"]) {
    if (step[key] === undefined) continue;
    if (!nonempty(step[key])) throw new Error(`${path}: invalid ${key}`);
    // Parse CSS on a detached element in Firefox, without requiring the target to exist yet.
    probe?.querySelector(step[key]);
  }
}

function validateCondition(c, path, probe) {
  validateSelectors(c, path, probe);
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

function validateAction(step, path, probe) {
  const { action, ref, selector, value, files } = step;
  validateSelectors(step, path, probe);
  if (ref !== undefined && (!Number.isSafeInteger(ref) || ref < 1)) throw new Error(`${path}: invalid ref`);
  if (ref !== undefined && selector) throw new Error(`${path}: use either ref or selector`);
  if (ref === undefined && !selector && (step.frameSelector || (action !== "press" && action !== "scroll"))) {
    throw new Error(`${path}: ${action} needs ref or selector`);
  }
  if (stepFields[action] === input && action !== "scroll") {
    const multiple = action === "select" && Array.isArray(value) && value.length && value.every(v => typeof v === "string");
    if ((!multiple && typeof value !== "string") || (action === "press" && !value)) {
      throw new Error(`${path}: ${action} needs value`);
    }
  }
  if (action === "scroll" && value !== undefined && !["up", "down", "top", "bottom"].includes(value) &&
      !Number.isFinite(value) && !(nonempty(value) && Number.isFinite(Number(value)))) {
    throw new Error(`${path}: scroll needs up/down/top/bottom or pixels`);
  }
  if (action === "upload" && (!Array.isArray(files) || !files.length || !files.every(nonempty))) {
    throw new Error(`${path}: upload needs a nonempty files array`);
  }
}

// Return the RPC budget so both clients account for the same per-step deadlines.
export function validateSteps(steps, timeoutMs = 15_000, probe = undefined) {
  if (!Array.isArray(steps) || !steps.length) throw new Error("act requires a nonempty steps array");
  validateTimeout(timeoutMs, "act");
  let budget = 10_000;
  for (const [i, step] of steps.entries()) {
    const path = `act.steps[${i}]`;
    if (!actions.includes(step?.action)) throw new Error(`${path}: expected action: ${actions.join(", ")}`);
    checkKeys(step, ["action", ...stepFields[step.action]], path);
    validateTimeout(step.timeoutMs, path);
    budget += (step.timeoutMs ?? (step.action === "upload" ? 60_000 : 10_000)) + timeoutMs;
    if (step.action !== "wait") {
      validateAction(step, path, probe);
      continue;
    }
    if (step.anyOf === undefined) {
      validateCondition(step, path, probe);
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
      if (!nonempty(entry.name) || entry.name.length > 64 || names.has(entry.name)) {
        throw new Error(`${label}: provide a unique name (1 to 64 characters)`);
      }
      names.add(entry.name);
      validateCondition(entry, label, probe);
    }
  }
  validateTimeout(budget, "Combined act timeout");
  return budget;
}
