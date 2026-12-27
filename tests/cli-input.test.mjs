import test from "node:test";
import assert from "node:assert/strict";
import { validateOptions } from "../omp/arguments.mjs";
import {
  buildFilteredSnapshotResponse,
  filterSnapshotText,
  formatActFailure,
  hintForUnknownCommand,
  parseCliArgs,
  parseCommandPayload,
  prepareSnapshotParams,
} from "../omp/cli-input.mjs";

test("cli-input: extract shorthands normalize cleanly and pass strict validation", () => {
  const cases = [
    [
      '{"selector":"select option","attr":"value"}',
      { kind: "items", selector: "select option", fields: { text: ":scope", value: { attr: "value" } } },
    ],
    [
      '{"selector":"a","attr":"href","limit":50}',
      { kind: "items", selector: "a", limit: 50, fields: { text: ":scope", href: { attr: "href" } } },
    ],
    [
      '{"kind":"items","selector":"select option"}',
      { kind: "items", selector: "select option", fields: { text: ":scope" } },
    ],
    [
      '{"selector":"select option","fields":[{"name":"text","selector":":scope"},{"name":"val","attr":"value"}]}',
      { kind: "items", selector: "select option", fields: { text: ":scope", val: { attr: "value" } } },
    ],
    [
      '{"kind":"items","selector":"select option","fields":{"text":{"selector":"."},"raw":{"prop":"textContent"}}}',
      { kind: "items", selector: "select option", fields: { text: ":scope", raw: ":scope" } },
    ],
    [
      '{"selector":"article table","tableIndex":1}',
      { kind: "table", selector: "article table", tableIndex: 1 },
    ],
  ];
  for (const [raw, expected] of cases) {
    const parsed = parseCommandPayload("extract", raw);
    assert.deepEqual(parsed, expected);
    assert.doesNotThrow(() => validateOptions("extract", parsed));
  }

  // Genuine typos still fail strict validation.
  const bad = parseCommandPayload("extract", '{"kind":"items","selector":"a","fields":{"url":{"attribute":"href"}}}');
  assert.throws(() => validateOptions("extract", bad), /unknown field "attribute"/);
});

test("cli-input: act accepts bare arrays, single action objects, and press.key / select.label aliases", () => {
  const arr = parseCommandPayload("act", '[{"action":"click","ref":3},{"action":"press","key":"Enter"}]');
  assert.deepEqual(arr, { steps: [{ action: "click", ref: 3 }, { action: "press", value: "Enter" }] });
  assert.doesNotThrow(() => validateOptions("act", arr));

  const single = parseCommandPayload("act", '{"action":"select","ref":7,"label":"Дубликат","diff":{"selector":"main"}}');
  assert.deepEqual(single, { steps: [{ action: "select", ref: 7, value: "Дубликат" }], diff: { selector: "main" } });
  assert.doesNotThrow(() => validateOptions("act", single));
});

test("cli-input: navigate accepts bare URLs, nav actions, and --snapshot flags", () => {
  assert.deepEqual(parseCommandPayload("navigate", "https://github.com/vitejs/vite"), { url: "https://github.com/vitejs/vite" });
  assert.deepEqual(parseCommandPayload("navigate", "back"), { action: "back" });
  assert.deepEqual(parseCommandPayload("navigate", "reload"), { action: "reload" });

  assert.deepEqual(parseCliArgs(["navigate", "sess:1", "https://example.test", "--snapshot"]), {
    cmd: "navigate", arg: "sess:1", raw: "https://example.test", snapshotFlag: true,
  });
  assert.deepEqual(parseCliArgs(["navigate", "sess:1", "https://example.test", "--snapshot", '{"selector":"main"}']), {
    cmd: "navigate", arg: "sess:1", raw: "https://example.test", snapshotFlag: '{"selector":"main"}',
  });
  assert.deepEqual(parseCliArgs(["open", "https://example.test", "--snapshot", '{"selector":"main"}']), {
    cmd: "open", arg: "https://example.test", raw: undefined, snapshotFlag: '{"selector":"main"}',
  });
  assert.throws(() => parseCliArgs(["snapshot", "sess:1", "{}", "extra"]), /Unexpected argument/);
});

