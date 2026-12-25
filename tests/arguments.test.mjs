import test from "node:test";
import assert from "node:assert/strict";
import { checkActSupport, checkAttributeSupport, checkSaveImageSupport, checkSnapshotSupport, checkTableResult, checkWaitSupport, validateOptions } from "../omp/arguments.mjs";

test("misspelled keys report the failing command or nested step and the supported keys", () => {
  const click = { action: "click", selector: "button" };
  for (const [command, options, expected] of [
    ["extract", { kind: "table", selector: "article table", index: 1 }, /extract: unknown field "index", expected: .*tableIndex/],
    ["screenshot", { full_page: true }, /unknown field "full_page", expected: .*fullPage/],
    ["snapshot", { max_chars: 50 }, /unknown field "max_chars", expected: .*maxChars/],
    ["act", { steps: [click, { action: "press", key: "Enter" }] }, /act.steps\[1\]: unknown field "key", expected: .*value/],
    ["act", { steps: [click, { action: "wait", timeout: 1 }] }, /unknown field "timeout", expected: .*timeoutMs/],
    ["act", { steps: [click], diff: { max_chars: 1 } }, /act.diff: unknown field "max_chars", expected: .*maxChars/],
    ["extract", { kind: "table", tableIndex: 0.1 }, /non-negative integer/],
    ["extract", { kind: "items", fields: { url: { attribute: "href" } } }, /extract.fields.url: unknown field "attribute", expected: selector, attr, prop/],
    ["extract", { kind: "items", fields: { url: { selector: "a" } } }, /provide either attr or prop/],
    ["extract", { kind: "items", fields: { img: { selector: "img", attr: "src", prop: "currentSrc" } } }, /provide either attr or prop/],
    ["extract", { kind: "items", fields: { img: { selector: "img", prop: "outerHTML" } } }, /unknown prop "outerHTML", expected: naturalWidth/],
  ]) assert.throws(() => validateOptions(command, options), expected);
});

test("explicit clearing is valid, but missing input and invalid timers cannot reach the bridge", () => {
  const fill = { action: "fill", selector: "#name" };
  const clear = { ...fill, value: "" };
  const budget = validateOptions("act", { steps: [clear], timeoutMs: 0 });
  assert.ok(Number.isSafeInteger(budget) && budget > 0);
  for (const value of [undefined, null, false, 42]) {
    assert.throws(() => validateOptions("act", { steps: [{ ...fill, value }] }), /fill needs value/);
  }
  for (const timeoutMs of ["5s", null, -1, 0.1, 2 ** 31, 2 ** 31 - 1]) {
    assert.throws(() => validateOptions("act", { steps: [clear], timeoutMs }), /timeoutMs/);
    assert.throws(() => validateOptions("navigate", { url: "https://example.test", timeoutMs }), /timeoutMs/);
  }
});

test("pointer targets, names and pauses cannot silently degrade before a batch", () => {
  const click = { action: "click", selector: "#apply" };
  const named = { action: "click", role: "button", name: "Select folder" };
  const point = { action: "hover", ref: 1, offsetX: 0, offsetY: 1 };
  const delay = { action: "wait", delayMs: 5000 };
  for (const step of [named, point, delay]) {
    assert.throws(() => checkActSupport({ actionText: true }, [click, step]), /Update the Firefox add-on/);
  }
  for (const [step, reason] of [
    [{ ...point, offsetX: undefined }, /both offsetX/],
    [{ ...point, offsetY: 1.001 }, /offsetY/],
    [{ ...point, offsetX: -0.01 }, /offsetX/],
    [{ ...point, offsetX: "0" }, /offsetX/],
    [{ ...point, action: "focus" }, /unknown field/],
    [{ ...named, ref: 1 }, /cannot be combined/],
    [{ ...named, selector: "button" }, /cannot be combined/],
    [{ ...named, exactName: "New" }, /either name/],
    [{ ...named, name: " " }, /either name/],
    [{ ...named, role: undefined }, /use role/],
    [{ ...named, action: "wait", text: "New" }, /cannot be combined/],
    [{ ...delay, selector: "#save" }, /unknown field/],
    [{ ...delay, timeoutMs: 250 }, /unknown field/],
    [{ ...delay, anyOf: [] }, /unknown field/],
    ...[-1, 0.3, 5001, "300"].map(delayMs => [{ ...delay, delayMs }, /delayMs/]),
  ]) assert.throws(() => validateOptions("act", { steps: [click, step] }), reason);
  const budget = steps => validateOptions("act", { steps });
  assert.equal(budget([named, point, delay]) - budget([named, point]), 5000);
});

