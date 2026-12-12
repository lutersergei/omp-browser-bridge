import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";

const content = readFileSync(new URL("../firefox/content.js", import.meta.url), "utf8");
const extractor = readFileSync(new URL("../firefox/extract.js", import.meta.url), "utf8");

function page(document) {
  const window = {};
  let onMessage;
  const browser = { runtime: { id: "bridge", onMessage: { addListener: (listener) => { onMessage = listener; } } } };
  const context = { window, document, browser, crypto: webcrypto, location: { href: "https://example.test/" } };
  runInNewContext(content, context);
  return {
    load: () => runInNewContext(extractor, context),
    snapshot: options => window.__omp.snapshot(options),
    async extract(args) {
      return JSON.parse(JSON.stringify(await onMessage({ op: "extract", args }, { id: "bridge" })));
    },
  };
}

function cell(text, { header = false, rowSpan = 1, colSpan = 1, ...attributes } = {}) {
  return { localName: header ? "th" : "td", innerText: text, rowSpan, colSpan, getAttribute: name => attributes[name] ?? null };
}

function row(section, sectionRowIndex, ...cells) {
  return { parentElement: { localName: section }, sectionRowIndex, cells };
}

test("table extraction preserves native spans, header associations, row groups and intentional empty cells across pages", async () => {
  const table = { localName: "table", rows: [
    row("thead", 0, cell("  Region\n sales ", { header: true, colSpan: 2, id: "region", scope: "colgroup" })),
    row("tbody", 0, cell("North", { header: true, rowSpan: 0, scope: "rowgroup" }), cell("", { headers: "region" })),
    row("tbody", 1, cell("8")),
  ] };
  const doc = { querySelectorAll: name => name === "#sales" ? [table] : [] };
  const p = page({ querySelector: name => name === "#inner" ? { contentDocument: doc } : { contentDocument: null } });
  const request = { kind: "table", selector: "#sales", frameSelector: "#inner", limit: 1 };
  assert.deepEqual(await p.extract(request), { ok: true, v: null });
  p.load();
  const first = await p.extract(request);
  assert.equal(first.v.total, 3);
  assert.equal(first.v.nextOffset, 1);
  assert.deepEqual(first.v.rows[0], {
    index: 0, section: "thead", sectionRow: 0, cellCount: 1, truncated: false,
    cells: [{ text: "Region sales", header: true, rowSpan: 1, colSpan: 2, id: "region", scope: "colgroup" }],
  });
  const second = await p.extract({ ...request, offset: first.v.nextOffset, limit: 2 });
  assert.equal(second.v.nextOffset, null);
  assert.deepEqual(second.v.rows.map(({ section, sectionRow, cells }) => [section, sectionRow, cells]), [
    ["tbody", 0, [
      { text: "North", header: true, rowSpan: 0, colSpan: 1, scope: "rowgroup" },
      { text: "", header: false, rowSpan: 1, colSpan: 1, headers: "region" },
    ]],
    ["tbody", 1, [{ text: "8", header: false, rowSpan: 1, colSpan: 1 }]],
  ]);
  assert.match((await p.extract({ ...request, frameSelector: "#foreign" })).e, /Cannot access frame/);
});

test("tableIndex selects a matching table independently of row pagination", async () => {
  const tables = ["Commands", "Tools", "Permissions"].map(title => ({
    localName: "table", rows: [row("thead", 0, cell(title, { header: true })), row("tbody", 0, cell(`${title} detail`))],
  }));
  const p = page({ querySelectorAll: selector => selector === "article table" ? tables : [] });
  p.load();
  const request = { kind: "table", selector: "article table", limit: 1 };
  const first = (await p.extract(request)).v;
  assert.equal(first.matchedTables, 3);
  assert.equal(first.tableIndex, 0);
  assert.equal(first.rows[0].cells[0].text, "Commands");
  const second = (await p.extract({ ...request, tableIndex: 1, offset: first.nextOffset })).v;
  assert.equal(second.tableIndex, 1);
  assert.equal(second.total, 2);
  assert.equal(second.rows[0].cells[0].text, "Tools detail");
  assert.equal(second.nextOffset, null);
  assert.match((await p.extract({ ...request, tableIndex: 3 })).e, /out of range.*3 matching tables/);
  assert.match((await p.extract({ ...request, tableIndex: -1 })).e, /tableIndex must be an integer/);
  assert.match((await p.extract({ ...request, kind: "items", tableIndex: 0 })).e, /only supported for kind table/);
});

