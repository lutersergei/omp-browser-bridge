// The add-on accepts native clients directly. Keep its preflight identical to OMP and the CLI.
export const target = ["ref", "selector", "frameSelector"];
const named = ["role", "name", "exactName"];
const actionTarget = [...target, "text", "exactText", ...named];
const pointer = [...actionTarget, "offsetX", "offsetY"];
const input = [...actionTarget, "value"];
const condition = ["selector", "frameSelector", "text", "exactText", "exactValue", "url", "gone", "image", "previousSrc"];
export const extractProperties = /** @type {[string, ...string[]]} */ ([
  "naturalWidth", "naturalHeight", "complete", "currentSrc", "rectWidth", "rectHeight",
]);
const waitOptions = ["action", "timeoutMs", "anyOf", "scope", "changed", "loadingSelector", "frameSelector"];
const stepFields = {
  click: pointer, dblclick: pointer, hover: pointer, focus: actionTarget, blur: actionTarget,
  fill: input, type: input, press: input, select: input,
  check: actionTarget, uncheck: actionTarget, submit: actionTarget, scroll: input,
  wait: [...condition, ...named, "delayMs", "timeoutMs", "anyOf", "scope", "changed", "loadingSelector"],
  upload: [...actionTarget, "files"],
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

function validateRole(step, path) {
  const { role, name, exactName } = step;
  if (!nonempty(role) || /\s/.test(role) || (name === undefined) === (exactName === undefined) ||
      !nonempty(name === undefined ? exactName : name)) {
    throw new Error(`${path}: use role with either name or exactName (non-empty strings)`);
  }
  if (["ref", "selector", "text", "exactText", "exactValue", "image", "previousSrc"].some(k => step[k] !== undefined)) {
    throw new Error(`${path}: role cannot be combined with ref, selector, text, value or image conditions`);
  }
}

function validateCondition(c, path, probe, scoped) {
  validateSelectors(c, path, probe);
  for (const key of condition) {
    if (c[key] !== undefined && typeof c[key] !== (key === "gone" ? "boolean" : "string")) {
      throw new Error(`${path}: invalid ${key}`);
    }
  }
  if (c.role !== undefined) return;
  if (!c.selector && !c.text && !c.url) throw new Error(`${path}: wait needs selector, text, role or url`);
  if (scoped && !c.selector && !c.text) throw new Error(`${path}: scoped wait needs selector or text, or role with name`);
  if (c.exactText !== undefined || c.exactValue !== undefined) {
    if (!c.selector || c.text !== undefined || c.gone || (c.exactText !== undefined && c.exactValue !== undefined)) {
      throw new Error(`${path}: exact waits require selector and either exactText or exactValue, without text or gone:true`);
    }
  }
  if (c.image !== undefined && c.image !== "decoded") {
    throw new Error(`${path}: image must be "decoded"`);
  }
  if (c.previousSrc !== undefined) {
    if (!nonempty(c.previousSrc)) throw new Error(`${path}: previousSrc must be a non-empty string`);
    if (c.image === undefined) throw new Error(`${path}: previousSrc requires image: "decoded"`);
  }
  if (c.image !== undefined) {
    if (!c.selector || c.gone || c.text !== undefined || c.exactText !== undefined || c.exactValue !== undefined) {
      throw new Error(`${path}: image waits require selector without text, exactText, exactValue, or gone:true`);
    }
  }
}

function validateAction(step, path, probe) {
  const { action, ref, selector, value, files, text, exactText } = step;
  validateSelectors(step, path, probe);
  if (ref !== undefined && (!Number.isSafeInteger(ref) || ref < 1)) throw new Error(`${path}: invalid ref`);
  if (ref !== undefined && selector) throw new Error(`${path}: use either ref or selector`);
  if (text !== undefined && !nonempty(text)) throw new Error(`${path}: text must be a non-empty string`);
  if (exactText !== undefined && !nonempty(exactText)) throw new Error(`${path}: exactText must be a non-empty string`);
  if (text !== undefined && exactText !== undefined) throw new Error(`${path}: use either text or exactText`);
  if ((text !== undefined || exactText !== undefined) && !selector) {
    throw new Error(`${path}: text and exactText require selector`);
  }
  if (ref === undefined && !selector && !step.role && (step.frameSelector || (action !== "press" && action !== "scroll"))) {
    throw new Error(`${path}: ${action} needs ref or selector or role with name`);
  }
  if (step.offsetX !== undefined || step.offsetY !== undefined) {
    if (![step.offsetX, step.offsetY].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) {
      throw new Error(`${path}: provide both offsetX and offsetY as fractions from 0 to 1`);
    }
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
    if (step.delayMs !== undefined) {
      checkKeys(step, ["action", "delayMs"], path);
      if (!Number.isInteger(step.delayMs) || step.delayMs < 0 || step.delayMs > 5000) {
        throw new Error(`${path}: delayMs must be an integer from 0 to 5000`);
      }
      budget += step.delayMs;
      continue;
    }
    // anyOf.name labels an outcome, not the accessible name of a target.
    if (named.some(k => step[k] !== undefined)) validateRole(step, path);
    validateTimeout(step.timeoutMs, path);
    budget += (step.timeoutMs ?? (step.action === "upload" ? 60_000 : 10_000)) + timeoutMs;
    if (step.action !== "wait") {
      validateAction(step, path, probe);
      continue;
    }
    if (step.scope !== undefined) {
      for (const key of ["scope", "loadingSelector"]) {
        if (step[key] === undefined) continue;
        if (!nonempty(step[key])) throw new Error(`${path}: invalid ${key}`);
        probe?.querySelector(step[key]);
      }
      if (step.changed !== undefined && typeof step.changed !== "boolean") throw new Error(`${path}: changed must be boolean`);
      if (step.changed && !["fill", "type"].includes(steps[i - 1]?.action)) {
        throw new Error(`${path}: changed requires an immediately preceding fill or type in the same batch`);
      }
    } else if (step.changed !== undefined || step.loadingSelector !== undefined) {
      throw new Error(`${path}: changed and loadingSelector require scope`);
    }
    if (step.anyOf === undefined) {
      validateCondition(step, path, probe, step.scope);
      if (step.image !== undefined) {
        if (step.changed) throw new Error(`${path}: changed cannot be used with image waits`);
        if (step.timeoutMs === 0) throw new Error(`${path}: image: "decoded" requires timeoutMs > 0`);
      }
      continue;
    }
    // A matched error or confirmation must not trigger the next unconditional click.
    if (i !== steps.length - 1) throw new Error(`${path}: wait with anyOf must be the last step`);
    checkKeys(step, step.scope ? waitOptions : ["action", "timeoutMs", "anyOf"], path);
    if (step.scope && step.frameSelector !== undefined) validateSelectors(step, path, probe);
    if (!Array.isArray(step.anyOf) || step.anyOf.length < 2 || step.anyOf.length > 16) {
      throw new Error(`${path}: anyOf needs 2 to 16 named conditions`);
    }
    const names = new Set();
    let hasImage = false;
    for (const [j, entry] of step.anyOf.entries()) {
      const label = `${path}.anyOf[${j}]`;
      checkKeys(entry, ["name", ...condition], label);
      if (!nonempty(entry.name) || entry.name.length > 64 || names.has(entry.name)) {
        throw new Error(`${label}: provide a unique name (1 to 64 characters)`);
      }
      names.add(entry.name);
      if (step.scope && entry.frameSelector !== undefined) throw new Error(`${label}: set frameSelector on the scoped wait`);
      validateCondition(entry, label, probe, step.scope);
      if (entry.image !== undefined) hasImage = true;
    }
    if (hasImage) {
      if (step.changed) throw new Error(`${path}: changed cannot be used with image waits`);
      if (step.timeoutMs === 0) throw new Error(`${path}: image: "decoded" requires timeoutMs > 0`);
    }
  }
  validateTimeout(budget, "Combined act timeout");
  return budget;
}