test("scoped waits validate the capture point and require a supporting add-on before input", () => {
  const fill = { action: "fill", selector: "#q", value: "Bach" };
  const wait = {
    action: "wait", scope: "#results", changed: true, loadingSelector: ".spinner",
    anyOf: [{ name: "found", text: "Bach" }, { name: "empty", selector: ".empty" }],
  };
  const steps = [fill, wait];
  assert.throws(() => checkWaitSupport({ waitAnyOf: true }, steps), /Update.*scoped waits/);
  assert.throws(() => validateOptions("act", { steps: [wait] }), /preceding fill/);
  for (const [options, reason] of [
    [{ scope: "" }, /invalid scope/],
    [{ changed: "yes" }, /boolean/],
    [{ loadingSelector: 1 }, /invalid loadingSelector/],
    [{ anyOf: [wait.anyOf[0], { name: "other", url: "/done" }] }, /needs selector or text/],
    [{ anyOf: [wait.anyOf[0], { name: "other", text: "OK", frameSelector: "iframe" }] }, /outer|scoped wait/],
  ]) assert.throws(() => validateOptions("act", { steps: [fill, { ...wait, ...options }] }), reason);
  assert.throws(() => validateOptions("act", { steps: [fill, { action: "wait", text: "ready", changed: true }] }), /require scope/);
});

test("reject invalid alternatives before running the first click", () => {
  const click = { action: "click", selector: "#send" };
  const saved = { name: "saved", selector: "#status", exactText: "OK" };
  const dialog = { name: "confirm", selector: "dialog" };
  const wait = { action: "wait", anyOf: [saved, dialog] };
  for (const [steps, expected] of [
    [[click, wait, click], /last step/],
    [[click, { ...wait, anyOf: [] }], /2 to 16/],
    [[click, { ...wait, anyOf: [saved, saved] }], /unique name/],
    [[click, { ...wait, selector: "#other" }], /unknown field "selector"/],
    [[click, { ...wait, anyOf: [saved, { ...dialog, timeoutMs: 200 }] }], /anyOf\[1\]: unknown field "timeoutMs"/],
    [[click, { ...wait, anyOf: [saved, { name: "empty" }] }], /needs selector/],
    [[click, { ...wait, anyOf: [dialog, { ...saved, gone: true }] }], /exact waits require/],
  ]) assert.throws(() => validateOptions("act", { steps }), expected);
  assert.throws(() => checkWaitSupport({ exactWait: true }, [click, wait]), /Update.*anyOf/);
  assert.throws(() => checkWaitSupport({ waitAnyOf: true }, [click, wait]), /Update.*exact waits/);
  assert.throws(() => checkAttributeSupport({}, { url: { attr: "href" } }), /Update.*attributes/);
  assert.throws(() => checkAttributeSupport({ extractAttributes: true }, { nw: { prop: "naturalWidth" } }), /Update.*properties/);
  assert.doesNotThrow(() => checkAttributeSupport({ extractProperties: true }, { nw: { prop: "naturalWidth" } }));
});

