import test from "node:test";
import assert from "node:assert/strict";
import { checkAttributeSupport, checkTableResult, checkWaitSupport, validateOptions } from "../omp/arguments.mjs";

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
    ["extract", { kind: "items", fields: { url: { attribute: "href" } } }, /extract.fields.url: unknown field "attribute", expected: selector, attr/],
    ["extract", { kind: "items", fields: { url: { selector: "a" } } }, /attr is required/],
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
  assert.throws(() => checkAttributeSupport({}, { url: { attr: "href" } }), /Update.*attributes/);
});

test("a request for a specific table cannot silently return the first table on an old add-on", () => {
  const request = { kind: "table", selector: "table", tableIndex: 1 };
  assert.throws(() => checkTableResult(request, { rows: [] }), /Update the Firefox add-on/);
  assert.throws(() => checkTableResult(request, { tableIndex: 0, rows: [] }), /could not be verified/);
});