test("item fields are queried within each item; missing differs from empty", async () => {
  const item = (values) => ({ querySelector: name => Object.hasOwn(values, name) ? { innerText: values[name] } : null });
  const doc = {
    querySelectorAll: name => name === ".card" ? [item({ ".title": " A ", ".price": "" }), item({ ".title": "B" })] : [],
    querySelector: () => ({ innerText: "outside the card" }),
    createElement: () => ({ querySelector: () => null }),
  };
  const p = page(doc);
  p.load();
  const result = await p.extract({ kind: "items", selector: ".card", fields: { title: ".title", price: ".price" } });
  assert.deepEqual(result.v.items.map(item => item.fields), [{ title: "A", price: "" }, { title: "B", price: null }]);
});

test("mixed fields read raw item and child attributes without clipping URLs or losing empty values", async () => {
  const url = `../track?id=${"a".repeat(300)}`;
  const link = { innerText: "  Play  ", getAttribute: name => name === "href" ? url : null };
  const image = { getAttribute: name => name === "src" ? "/cover.png" : null };
  const item = {
    querySelector: css => ({ a: link, img: image })[css] ?? null,
    getAttribute: name => ({ "data-id": "  012  ", "data-цвет": "красный", "data-état": "actif", title: "" })[name] ?? null,
  };
  const p = page({ querySelectorAll: () => [item], createElement: () => element("div") });
  p.load();
  const request = { kind: "items", selector: ".card", maxTextChars: 4, fields: {
    title: "a", link: { selector: "a", attr: "href" }, photo: { selector: "img", attr: "src" },
    id: { attr: "data-id" }, empty: { selector: ":scope", attr: "title" },
    colour: { attr: "data-цвет" }, state: { attr: "data-état" },
    absentAttribute: { selector: "img", attr: "alt" }, absentNode: { selector: "time", attr: "datetime" },
  } };
  const result = await p.extract(request);
  assert.deepEqual(result.v.items[0].fields, {
    title: "Play", link: url, photo: "/cover.png", id: "  012  ", empty: "", absentAttribute: null, absentNode: null,
    colour: "красный", state: "actif",
  });
  assert.equal(result.v.items[0].truncated, false);
  for (const attr of ["", "data id", "data=id", "data/id", "data\tid", 'name"', "<x>"]) {
    assert.match((await p.extract({ ...request, fields: { key: { attr } } })).e, /attribute name/);
  }
  item.type = "password";
  assert.match((await p.extract({ ...request, fields: { key: { attr: "VALUE" } } })).e, /password/);
});

test("attribute size limits page at complete records or reject a single oversized item", async () => {
  const items = [16000, 16000, 31000].map(len => ({ getAttribute: () => "a".repeat(len) }));
  const p = page({ querySelectorAll: () => items, createElement: () => element("div") });
  p.load();
  const request = { kind: "items", selector: "a", fields: { link: { attr: "href" } } };
  const first = (await p.extract(request)).v;
  assert.equal(first.nextOffset, 1);
  assert.equal(first.items[0].fields.link.length, 16000);
  const second = (await p.extract({ ...request, offset: first.nextOffset })).v;
  assert.equal(second.nextOffset, 2);
  assert.match((await p.extract({ ...request, offset: second.nextOffset })).e, /Record 2 exceeds/);
});

function element(localName, ...children) {
  return {
    nodeType: 1, localName, isConnected: true, offsetWidth: 100,
    childNodes: children.map(child => typeof child === "string" ? { nodeType: 3, data: child } : child),
    getAttribute: () => null, hasAttribute: () => false, querySelector: () => null,
  };
}