test("image waits validate options, combinations and add-on support before any action runs", () => {
  const click = { action: "click", selector: "#next" };
  const decoded = { action: "wait", selector: "#imgPage", image: "decoded", previousSrc: "https://example.test/15.jpg", timeoutMs: 15_000 };
  validateOptions("act", { steps: [click, decoded] });
  validateOptions("act", {
    steps: [click, {
      action: "wait", scope: "#viewer", loadingSelector: ".spinner", timeoutMs: 5000,
      anyOf: [{ name: "error", selector: ".err" }, { name: "ready", selector: "#imgPage", image: "decoded" }],
    }],
  });
  validateOptions("extract", {
    kind: "items", selector: "#imgPage",
    fields: { nw: { prop: "naturalWidth" }, nh: { prop: "naturalHeight" }, done: { prop: "complete" }, src: { prop: "currentSrc" }, rw: { prop: "rectWidth" }, rh: { prop: "rectHeight" } },
  });

  for (const [steps, expected] of [
    [[{ action: "wait", selector: "#img", image: "loaded" }], /image must be "decoded"/],
    [[{ action: "wait", image: "decoded" }], /needs selector/],
    [[{ action: "wait", selector: "#img", image: "decoded", gone: true }], /image waits require selector without/],
    [[{ action: "wait", selector: "#img", image: "decoded", text: "ok" }], /image waits require selector without/],
    [[{ action: "wait", selector: "#img", image: "decoded", exactText: "ok" }], /image waits require selector without/],
    [[{ action: "wait", selector: "#img", previousSrc: "https://example.test/1.jpg" }], /previousSrc requires image: "decoded"/],
    [[{ action: "wait", selector: "#img", image: "decoded", previousSrc: "" }], /previousSrc must be a non-empty string/],
    [[{ action: "wait", selector: "#img", image: "decoded", timeoutMs: 0 }], /requires timeoutMs > 0/],
    [[{ action: "wait", timeoutMs: 0, anyOf: [{ name: "err", selector: ".err" }, { name: "ok", selector: "#img", image: "decoded" }] }], /requires timeoutMs > 0/],
    [[{ action: "fill", selector: "#q", value: "a" }, { action: "wait", scope: "#viewer", changed: true, selector: "#img", image: "decoded" }], /changed cannot be used with image waits/],
    [[{ action: "fill", selector: "#q", value: "a" }, { action: "wait", scope: "#viewer", changed: true, anyOf: [{ name: "err", selector: ".err" }, { name: "ok", selector: "#img", image: "decoded" }] }], /changed cannot be used with image waits/],
  ]) assert.throws(() => validateOptions("act", { steps }), expected);

  assert.throws(() => checkWaitSupport({ waitAnyOf: true }, [click, decoded]), /Update.*decoded images/);
  assert.throws(() => checkWaitSupport({ waitAnyOf: true }, [click, {
    action: "wait", anyOf: [{ name: "err", selector: ".err" }, { name: "ready", selector: "#img", image: "decoded" }],
  }]), /Update.*decoded images/);
  assert.doesNotThrow(() => checkWaitSupport({ waitAnyOf: true, imageWait: true }, [click, decoded]));
});

test("blur and save-image validate arguments and add-on capabilities before RPC", () => {
  assert.equal(checkActSupport, checkWaitSupport);
  validateOptions("act", { steps: [{ action: "fill", selector: "#zoom", value: "70" }, { action: "blur", selector: "#zoom" }] });
  assert.throws(() => validateOptions("act", { steps: [{ action: "blur", selector: "#zoom", value: "x" }] }), /unknown field "value"/);
  assert.throws(() => validateOptions("act", { steps: [{ action: "blur" }] }), /blur needs ref or selector/);
  assert.throws(() => checkActSupport({}, [{ action: "blur", selector: "#zoom" }]), /Update.*blur/);
  assert.doesNotThrow(() => checkActSupport({ blur: true }, [{ action: "blur", selector: "#zoom" }]));

  validateOptions("save-image", { selector: "#imgPage" });
  validateOptions("save-image", { selector: "#imgPage", frameSelector: "#viewer", timeoutMs: 15_000 });
  validateOptions("save-image", { ref: 3, timeoutMs: 1000 });
  for (const [opts, expected] of [
    [{}, /provide either ref or selector/],
    [{ ref: 1, selector: "#img" }, /provide either ref or selector/],
    [{ ref: 1, frameSelector: "#f" }, /frameSelector with selector, not ref/],
    [{ ref: 0 }, /invalid ref/],
    [{ selector: "  " }, /invalid selector/],
    [{ selector: "#img", timeoutMs: 500 }, /between 1000 and 300000/],
    [{ selector: "#img", url: "https://example.test/a.jpg" }, /unknown field "url"/],
  ]) assert.throws(() => validateOptions("save-image", opts), expected);

  assert.throws(() => checkSaveImageSupport({}), /Update.*save-image/);
  assert.doesNotThrow(() => checkSaveImageSupport({ saveImage: true }));
});

test("a request for a specific table cannot silently return the first table on an old add-on", () => {
  const request = { kind: "table", selector: "table", tableIndex: 1 };
  assert.throws(() => checkTableResult(request, { rows: [] }), /Update the Firefox add-on/);
  assert.throws(() => checkTableResult(request, { tableIndex: 0, rows: [] }), /could not be verified/);
});