test("cli-input: snapshot normalizes selector:'body' and validates/applies match filter", () => {
  const body = prepareSnapshotParams({ selector: "body", maxChars: 5000 });
  assert.deepEqual(body.params, { maxChars: 5000 });
  assert.equal(body.filter, null);

  const withMatch = prepareSnapshotParams({ selector: "main", match: "21800|dbe41bd", contextLines: 1 });
  assert.deepEqual(withMatch.params, { selector: "main" });
  assert.equal(withMatch.filter.pattern, "21800|dbe41bd");
  assert.equal(withMatch.filter.contextLines, 1);

  const sample = [
    "Header nav",
    "Line before hit",
    "fix: precise regex #21800",
    "Line after hit",
    "Unrelated 1",
    "Unrelated 2",
    "Unrelated 3",
    "Commit dbe41bddb9 merged",
    "Footer",
  ].join("\n");
  const filtered = filterSnapshotText(sample, withMatch.filter, 5000);
  assert.equal(filtered.matchedLines, 2);
  assert.equal(filtered.totalLines, 9);
  assert.equal(filtered.truncated, false);
  assert.match(filtered.text, /Line before hit\nfix: precise regex #21800\nLine after hit\n\.\.\.\nUnrelated 3\nCommit dbe41bddb9 merged\nFooter/);

  const miss = filterSnapshotText(sample, prepareSnapshotParams({ match: "nonexistent" }).filter, 5000);
  assert.equal(miss.matchedLines, 0);
  assert.equal(miss.text, "");

  assert.throws(() => prepareSnapshotParams({ match: "[" }), /invalid match regex/);
  assert.throws(() => prepareSnapshotParams({ contextLines: 2 }), /contextLines requires match/);
  assert.throws(() => prepareSnapshotParams({ match: "x", contextLines: 11 }), /0 to 10/);

  const pageMeta = { title: "PR", url: "https://example.test", documentId: "abc", offset: 0, total: 240_000, refs: 12 };
  const complete = buildFilteredSnapshotResponse(pageMeta, miss, 240_000, null, undefined);
  assert.equal("scanTruncated" in complete, false);
  const partial = buildFilteredSnapshotResponse(pageMeta, miss, 180_000, 180_000, undefined);
  assert.equal(partial.scanTruncated, true);
  assert.equal(partial.nextOffset, 180_000);
});

test("cli-input: formatActFailure puts error and failedStep first and trims verbose select options", () => {
  const raw = {
    steps: [
      'select [6] combobox "Решение" = "-- Выбрать --" options: -- Выбрать -- | Одобрить | Отклонить',
      'select [7] combobox "Основание" = "-- Основание --" options: A | B | C | D | E | …(6 total)',
    ],
    failedStep: 3,
    error: 'step 3 (select) failed: No option matches "Поставщик не допущен"',
    tab: { id: 894, title: "Test" },
  };
  const formatted = formatActFailure(raw);
  assert.deepEqual(Object.keys(formatted).slice(0, 4), ["error", "failedStep", "completedCount", "steps"]);
  assert.equal(formatted.completedCount, 2);
  assert.deepEqual(formatted.steps, [
    'select [6] combobox "Решение" = "-- Выбрать --"',
    'select [7] combobox "Основание" = "-- Основание --"',
  ]);
  const serialized = JSON.stringify(formatted);
  assert.ok(serialized.startsWith('{"error":"step 3 (select) failed:'));
});

test("cli-input: hints for hallucinated subcommands and bare-string eval", () => {
  assert.match(hintForUnknownCommand("click"), /zen-bridge act HANDLE/);
  assert.match(hintForUnknownCommand("fill"), /zen-bridge act HANDLE/);
  assert.match(hintForUnknownCommand("text"), /zen-bridge snapshot HANDLE/);
  assert.equal(hintForUnknownCommand("snapshot"), null);

  assert.throws(() => parseCommandPayload("eval", "document.title"), /eval expects a JSON object/);
  assert.deepEqual(parseCommandPayload("eval", '{"code":"return document.title"}'), { code: "return document.title" });
});