test("a focusable menu exposes its own ref and each visible item in both snapshot modes", () => {
  function entry(name, role = "menuitem") {
    const node = element("li", name);
    node.innerText = name;
    node.getAttribute = key => key === "role" ? role : null;
    return node;
  }
  const hidden = entry("Hidden");
  hidden.inert = true;
  const menu = element("ul", entry("Плейлист"), element("li", entry("Синтез"), entry("Папка")), hidden);
  menu.getAttribute = key => ({ role: "menu", tabindex: "0", "aria-label": "Создать" })[key] ?? null;
  const p = page({ body: element("body", menu), documentElement: {} });
  for (const mode of ["page", "interactive"]) {
    const { text, refs } = p.snapshot({ mode });
    assert.equal(refs, 4);
    assert.deepEqual(text.match(/\[\d+\] \w+ "[^"]+"/g), [
      '[1] menu "Создать"', '[2] menuitem "Плейлист"', '[3] menuitem "Синтез"', '[4] menuitem "Папка"',
    ]);
    assert.doesNotMatch(text, /Hidden/);
  }
});

test("scoped snapshots expand editor blocks once, page through them and retain the compact preview elsewhere", () => {
  const long = "abc".repeat(100);
  const editor = element("div", element("h2", "Results"), element("p", long),
    element("table", element("tr", element("td", "Last [42]"), element("td", "7"))));
  editor.getAttribute = name => name === "role" ? "textbox" : null;
  editor.isContentEditable = true;
  editor.innerText = `Results ${long} Last [42] 7`;
  const region = element("section", editor);
  const body = element("body", region);
  body.querySelector = s => s === "#editor" ? editor : region;
  const p = page({ body, documentElement: {} });
  const first = p.snapshot({ selector: "#editor", maxChars: 200 });
  const next = p.snapshot({ selector: "#editor", offset: first.nextOffset });
  assert.equal(first.nextOffset, 200);
  assert.equal(next.nextOffset, null);
  const full = `[1] textbox\n## Results\n${long}\n| Last \\[42] | 7`;
  assert.equal(first.text + next.text, full);
  assert.equal(p.snapshot({ selector: "section" }).text, full);
  assert.doesNotMatch(p.snapshot({}).text, /Last/);
  assert.doesNotMatch(p.snapshot({ selector: "#editor", mode: "interactive" }).text, /Last/);
});

test("snapshot and item extraction exclude the cursor even for broad selectors and keep item offsets intact", async () => {
  const overlay = element("div", "cursor");
  overlay.hasAttribute = name => name === "data-omp-agent-overlay";
  overlay.innerText = "cursor";
  const item = element("div", "Article");
  item.innerText = " Article ";
  item.querySelector = name => name === ".marker" ? overlay : null;
  const body = element("body", overlay, item);
  const p = page({ body, documentElement: {}, createElement: () => element("div"), querySelectorAll: () => [overlay, item] });
  p.load();
  assert.equal(p.snapshot({}).text, "Article");
  const result = await p.extract({ kind: "items", selector: "div", fields: { block: ":scope", text: "", marker: ".marker" }, limit: 1 });
  assert.equal(result.v.total, 1);
  assert.equal(result.v.nextOffset, null);
  assert.deepEqual(result.v.items, [{ index: 0, fields: { block: "Article", text: "Article", marker: null }, truncated: false }]);
});

test("wide rows and text are bounded without losing the next page", async () => {
  const cells = Array.from({ length: 1_000 }, () => cell("x".repeat(500)));
  const table = { localName: "table", rows: [row("tbody", 0, ...cells), row("tbody", 1, ...cells), row("tbody", 2, cell("ok"))] };
  const p = page({ querySelectorAll: () => [table] });
  p.load();
  const request = { kind: "table", selector: "table", limit: 100, maxTextChars: 20 };
  const result = await p.extract(request);
  assert.equal(result.v.rows[0].cellCount, 1000);
  assert.equal(result.v.rows[0].cells[0].text, `${"x".repeat(19)}…`);
  assert.equal(result.v.rows[0].truncated, true);
  assert.ok(result.v.rows[0].cells.length < 1_000);
  assert.ok(JSON.stringify(result.v).length < 31_000);
  assert.equal(result.v.nextOffset, 1);
  const next = await p.extract({ ...request, offset: result.v.nextOffset });
  assert.equal(next.v.rows[1].cells[0].text, "ok");
  assert.equal(next.v.nextOffset, null);
  assert.match((await p.extract({ ...request, limit: 101 })).e, /limit must be an integer/);
});
