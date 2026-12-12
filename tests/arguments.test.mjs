import test from "node:test";
import assert from "node:assert/strict";
import { checkTableResult, validateOptions } from "../omp/arguments.mjs";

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
  ]) assert.throws(() => validateOptions(command, options), expected);
});

test("a request for a specific table cannot silently return the first table on an old add-on", () => {
  const request = { kind: "table", selector: "table", tableIndex: 1 };
  assert.throws(() => checkTableResult(request, { rows: [] }), /Update the Firefox add-on/);
  assert.throws(() => checkTableResult(request, { tableIndex: 0, rows: [] }), /could not be verified/);
});