test("action text filters and act.diff selectors validate arguments and capabilities cleanly", () => {
  validateOptions("act", {
    steps: [
      { action: "click", selector: ".autocomplete-item", text: "Ферганская" },
      { action: "dblclick", selector: ".row", exactText: "Иван Иванов" },
      { action: "fill", selector: "label", text: "Город", value: "Учкуприк" },
      { action: "upload", selector: "label", exactText: "Загрузить", files: ["/tmp/a.jpg"] },
    ],
    diff: { selector: ".tree-popup" },
  });
  validateOptions("act", { steps: [{ action: "click", selector: "button" }], diff: {} });
  validateOptions("act", { steps: [{ action: "click", selector: "button" }], diff: true });
  // wait.exactText: "" remains valid while non-wait empty filters are rejected.
  validateOptions("act", { steps: [{ action: "wait", selector: "#status", exactText: "" }] });

  for (const [steps, expected] of [
    [[{ action: "click", selector: ".item", text: "" }], /text must be a non-empty string/],
    [[{ action: "click", selector: ".item", text: "   " }], /text must be a non-empty string/],
    [[{ action: "click", selector: ".item", exactText: "" }], /exactText must be a non-empty string/],
    [[{ action: "click", selector: ".item", text: "a", exactText: "a" }], /use either text or exactText/],
    [[{ action: "click", ref: 3, text: "a" }], /text and exactText require selector/],
    [[{ action: "click", ref: 3, selector: ".item", text: "a" }], /use either ref or selector/],
    [[{ action: "press", value: "Enter", text: "OK" }], /text and exactText require selector/],
    [[{ action: "scroll", value: "down", exactText: "List" }], /text and exactText require selector/],
  ]) assert.throws(() => validateOptions("act", { steps }), expected);

  // Standalone operations must reject action text filters.
  for (const command of ["download", "save-image", "screenshot"]) {
    assert.throws(() => validateOptions(command, { selector: "#x", text: "foo" }), /unknown field "text"/);
    assert.throws(() => validateOptions(command, { selector: "#x", exactText: "foo" }), /unknown field "exactText"/);
  }

  // act.diff rejects empty or non-string selector/frameSelector.
  for (const [diff, expected] of [
    [{ selector: "" }, /act\.diff: invalid selector/],
    [{ selector: "   " }, /act\.diff: invalid selector/],
    [{ selector: false }, /act\.diff: invalid selector/],
    [{ frameSelector: "" }, /act\.diff: invalid frameSelector/],
    [{ frameSelector: 123 }, /act\.diff: invalid frameSelector/],
  ]) assert.throws(() => validateOptions("act", { steps: [{ action: "click", selector: "button" }], diff }), expected);

  // Capability checks: actionText is required for non-wait text/exactText, and exactWait must NOT trigger on click.exactText.
  assert.throws(() => checkActSupport({}, [{ action: "click", selector: ".item", text: "Ферганская" }]), /Update.*target actions by text/);
  assert.throws(() => checkActSupport({ exactWait: true }, [{ action: "click", selector: ".item", exactText: "Ферганская" }]), /Update.*target actions by text/);
  assert.doesNotThrow(() => checkActSupport({ actionText: true }, [{ action: "click", selector: ".item", exactText: "Ферганская" }]));
  assert.throws(() => checkActSupport({ actionText: true }, [{ action: "wait", selector: "#status", exactText: "OK" }]), /Update.*exact waits/);
});

test("snapshot includePopovers validates boolean type and add-on capability", () => {
  validateOptions("snapshot", { selector: "#hpv2-main", includePopovers: true });
  validateOptions("snapshot", { selector: "#hpv2-main", includePopovers: false });
  validateOptions("act", { steps: [{ action: "click", ref: 1 }], diff: { selector: "#hpv2-main", includePopovers: true } });

  assert.throws(() => validateOptions("snapshot", { includePopovers: "yes" }), /snapshot: includePopovers must be boolean/);
  assert.throws(
    () => validateOptions("act", { steps: [{ action: "click", ref: 1 }], diff: { includePopovers: 1 } }),
    /act\.diff: includePopovers must be boolean/,
  );

  assert.throws(() => checkSnapshotSupport({}, { includePopovers: true }), /Update.*includePopovers/);
  assert.doesNotThrow(() => checkSnapshotSupport({}, { includePopovers: false }));
  assert.doesNotThrow(() => checkSnapshotSupport({ snapshotPopovers: true }, { includePopovers: true }));
});
