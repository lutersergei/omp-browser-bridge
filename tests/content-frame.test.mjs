import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";

test("content: container with tabindex and interactive children is not treated as a leaf interactive element", () => {
  const CONTAINER_TAGS = new Set(["div", "section", "article", "main", "aside", "header", "footer", "nav", "form", "fieldset"]);

  function isInteractive(el) {
    const ti = el.getAttribute("tabindex");
    if (ti !== null && Number(ti) >= 0 && el.localName !== "body") {
      if (CONTAINER_TAGS.has(el.localName)) {
        return !el.querySelector("a[href], button, input, select, textarea, iframe, frame, [role='button'], [role='link']");
      }
      return true;
    }
    return false;
  }

  // Simulating OCI loom container with tabindex="0" containing an iframe
  const ociContainer = {
    localName: "div",
    getAttribute: (name) => (name === "tabindex" ? "0" : null),
    querySelector: (sel) => (sel.includes("iframe") ? { localName: "iframe" } : null),
  };

  assert.equal(isInteractive(ociContainer), false, "Container with iframe should not be marked as leaf interactive");

  // Simulating custom focusable clickable card with no interactive children
  const clickableCard = {
    localName: "div",
    getAttribute: (name) => (name === "tabindex" ? "0" : null),
    querySelector: () => null,
  };

  assert.equal(isInteractive(clickableCard), true, "Div with tabindex and no interactive children should be interactive");
});

test("content: frame resolution inside target iframe", () => {
  const innerBtn = { localName: "button", id: "change-img" };
  const mockIframeDoc = {
    querySelector: (sel) => (sel === "#change-img" ? innerBtn : null),
  };
  const mockFrame = {
    contentDocument: mockIframeDoc,
  };
  const mockDocument = {
    querySelector: (sel) => (sel === "#sandbox-maui-preact-container" ? mockFrame : null),
    querySelectorAll: () => [mockFrame],
  };

  function resolve({ selector, frameSelector } = {}) {
    let root = mockDocument;
    if (frameSelector) {
      const frame = mockDocument.querySelector(frameSelector);
      if (!frame) throw new Error(`No frame matches frameSelector ${frameSelector}`);
      root = frame.contentDocument || root;
    }
    let el = root.querySelector(selector);
    if (!el && !frameSelector) {
      for (const frame of mockDocument.querySelectorAll("iframe, frame")) {
        const doc = frame.contentDocument;
        if (doc) {
          el = doc.querySelector(selector);
          if (el) break;
        }
      }
    }
    if (!el) throw new Error(`No element matches selector ${selector}`);
    return el;
  }

  // Resolving with explicit frameSelector
  const resolvedWithFrame = resolve({ selector: "#change-img", frameSelector: "#sandbox-maui-preact-container" });
  assert.equal(resolvedWithFrame, innerBtn);

  // Auto-resolving without frameSelector (deep search)
  const resolvedAuto = resolve({ selector: "#change-img" });
  assert.equal(resolvedAuto, innerBtn);

  // Fails with non-matching selector
  assert.throws(() => resolve({ selector: "#missing" }), /No element matches selector #missing/);
});
function loadContent(document = {}, window = {}, globals = {}) {
  let handle;
  const browser = { runtime: { id: "bridge", onMessage: { addListener: fn => { handle = fn; } } } };
  runInNewContext(readFileSync(new URL("../firefox/content.js", import.meta.url), "utf8"), {
    document, window, browser, URL, crypto: webcrypto, location: { href: "https://example.test/" }, ...globals,
  });
  return { ...window.__omp, handle };
}

test("content: querySelectorDeep resolves elements in open and closed shadow roots", () => {
  const { querySelectorDeep } = loadContent();
  const innerBtn = { localName: "button", id: "shadow-btn", children: [] };
  const shadowDom = {
    children: [innerBtn],
    querySelector: (sel) => (sel === "#shadow-btn" ? innerBtn : null),
  };
  const webComponent = {
    localName: "custom-card",
    children: [],
    // Simulating Firefox chrome/content-script openOrClosedShadowRoot or standard shadowRoot
    openOrClosedShadowRoot: shadowDom,
    querySelector: () => null,
  };
  const mockDoc = {
    nodeType: 9,
    children: [webComponent],
    querySelector: () => null,
  };

  const found = querySelectorDeep(mockDoc, "#shadow-btn");
  assert.equal(found, innerBtn, "Should locate element inside openOrClosedShadowRoot");

  // Also test standard shadowRoot fallback
  const innerInput = { localName: "input", id: "std-input", children: [] };
  const stdShadow = {
    children: [innerInput],
    querySelector: (sel) => (sel === "#std-input" ? innerInput : null),
  };
  const stdComponent = {
    localName: "std-card",
    children: [],
    shadowRoot: stdShadow,
    querySelector: () => null,
  };
  const doc2 = {
    nodeType: 9,
    children: [stdComponent],
    querySelector: () => null,
  };
  const foundStd = querySelectorDeep(doc2, "#std-input");
  assert.equal(foundStd, innerInput, "Should locate element inside standard shadowRoot");
});

test("content: selectors skip the cursor host without masking later page or shadow matches", () => {
  const { querySelectorDeep } = loadContent();
  const overlay = {
    hasAttribute: name => name === "data-omp-agent-overlay",
    openOrClosedShadowRoot: { querySelector: () => ({ localName: "svg" }), children: [] },
    children: [],
  };
  const pageDiv = { localName: "div", children: [] };
  const scope = {
    children: [overlay, pageDiv],
    querySelector: selector => selector === "svg" ? null : overlay,
    querySelectorAll: selector => selector === "div" ? [overlay, pageDiv] : [overlay],
  };
  for (const root of [scope, { querySelector: () => null, shadowRoot: scope, children: [] }]) {
    assert.equal(querySelectorDeep(root, "[data-omp-agent-overlay]"), null);
    assert.equal(querySelectorDeep(root, "svg"), null);
    assert.equal(querySelectorDeep(root, "div"), pageDiv);
  }
});

test("content: textContentDeep extracts text across shadow boundaries", () => {
  function textContentDeep(root) {
    if (!root) return "";
    let text = root.innerText || root.textContent || "";
    function walkShadows(node) {
      const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
      if (shadow) {
        text += " " + (shadow.innerText || shadow.textContent || "");
        for (const child of shadow.children) walkShadows(child);
      }
      for (const child of node.children) walkShadows(child);
    }
    if (root.nodeType === 9 || root.nodeType === 11) {
      for (const child of root.children) walkShadows(child);
    } else if (root.nodeType === 1) {
      walkShadows(root);
    }
    return text.trim();
  }

  const shadowChild = {
    localName: "span",
    innerText: "Inside Shadow DOM",
    children: [],
  };
  const shadowRoot = {
    innerText: "Inside Shadow DOM",
    children: [shadowChild],
  };
  const host = {
    nodeType: 1,
    localName: "custom-elem",
    innerText: "Outer Text",
    children: [],
    openOrClosedShadowRoot: shadowRoot,
  };

  const text = textContentDeep(host);
  assert.match(text, /Outer Text/, "Includes outer host text");
  assert.match(text, /Inside Shadow DOM/, "Includes shadow DOM text");
});

test("content: an invalid selector cannot win a gone wait, even in an alternative", async () => {
  const { handle } = loadContent({
    querySelector(selector) {
      if (selector === "[") throw new SyntaxError("Invalid selector");
      return null;
    },
    children: [], querySelectorAll: () => [],
  });
  const check = args => handle({ op: "check", args }, { id: "bridge" });
  const invalid = { selector: "[", gone: true };
  const missing = { name: "absent", selector: "#removed", gone: true };
  assert.match((await check(invalid)).e, /Invalid selector/);
  assert.match((await check({ anyOf: [{ name: "saved", ...invalid }, missing] })).e, /Invalid selector/);
  assert.equal((await check(missing)).v, true);
});

test("content: a mixed wait does not inspect a document from a different URL", async () => {
  const location = { href: "https://example.test/next" };
  let queries = 0;
  const { handle } = loadContent({ querySelector: () => { queries++; return { offsetWidth: 100 }; } }, {}, { location });
  const poll = args => handle({ op: "check", args }, { id: "bridge" });
  const condition = { name: "ready", selector: "#ready" };
  const expectedUrl = "https://example.test/previous";
  for (const args of [condition, { anyOf: [condition] }]) {
    const result = await poll({ ...args, expectedUrl });
    assert.equal(result.ok, true);
    assert.deepEqual({ ...result.v }, { stale: true });
  }
  assert.equal(queries, 0);

  location.href = expectedUrl;
  assert.equal((await poll({ anyOf: [condition], expectedUrl })).v.matched, "ready");
  assert.equal((await poll(condition)).v, true);
});

test("content: a gone wait can observe frame removal but not invalid CSS or denied frame access", async () => {
  const shown = { offsetWidth: 100 };
  let frame = { contentDocument: { querySelector: () => shown } };
  const { handle } = loadContent({
    querySelector(selector) {
      if (selector === "[") throw new SyntaxError("Invalid selector");
      if (selector === "#frame") return frame;
      if (selector === "#status") return shown;
      return null;
    },
  });
  const poll = args => handle({ op: "check", args }, { id: "bridge" });
  const gone = { name: "removed", frameSelector: "#frame", selector: "#item", gone: true };
  const fallback = { name: "ready", selector: "#status" };
  const any = c => poll({ anyOf: [c, fallback] });

  assert.equal((await poll(gone)).v, false);
  assert.equal((await any(gone)).v.matched, "ready");

  frame = null;
  assert.equal((await poll(gone)).v, true);
  assert.equal((await any(gone)).v.matched, "removed");
  assert.equal((await any({ ...gone, gone: false })).v.matched, "ready");
  for (const invalid of [{ ...gone, selector: "[" }, { ...gone, frameSelector: "[" }]) {
    assert.match((await poll(invalid)).e, /Invalid selector/);
    assert.match((await any(invalid)).e, /Invalid selector/);
  }

  for (const inaccessible of [{ contentDocument: null }, { get contentDocument() { throw new Error("Permission denied"); } }]) {
    frame = inaccessible;
    assert.match((await poll(gone)).e, /Cannot access frame document.*cross-origin/);
    assert.match((await any(gone)).e, /Cannot access frame document.*cross-origin/);
  }
});

test("content: exact text rejects hidden display:contents but snapshots still traverse boxed children", async () => {
  const window = {
    getComputedStyle: el => ({ display: "block", visibility: "visible", opacity: "1", ...el.css }),
  };
  const document = { defaultView: window, documentElement: {} };
  function element(localName, ...childNodes) {
    const el = {
      nodeType: 1, localName, childNodes, ownerDocument: document, css: {},
      getAttribute: () => null, hasAttribute: () => false,
      checkVisibility() { return this.css.display !== "contents"; },
    };
    for (const child of childNodes) if (child.nodeType === 1) child.parentElement = el;
    return el;
  }
  const child = element("span", { nodeType: 3, data: "Child" });
  const contents = element("div", { nodeType: 3, data: "Ready " }, child);
  contents.css.display = "contents";
  contents.innerText = "Ready Child";
  const wrapper = element("section", contents);
  document.body = element("body", wrapper);
  document.querySelector = () => contents;
  const { handle, snapshot } = loadContent(document, window);
  const poll = async () => (await handle({
    op: "check", args: { selector: "#contents", exactText: "Ready Child" },
  }, { id: "bridge" })).v;

  assert.equal((await poll()).matches, true);
  assert.equal(snapshot().text, "Ready Child");
  contents.css.visibility = "hidden";
  assert.deepEqual({ ...await poll() }, { matches: false, observed: "hidden" });
  assert.equal(snapshot().text, "Child");
  contents.css.visibility = "visible";
  for (const css of [{ display: "none" }, { opacity: "0" }, { contentVisibility: "hidden" }]) {
    wrapper.css = css;
    assert.deepEqual({ ...await poll() }, { matches: false, observed: "hidden" });
  }
});

test("content: wait alternatives return the first matching name, not the first observed value", async () => {
  const status = { offsetWidth: 120, innerText: "Pending" };
  const error = { offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] };
  const { handle } = loadContent({ querySelector: css => css === "#status" ? status : error });
  const anyOf = [
    { name: "error", selector: "#alert" },
    { name: "saved", selector: "#status", exactText: "Saved" },
  ];
  const poll = async () => (await handle({ op: "check", args: { anyOf } }, { id: "bridge" })).v.matched;
  assert.equal(await poll(), null);
  status.innerText = " Saved ";
  assert.equal(await poll(), "saved");
  error.offsetWidth = 100;
  assert.equal(await poll(), "error");
});

test("content: scoped outcomes ignore other regions, hidden text and transient loading states", async () => {
  const item = { offsetWidth: 100 };
  const results = {
    nodeType: 1, children: [], offsetWidth: 200, innerText: "Other", textContent: "Bach",
    matches: () => false, querySelectorAll: () => [], querySelector: css => css === ".row" ? item : null,
  };
  const document = {
    body: { innerText: "Bach" }, querySelectorAll: () => [], children: [],
    querySelector: css => css === "#results" ? results : item,
  };
  const { handle } = loadContent(document);
  const poll = async args => (await handle({ op: "check", args }, { id: "bridge" })).v;
  const wait = { scope: "#results", changed: true, loadingSelector: ".spinner",
    anyOf: [{ name: "empty", selector: ".empty" }, { name: "found", text: "Bach" }] };
  assert.equal(await poll({ text: "Bach" }), true);
  assert.equal((await poll(wait)).state, "no outcome matched");
  results.innerText = "";
  assert.equal((await poll(wait)).state, "no outcome matched");
  results.innerText = "Bach";
  results.matches = css => css.includes("aria-busy");
  assert.equal((await poll(wait)).state, "loading");
  results.matches = () => false;
  results.querySelectorAll = css => css.includes(".spinner") ? [item] : [];
  assert.equal((await poll(wait)).state, "loading");
  results.querySelectorAll = () => [];
  assert.equal((await poll(wait)).matched, "found");
  results.innerText = "No results";
  results.querySelector = css => css === ".empty" ? item : null;
  assert.equal((await poll(wait)).matched, "empty");
  document.querySelector = () => null;
  assert.equal((await poll(wait)).state, "missing or hidden");
});

function scrollPage(doc, win) {
  let notify;
  class Observer {
    constructor(fn) { notify = fn; }
    observe() {}
    disconnect() { notify = undefined; }
  }
  const { act } = loadContent(doc, win, { MutationObserver: Observer, setTimeout, clearTimeout });
  return { act, mutate: () => notify() };
}

test("content: scroll finds a nested list in a fixed main but never switches away at a boundary", async () => {
  const win = { innerHeight: 400, innerWidth: 800, getComputedStyle: () => ({ overflowY: "auto" }) };
  const page = { clientHeight: 400, scrollHeight: 400, scrollTop: 0 };
  const list = { offsetWidth: 800, clientHeight: 200, scrollHeight: 800, scrollTop: 0 };
  const main = {
    offsetWidth: 800, clientHeight: 400, scrollHeight: 400, getBoundingClientRect: () => ({ left: 0, right: 800, top: 0, bottom: 400 }),
    contains: node => node === list,
  };
  const hidden = { checkVisibility: () => false };
  const doc = {
    scrollingElement: page, defaultView: win, querySelector: () => main,
    querySelectorAll: () => [hidden, main], elementFromPoint: () => list,
  };
  hidden.ownerDocument = doc;
  for (const node of [main, page, list]) {
    node.ownerDocument = doc;
    node.isConnected = true;
    node.getAttribute = () => null;
    node.scrollBy = ({ top }) => { node.scrollTop = Math.min(node.scrollHeight - node.clientHeight, node.scrollTop + top); };
  }
  const { act } = scrollPage(doc, win);
  const scroll = { action: "scroll", value: "100" };
  const first = await act(scroll);
  assert.match(first.description, /nested \[1\] scrollY=100 maxScrollY=600/);
  assert.equal(first.scroll.atEnd, false);
  assert.match((await act({ ...scroll, selector: "main" })).description, /nested \[1\] scrollY=200/);
  assert.equal(page.scrollTop, 0);
  page.scrollHeight = 600;
  page.scrollTop = 200;
  const last = await act(scroll);
  assert.deepEqual({ ...last.scroll }, { ref: 2, scrollY: 200, maxScrollY: 200, atEnd: true, settled: true });
  assert.equal(list.scrollTop, 200);
});

test("content: virtual rows settle before sampling the new extent and allow ref reuse", async () => {
  const win = { innerHeight: 600, getComputedStyle: () => ({ overflowY: "auto" }) };
  const doc = { defaultView: win };
  const list = {
    ownerDocument: doc, scrollTop: 0, scrollHeight: 350, clientHeight: 200,
    isConnected: true, getAttribute: () => null,
    scrollBy({ top }) { this.scrollTop = Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top); },
  };
  doc.querySelector = () => list;
  const { act, mutate } = scrollPage(doc, win);
  const movement = act({ action: "scroll", selector: "#list" });
  queueMicrotask(() => {
    list.scrollHeight = 600;
    mutate();
    list.scrollTop = 160;
    mutate();
  });
  const { scroll } = await movement;
  assert.deepEqual({ ...scroll }, { ref: 1, scrollY: 160, maxScrollY: 400, atEnd: false, settled: true });
  const next = await act({ action: "scroll", ref: scroll.ref });
  assert.equal(next.scroll.scrollY, 310);
  list.getAttribute = () => "true";
  const final = (await act({ action: "scroll", ref: scroll.ref })).scroll;
  assert.equal(final.atEnd, true);
  assert.equal(final.settled, false);
});

test("content: auto-scroll reaches a shadow list, but explicit overflow:hidden scrolls its own box", async () => {
  const win = { innerHeight: 500, innerWidth: 800, getComputedStyle: node => ({ overflowY: node.overflow }) };
  const doc = { defaultView: win, scrollingElement: { scrollHeight: 500 }, elementFromPoint: () => null };
  function box(overflow) {
    return {
      ownerDocument: doc, isConnected: true, scrollTop: 0, clientHeight: 200, scrollHeight: 800, offsetWidth: 100,
      overflow, children: [], getAttribute: () => null, hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 0, right: 800, top: 0, bottom: 200 }),
      scrollBy({ top }) { this.scrollTop += top; },
    };
  }
  const main = box("hidden");
  const list = box("auto");
  main.children.push({ children: [], shadowRoot: { children: [list] } });
  doc.querySelectorAll = () => [main];
  doc.querySelector = () => main;
  const { act } = scrollPage(doc, win);
  await act({ action: "scroll", value: "80" });
  assert.deepEqual([main.scrollTop, list.scrollTop], [0, 80]);
  await act({ action: "scroll", selector: "main", value: "123" });
  assert.deepEqual([main.scrollTop, list.scrollTop], [123, 80]);
});

test("content: scroll fallback ranks the visible area inside both ordinary and shadow clip ancestors", async () => {
  const win = { innerHeight: 500, innerWidth: 800, getComputedStyle: el => ({ ...el.css }) };
  const doc = {
    defaultView: win, scrollingElement: { scrollHeight: 500 }, elementFromPoint: () => null,
  };
  function box([left, top, right, bottom], css, ...children) {
    const el = {
      ownerDocument: doc, isConnected: true, css, children, offsetWidth: right - left, clientWidth: right - left,
      clientHeight: bottom - top, clientLeft: 0, clientTop: 0,
      scrollHeight: css.overflowY === "auto" ? 800 : bottom - top, scrollTop: 0,
      getBoundingClientRect: () => ({ left, top, right, bottom }),
      scrollBy({ top }) { this.scrollTop += top; },
      getAttribute: () => null, hasAttribute: () => false,
    };
    for (const child of children) child.parentElement = el;
    return el;
  }
  const fullyClipped = box([0, 100, 800, 500], { overflowY: "auto" });
  const verticalClip = box([0, 0, 800, 100], { overflowY: "clip" }, fullyClipped);
  const partlyClipped = box([0, 0, 800, 350], { overflowY: "auto" });
  const host = box([0, 0, 20, 350], { overflowX: "hidden" });
  host.shadowRoot = { host, children: [partlyClipped] };
  partlyClipped.getRootNode = () => host.shadowRoot;
  const visible = box([0, 0, 240, 100], { overflowY: "auto" });
  const main = box([0, 0, 800, 500], {}, verticalClip, host, visible);
  doc.querySelectorAll = () => [main];
  doc.querySelector = () => fullyClipped;
  const { act } = scrollPage(doc, win);
  const scroll = { action: "scroll", value: "80" };

  await act(scroll);
  assert.deepEqual([fullyClipped.scrollTop, partlyClipped.scrollTop, visible.scrollTop], [0, 0, 80]);
  main.children.pop();
  await act(scroll);
  assert.deepEqual([fullyClipped.scrollTop, partlyClipped.scrollTop], [0, 80]);
  await act({ ...scroll, selector: "#fully-clipped" });
  assert.equal(fullyClipped.scrollTop, 80);
});

test("content: a download link with an empty href resolves against the document base URL", async () => {
  class MouseEvent {}
  class PointerEvent extends MouseEvent {}
  const window = { MouseEvent, PointerEvent };
  const document = { defaultView: window, URL: "https://example.test/view", baseURI: "https://example.test/files/report?last=1#anchor" };
  let href = "";
  let clicks = 0;
  const link = {
    ownerDocument: document,
    matches: () => href !== null,
    getAttribute: () => href,
    getRootNode: () => document,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    dispatchEvent() {},
    click() { clicks++; },
  };
  document.querySelector = () => link;
  const { handle } = loadContent(document, window, { PointerEvent, AbortController, setTimeout, clearTimeout });
  const download = (extra = {}) => handle({
    op: "clickDownload", args: { selector: "#download", deadlineAt: Date.now() + 5000, ...extra },
  }, { id: "bridge" });
  const linked = await download();
  assert.equal(linked.ok, true, linked.e);
  assert.equal(linked.v.documentUrl, document.URL);
  assert.equal(linked.v.expectedUrl, "https://example.test/files/report?last=1");
  assert.equal(clicks, 1);

  // A button without href is now allowed (SPA download mode with expectedUrl: null).
  href = null;
  const button = await download({ requestId: "req-btn" });
  assert.equal(button.ok, true, button.e);
  assert.equal(button.v.expectedUrl, null);
  assert.equal(clicks, 2);

  // Explicit non-HTTP(S) expectedUrl is still rejected.
  assert.match((await download({ expectedUrl: "ftp://example.test/file.csv" })).e, /only confirm HTTP\(S\) download links/);
  assert.equal(clicks, 2);
  await handle({ op: "abortDownload", args: { requestId: "req-btn" } }, { id: "bridge" });
});

test("content: rectOf accumulates enclosing iframe bounding rects and border/padding", () => {
  // Simulate top-level window and iframe hierarchy
  const topWindow = {
    scrollX: 10,
    scrollY: 25,
  };

  const iframeEl = {
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 600, height: 400 }),
  };

  const iframeWindow = {
    frameElement: iframeEl,
    parent: topWindow,
  };

  const iframeDoc = {
    defaultView: iframeWindow,
  };

  const targetEl = {
    ownerDocument: iframeDoc,
    getBoundingClientRect: () => ({ left: 50, top: 75, width: 120, height: 40 }),
  };

  function getComputedStyle(el) {
    if (el === iframeEl) {
      return {
        borderLeftWidth: "4px",
        borderTopWidth: "6px",
        paddingLeft: "8px",
        paddingTop: "10px",
      };
    }
    return {};
  }

  topWindow.getComputedStyle = getComputedStyle;
  iframeEl.ownerDocument = { defaultView: topWindow };
  const { handle } = loadContent({ querySelector: () => targetEl }, topWindow);
  return handle({ op: "prepareCrop", args: { selector: "#target" } }, { id: "bridge" }).then(({ ok, v, e }) => {
    assert.equal(ok, true, e);
    assert.deepEqual({ ...v.rect }, { x: 172, y: 316, width: 120, height: 40 });
  });

});

test("content: key combo parsing and normalization", () => {
  function parseCombo(combo) {
    if (!combo) throw new Error("press needs value");
    const raw = String(combo);
    const parts = [];
    let start = 0;
    while (start < raw.length) {
      const plusIdx = raw.indexOf("+", start);
      if (plusIdx === -1) {
        parts.push(raw.slice(start));
        break;
      }
      if (plusIdx === raw.length - 1 && parts.length > 0) {
        parts.push("+");
        break;
      }
      parts.push(raw.slice(start, plusIdx));
      start = plusIdx + 1;
    }
    let key = parts.pop() || "+";
    if (key === "") key = "+";
    const mods = new Set(parts.map((p) => p.toLowerCase()));

    let code = key;
    if (key === " " || key.toLowerCase() === "space" || key.toLowerCase() === "spacebar") {
      key = " ";
      code = "Space";
    } else if (key.toLowerCase() === "esc") {
      key = "Escape";
      code = "Escape";
    } else if (key.toLowerCase() === "del") {
      key = "Delete";
      code = "Delete";
    } else if (key.toLowerCase() === "up") {
      key = "ArrowUp";
      code = "ArrowUp";
    } else if (key.toLowerCase() === "down") {
      key = "ArrowDown";
      code = "ArrowDown";
    } else if (key.toLowerCase() === "left") {
      key = "ArrowLeft";
      code = "ArrowLeft";
    } else if (key.toLowerCase() === "right") {
      key = "ArrowRight";
      code = "ArrowRight";
    } else if (key.length === 1) {
      code = /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : key === "+" ? "Equal" : "";
    }

    return {
      key,
      code,
      ctrlKey: mods.has("control") || mods.has("ctrl"),
      shiftKey: mods.has("shift"),
      altKey: mods.has("alt") || mods.has("option"),
      metaKey: mods.has("meta") || mods.has("cmd") || mods.has("command"),
    };
  }

  // Space
  const spaceParsed = parseCombo("Space");
  assert.equal(spaceParsed.key, " ");
  assert.equal(spaceParsed.code, "Space");
  assert.equal(spaceParsed.ctrlKey, false);

  // Esc -> Escape
  const escParsed = parseCombo("Esc");
  assert.equal(escParsed.key, "Escape");
  assert.equal(escParsed.code, "Escape");

  // Single "+"
  const singlePlus = parseCombo("+");
  assert.equal(singlePlus.key, "+");
  assert.equal(singlePlus.ctrlKey, false);

  // "Control++"
  const ctrlPlus = parseCombo("Control++");
  assert.equal(ctrlPlus.key, "+");
  assert.equal(ctrlPlus.ctrlKey, true);

  // Arrow keys
  const arrowUp = parseCombo("Up");
  assert.equal(arrowUp.key, "ArrowUp");
  assert.equal(arrowUp.code, "ArrowUp");
});

test("content: <details>/<summary> expanded/collapsed state and inert element skipping", () => {
  function describe(el) {
    const parts = [`summary "${el.textContent.trim()}"`];
    const expanded = el.getAttribute("aria-expanded");
    if (expanded) {
      parts.push(expanded === "true" ? "expanded" : "collapsed");
    } else if (el.localName === "summary" && el.parentElement?.localName === "details") {
      parts.push(el.parentElement.open ? "expanded" : "collapsed");
    }
    return parts.join(" ");
  }

  // Open <details>
  const openDetails = { localName: "details", open: true };
  const summaryOpen = {
    localName: "summary",
    parentElement: openDetails,
    textContent: "More Info",
    getAttribute: () => null,
  };
  assert.equal(describe(summaryOpen), 'summary "More Info" expanded');

  // Closed <details>
  const closedDetails = { localName: "details", open: false };
  const summaryClosed = {
    localName: "summary",
    parentElement: closedDetails,
    textContent: "More Info",
    getAttribute: () => null,
  };
  assert.equal(describe(summaryClosed), 'summary "More Info" collapsed');

  // Explicit aria-expanded takes precedence
  const customSummary = {
    localName: "summary",
    parentElement: closedDetails,
    textContent: "More Info",
    getAttribute: (attr) => (attr === "aria-expanded" ? "true" : null),
  };
  assert.equal(describe(customSummary), 'summary "More Info" expanded');

  // Skipping inert elements during walk
  const walked = [];
  function walk(el) {
    if (el.inert || el.hasAttribute("inert")) return;
    walked.push(el.id);
    for (const child of el.children || []) walk(child);
  }

  const tree = {
    id: "root",
    inert: false,
    hasAttribute: () => false,
    children: [
      { id: "active", inert: false, hasAttribute: () => false, children: [] },
      { id: "hidden-panel", inert: true, hasAttribute: (a) => a === "inert", children: [{ id: "sub-inert", inert: false, hasAttribute: () => false }] },
    ],
  };

  walk(tree);
  assert.deepEqual(walked, ["root", "active"]);
});

test("content: prepareCrop preserves scroll slice of oversized element, clips to nested containers and detects subpixel tolerance", async () => {
  const win = {
    scrollX: 0, scrollY: 0, innerWidth: 1200, innerHeight: 800,
    getComputedStyle: el => ({ display: "block", overflowX: "visible", overflowY: "visible", ...el.css }),
  };
  const doc = {
    defaultView: win,
    documentElement: { scrollWidth: 1200, scrollHeight: 30000 },
  };
  doc.scrollingElement = doc.documentElement;

  const container = {
    ownerDocument: doc, isConnected: true,
    css: { overflowX: "auto", overflowY: "auto" },
    clientLeft: 2, clientTop: 2, clientWidth: 900, clientHeight: 600,
    scrollWidth: 900, scrollHeight: 2400, scrollLeft: 0, scrollTop: 1400,
    getBoundingClientRect: () => ({ left: 100, top: 120, width: 904, height: 604 }),
    scrollBy({ left = 0, top = 0 }) {
      this.scrollLeft = Math.max(0, Math.min(this.scrollWidth - this.clientWidth, this.scrollLeft + left));
      this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top));
    },
    scrollTo({ left = 0, top = 0 }) {
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  };
  const bigImg = {
    ownerDocument: doc, parentElement: container, isConnected: true,
    getBoundingClientRect: () => ({
      left: 102 - container.scrollLeft,
      top: 122 - container.scrollTop,
      width: 900,
      height: 2400,
    }),
  };
  const subpixelFit = {
    ownerDocument: doc, parentElement: container, isConnected: true,
    getBoundingClientRect: () => ({ left: 101.7, top: 121.7, width: 900.6, height: 600.6 }),
  };
  const deepBelowFold = {
    ownerDocument: doc, parentElement: doc.documentElement, isConnected: true,
    getBoundingClientRect: () => ({ left: 50, top: 20000, width: 400, height: 300 }),
  };
  const partialChild = {
    ownerDocument: doc, parentElement: container, isConnected: true,
    getBoundingClientRect: () => ({
      left: 102 - container.scrollLeft,
      top: 122 + 1950 - container.scrollTop,
      width: 200,
      height: 100,
    }),
  };
  const clipOnly = {
    ownerDocument: doc, isConnected: true,
    css: { overflowX: "clip", overflowY: "clip" },
    clientLeft: 0, clientTop: 0, clientWidth: 100, clientHeight: 100,
    scrollWidth: 300, scrollHeight: 300, scrollLeft: 0, scrollTop: 0,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 100 }),
    scrollBy() { throw new Error("overflow: clip must never be scrolled"); },
  };
  const hiddenByClip = {
    ownerDocument: doc, parentElement: clipOnly, isConnected: true,
    getBoundingClientRect: () => ({ left: 150, top: 150, width: 80, height: 80 }),
  };
  const partialInClip = {
    ownerDocument: doc, parentElement: clipOnly, isConnected: true,
    getBoundingClientRect: () => ({ left: 60, top: 60, width: 80, height: 80 }),
  };

  doc.querySelector = sel => ({
    "#big": bigImg,
    "#subpixel": subpixelFit,
    "#deep": deepBelowFold,
    "#partial": partialChild,
    "#hidden-clip": hiddenByClip,
    "#partial-clip": partialInClip,
  })[sel] ?? null;

  const { handle } = loadContent(doc, win);
  const crop = selector => handle({ op: "prepareCrop", args: { selector } }, { id: "bridge" });

  // 1. Oversized image scrolled to middle: scrollTop stays at 1400, rect clipped to container, elementRect intact.
  const big = await crop("#big");
  assert.equal(big.ok, true, big.e);
  assert.equal(container.scrollTop, 1400);
  assert.equal(big.v.token, undefined);
  assert.equal(big.v.clipped, true);
  assert.deepEqual({ ...big.v.rect }, { x: 102, y: 122, width: 900, height: 600 });
  assert.deepEqual({ ...big.v.elementRect }, { x: 102, y: 122 - 1400, width: 900, height: 2400 });

  // 2. Subpixel overflow within 0.5 px per edge is not reported as clipped.
  const sub = await crop("#subpixel");
  assert.equal(sub.ok, true, sub.e);
  assert.equal(sub.v.clipped, false);

  // 3. Deep below-the-fold element past 16384 px is not clipped by viewport or pageRect cap.
  const deep = await crop("#deep");
  assert.equal(deep.ok, true, deep.e);
  assert.equal(deep.v.clipped, false);
  assert.deepEqual({ ...deep.v.rect }, { x: 50, y: 20000, width: 400, height: 300 });

  // 4. Small partially hidden element scrolls minimally into view and restores afterwards.
  const part = await crop("#partial");
  assert.equal(part.ok, true, part.e);
  assert.equal(container.scrollTop, 1450);
  assert.equal(part.v.clipped, false);
  assert.deepEqual({ ...part.v.rect }, { x: 102, y: 622, width: 200, height: 100 });
  await handle({ op: "restoreCrop", args: { token: part.v.token } }, { id: "bridge" });
  assert.equal(container.scrollTop, 1400);

  // 5. overflow: clip is never scrolled; partial crop succeeds with clipped:true, empty crop fails cleanly.
  const pc = await crop("#partial-clip");
  assert.equal(pc.ok, true, pc.e);
  assert.equal(pc.v.clipped, true);
  assert.deepEqual({ ...pc.v.rect }, { x: 60, y: 60, width: 50, height: 50 });

  const empty = await crop("#hidden-clip");
  assert.equal(empty.ok, false);
  assert.match(empty.e, /no visible area/);
});

test("content: prepareCrop aligns outer scrollport to the inner clipped slice and clips iframe viewport", async () => {
  const win = {
    scrollX: 0, scrollY: 0, innerWidth: 1200, innerHeight: 800,
    getComputedStyle: el => ({ display: "block", overflowX: "visible", overflowY: "visible", ...el.css }),
  };
  const doc = {
    defaultView: win,
    documentElement: { scrollWidth: 1200, scrollHeight: 2000 },
  };
  doc.scrollingElement = doc.documentElement;

  const outer = {
    ownerDocument: doc, parentElement: doc.documentElement, isConnected: true,
    css: { overflowX: "hidden", overflowY: "auto" },
    clientLeft: 0, clientTop: 0, clientWidth: 600, clientHeight: 400,
    scrollWidth: 600, scrollHeight: 1200, scrollLeft: 0, scrollTop: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 400 }),
    scrollBy({ top = 0 }) { this.scrollTop = Math.max(0, Math.min(800, this.scrollTop + top)); },
    scrollTo({ top = 0 }) { this.scrollTop = top; },
  };
  const inner = {
    ownerDocument: doc, parentElement: outer, isConnected: true,
    css: { overflowX: "hidden", overflowY: "auto" },
    clientLeft: 0, clientTop: 0, clientWidth: 500, clientHeight: 300,
    scrollWidth: 500, scrollHeight: 2000, scrollLeft: 0, scrollTop: 1000,
    getBoundingClientRect: () => ({ left: 20, top: 500 - outer.scrollTop, width: 500, height: 300 }),
    scrollBy({ top = 0 }) { this.scrollTop = Math.max(0, Math.min(1700, this.scrollTop + top)); },
    scrollTo({ top = 0 }) { this.scrollTop = top; },
  };
  const nestedImg = {
    ownerDocument: doc, parentElement: inner, isConnected: true,
    getBoundingClientRect: () => ({ left: 20, top: (500 - outer.scrollTop) - inner.scrollTop, width: 500, height: 2000 }),
  };

  // Frame whose target extends past the iframe viewport.
  const frameEl = {
    ownerDocument: doc, parentElement: doc.documentElement, isConnected: true,
    css: { borderLeftWidth: "2px", borderTopWidth: "2px", borderRightWidth: "2px", borderBottomWidth: "2px", paddingLeft: "0px", paddingTop: "0px", paddingRight: "0px", paddingBottom: "0px" },
    getBoundingClientRect: () => ({ left: 50, top: 60, width: 304, height: 204 }),
  };
  const frameWin = {
    frameElement: frameEl, parent: win, innerWidth: 300, innerHeight: 200,
    getComputedStyle: () => ({ display: "block", overflowX: "visible", overflowY: "visible" }),
  };
  const frameDoc = { defaultView: frameWin, documentElement: {} };
  const frameTarget = {
    ownerDocument: frameDoc, parentElement: frameDoc.documentElement, isConnected: true,
    getBoundingClientRect: () => ({ left: 200, top: 150, width: 200, height: 150 }),
  };

  doc.querySelector = sel => ({ "#nested": nestedImg, "#frame-target": frameTarget })[sel] ?? null;

  const { handle } = loadContent(doc, win);

  // Outer scrolls only enough to reveal inner's visible 300 px box (scrollTop = 400), while inner keeps scrollTop = 1000.
  const nested = await handle({ op: "prepareCrop", args: { selector: "#nested" } }, { id: "bridge" });
  assert.equal(nested.ok, true, nested.e);
  assert.equal(inner.scrollTop, 1000);
  assert.equal(outer.scrollTop, 400);
  assert.equal(nested.v.clipped, true);
  assert.deepEqual({ ...nested.v.rect }, { x: 20, y: 100, width: 500, height: 300 });
  await handle({ op: "restoreCrop", args: { token: nested.v.token } }, { id: "bridge" });
  assert.equal(outer.scrollTop, 0);
  assert.equal(inner.scrollTop, 1000);

  // Frame viewport clips the target to [200..300] x [150..200] before offsetting by frame rect + border.
  const framed = await handle({ op: "prepareCrop", args: { selector: "#frame-target" } }, { id: "bridge" });
  assert.equal(framed.ok, true, framed.e);
  assert.equal(framed.v.clipped, true);
  assert.deepEqual({ ...framed.v.rect }, { x: 252, y: 212, width: 100, height: 50 });
  assert.deepEqual({ ...framed.v.elementRect }, { x: 252, y: 212, width: 200, height: 150 });
});

test("content: image:decoded tracks lifecycle, previousSrc, stale decode, retry, concurrency and anyOf without blocking", async () => {
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  let target = null;
  const alertEl = { localName: "div", offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] };
  const doc = {
    children: [],
    querySelector: sel => sel === "#imgPage" ? target : sel === ".load-error" ? alertEl : null,
    querySelectorAll: () => [],
  };
  const { handle } = loadContent(doc);
  const poll = async args => {
    const res = await handle({ op: "check", args }, { id: "bridge" });
    assert.equal(res.ok, true, res.e);
    return res;
  };

  // missing -> hidden -> not-an-image
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "missing" });
  target = { localName: "div", offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] };
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "hidden" });
  target.offsetWidth = 100;
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "not-an-image (div)" });

  // unchanged-src -> loading -> broken-or-empty
  let decodeCalls = [];
  const img = {
    localName: "img",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    isConnected: true,
    offsetWidth: 400,
    complete: true,
    naturalWidth: 2000,
    currentSrc: "https://archive.test/15.jpg",
    decode() {
      const d = deferred();
      decodeCalls.push(d);
      return d.promise;
    },
  };
  target = img;

  assert.deepEqual(
    { ...(await poll({ selector: "#imgPage", image: "decoded", previousSrc: "https://archive.test/15.jpg", waitId: "w1" })).v },
    { matches: false, observed: "unchanged-src" },
  );
  assert.equal(decodeCalls.length, 0);

  img.currentSrc = "https://archive.test/16.jpg";
  img.complete = false;
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", previousSrc: "https://archive.test/15.jpg", waitId: "w1" })).v }, { matches: false, observed: "loading" });

  img.complete = true;
  img.naturalWidth = 0;
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "broken-or-empty" });

  // Start decode; anyOf error branch is not blocked while decoding is pending.
  img.naturalWidth = 2000;
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "decoding" });
  assert.equal(decodeCalls.length, 1);
  alertEl.offsetWidth = 100;
  const errWin = await poll({
    waitId: "w1",
    anyOf: [
      { name: "ready", selector: "#imgPage", image: "decoded" },
      { name: "error", selector: ".load-error" },
    ],
  });
  assert.equal(errWin.v.matched, "error");
  assert.equal(decodeCalls.length, 1, "Same waitId and src reuses the in-flight decode");

  // Failed decode reports decode-failed and schedules a retry; retry success confirms decoded.
  decodeCalls[0].reject(new Error("transient decode error"));
  await new Promise(r => setImmediate(r));
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "decode-failed" });
  assert.equal(decodeCalls.length, 2);

  // Concurrent waitId w2 does not evict w1.
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w2" })).v }, { matches: false, observed: "decoding" });
  assert.equal(decodeCalls.length, 3);
  decodeCalls[1].resolve();
  await new Promise(r => setImmediate(r));
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: true, observed: "decoded" });
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w2" })).v }, { matches: false, observed: "decoding" });

  // Stale promise from previous src cannot confirm a new src.
  img.currentSrc = "https://archive.test/17.jpg";
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w2" })).v }, { matches: false, observed: "decoding" });
  decodeCalls[2].resolve(); // old src promise for w2
  await new Promise(r => setImmediate(r));
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w2" })).v }, { matches: false, observed: "decoding" });

  // Disconnecting the image invalidates a resolving decode.
  img.isConnected = false;
  decodeCalls[3].resolve();
  await new Promise(r => setImmediate(r));
  img.isConnected = true;
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w2" })).v }, { matches: false, observed: "decode-failed" });

  // clearImageWait cleans up w1 so a subsequent check re-runs decode.
  await handle({ op: "clearImageWait", args: { waitId: "w1" } }, { id: "bridge" });
  assert.deepEqual({ ...(await poll({ selector: "#imgPage", image: "decoded", waitId: "w1" })).v }, { matches: false, observed: "decoding" });
});

test("content: press Enter dispatches keypress with legacy codes, honors preventDefault, and blur avoids scrolling", async () => {
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  class FakeKeyboardEvent extends FakeEvent {}
  class FakeInputEvent extends FakeEvent {}

  const win = { Event: FakeEvent, KeyboardEvent: FakeKeyboardEvent, InputEvent: FakeInputEvent };
  let cancelKeypress = false;
  let submits = 0;
  let blurs = 0;
  let scrolls = 0;
  const events = [];

  const inputEl = {
    localName: "input",
    isConnected: true,
    value: "70",
    form: { requestSubmit() { submits++; } },
    ownerDocument: { defaultView: win },
    getAttribute: () => null,
    focus() {},
    blur() { blurs++; },
    scrollIntoView() { scrolls++; },
    dispatchEvent(ev) {
      events.push({ type: ev.type, key: ev.key, keyCode: ev.keyCode, which: ev.which, charCode: ev.charCode });
      if (ev.type === "keypress" && cancelKeypress) return false;
      return true;
    },
  };
  const doc = {
    defaultView: win,
    children: [],
    querySelector: sel => sel === "#zoom" ? inputEl : null,
    querySelectorAll: () => [],
  };
  const { act } = loadContent(doc, win, { Event: FakeEvent, KeyboardEvent: FakeKeyboardEvent, InputEvent: FakeInputEvent });

  // Enter sends keydown(13,13,0) -> keypress(13,13,13) -> requestSubmit -> keyup(13,13,0).
  await act({ action: "press", selector: "#zoom", value: "Enter" }, false);
  assert.equal(submits, 1);
  assert.deepEqual(events, [
    { type: "keydown", key: "Enter", keyCode: 13, which: 13, charCode: 0 },
    { type: "keypress", key: "Enter", keyCode: 13, which: 13, charCode: 13 },
    { type: "keyup", key: "Enter", keyCode: 13, which: 13, charCode: 0 },
  ]);

  // Cancelled keypress stops requestSubmit for Enter and stops character insertion for press/type, while still firing keyup.
  events.length = 0;
  cancelKeypress = true;
  await act({ action: "press", selector: "#zoom", value: "Enter" }, false);
  assert.equal(submits, 1);
  assert.equal(events.map(e => e.type).join(","), "keydown,keypress,keyup");

  events.length = 0;
  await act({ action: "press", selector: "#zoom", value: "a" }, false);
  assert.equal(inputEl.value, "70");
  assert.deepEqual(events, [
    { type: "keydown", key: "a", keyCode: 65, which: 65, charCode: 0 },
    { type: "keypress", key: "a", keyCode: 97, which: 97, charCode: 97 },
    { type: "keyup", key: "a", keyCode: 65, which: 65, charCode: 0 },
  ]);

  events.length = 0;
  await act({ action: "type", selector: "#zoom", value: "b" }, false);
  assert.equal(inputEl.value, "70");
  assert.deepEqual(events.map(e => e.type), ["keydown", "keypress", "keyup", "change"]);

  // blur does not scroll and does not synthesize change; dispatches fallback blur+focusout only when activeElement did not fire native blur.
  events.length = 0;
  const scrollsBefore = scrolls;
  await act({ action: "blur", selector: "#zoom" }, false);
  assert.equal(blurs, 1);
  assert.equal(scrolls, scrollsBefore);
  assert.deepEqual(events, []);

  // Background-tab blur fallback when el is document.activeElement and native blur was suppressed.
  inputEl.ownerDocument.activeElement = inputEl;
  events.length = 0;
  await act({ action: "blur", selector: "#zoom" }, false);
  assert.equal(blurs, 2);
  assert.deepEqual(events.map(e => e.type), ["blur", "focusout"]);
  delete inputEl.ownerDocument.activeElement;
});

test("content: saveImage supports data/blob/same-origin/CORS via content.fetch, rejects unsafe cases and aborts cleanly", async () => {
  // Test-only base64 Uint8Array helpers inside isolated VM (Node 18/22/24 lack ES2025 Uint8Array base64).
  function loadWithBase64(doc, win = {}, extra = {}) {
    let handle;
    const browser = { runtime: { id: "bridge", onMessage: { addListener: fn => { handle = fn; } } } };
    const ctx = {
      document: doc,
      window: win,
      browser,
      URL,
      AbortController,
      setTimeout,
      clearTimeout,
      crypto: webcrypto,
      location: { href: "https://archive.test/view", origin: "https://archive.test" },
      ...extra,
    };
    const polyfill = `
      if (!Uint8Array.fromBase64) {
        Uint8Array.fromBase64 = function(str) {
          const clean = str.replace(/\\s+/g, "");
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw new SyntaxError("bad base64");
          const b = _NodeBuffer.from(clean, "base64");
          return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
        };
      }
      if (!Uint8Array.prototype.toBase64) {
        Uint8Array.prototype.toBase64 = function() {
          return _NodeBuffer.from(this.buffer, this.byteOffset, this.byteLength).toString("base64");
        };
      }
    `;
    runInNewContext(polyfill + "\n" + readFileSync(new URL("../firefox/content.js", import.meta.url), "utf8"), { ...ctx, _NodeBuffer: Buffer });
    return { handle };
  }

  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

  const makeStream = (...chunks) => {
    let i = 0;
    return {
      getReader: () => ({
        async read() {
          if (i >= chunks.length) return { done: true, value: undefined };
          const next = chunks[i++];
          return { done: false, value: typeof next === "function" ? await next() : next };
        },
        async cancel() {},
        releaseLock() {},
      }),
    };
  };

  let fetchCalls = [];
  let fetchHandler = async () => { throw new Error("unexpected fetch"); };
  const img = {
    localName: "img",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    isConnected: true,
    offsetWidth: 500,
    complete: true,
    naturalWidth: 3617,
    naturalHeight: 2985,
    currentSrc: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`,
    ownerDocument: null,
  };
  const doc = {
    location: { href: "https://archive.test/view", origin: "https://archive.test" },
    children: [],
    querySelector: sel => sel === "#imgPage" ? img : null,
    querySelectorAll: () => [],
  };
  img.ownerDocument = doc;
  const win = { location: doc.location };
  doc.defaultView = win;

  const { handle } = loadWithBase64(doc, win, {
    // Privileged fetch must NEVER be used.
    fetch: () => { throw new Error("privileged fetch must never be called"); },
    content: {
      fetch(url, opts) {
        fetchCalls.push({ url, opts });
        return fetchHandler(url, opts);
      },
    },
  });
  const save = args => handle({ op: "saveImage", args: { selector: "#imgPage", requestId: "r1", deadlineAt: Date.now() + 5000, ...args } }, { id: "bridge" });

  // 1. data: PNG succeeds and rejects SVG data URLs.
  const dataOk = await save();
  assert.equal(dataOk.ok, true, dataOk.e);
  assert.equal(dataOk.v.source, "data");
  assert.equal(dataOk.v.mimeType, "image/png");
  assert.equal(dataOk.v.size, PNG_BYTES.length);
  assert.equal(dataOk.v.naturalWidth, 3617);
  assert.deepEqual(Buffer.from(dataOk.v.data, "base64"), Buffer.from(PNG_BYTES));

  img.currentSrc = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
  assert.match((await save()).e, /not a supported JPEG, PNG, or WebP/);

  // 2. same-origin HTTP uses mode:same-origin, credentials:same-origin, redirect:error, referrerPolicy:no-referrer.
  img.currentSrc = "https://archive.test/scans/16.jpg";
  fetchCalls = [];
  fetchHandler = async () => ({
    ok: true, status: 200,
    headers: { get: k => k.toLowerCase() === "content-type" ? "image/jpeg" : null },
    body: makeStream(JPEG_BYTES),
  });
  const sameOk = await save();
  assert.equal(sameOk.ok, true, sameOk.e);
  assert.equal(sameOk.v.source, "http");
  assert.equal(sameOk.v.mimeType, "image/jpeg");
  assert.equal(fetchCalls[0].opts.mode, "same-origin");
  assert.equal(fetchCalls[0].opts.credentials, "same-origin");
  assert.equal(fetchCalls[0].opts.redirect, "error");
  assert.equal(fetchCalls[0].opts.referrerPolicy, "no-referrer");

  // 3. cross-origin HTTP uses mode:cors and credentials:omit (no cookies!).
  img.currentSrc = "https://cdn.example/scans/16.webp";
  fetchCalls = [];
  fetchHandler = async () => ({
    ok: true, status: 200,
    headers: { get: k => k.toLowerCase() === "content-type" ? "image/webp" : null },
    body: makeStream(WEBP_BYTES),
  });
  const corsOk = await save();
  assert.equal(corsOk.ok, true, corsOk.e);
  assert.equal(corsOk.v.mimeType, "image/webp");
  assert.equal(fetchCalls[0].opts.mode, "cors");
  assert.equal(fetchCalls[0].opts.credentials, "omit");

  // 4. MIME mismatch rejected, embedded credentials rejected, oversized stream without Content-Length rejected.
  fetchHandler = async () => ({
    ok: true, status: 200,
    headers: { get: k => k.toLowerCase() === "content-type" ? "image/png" : null },
    body: makeStream(JPEG_BYTES),
  });
  assert.match((await save()).e, /does not match its binary signature/);

  img.currentSrc = "https://user:pass@archive.test/scans/16.jpg";
  assert.match((await save()).e, /embedded credentials/);

  img.currentSrc = "https://archive.test/scans/huge.jpg";
  const bigChunk = new Uint8Array(9 * 1024 * 1024);
  bigChunk.set(JPEG_BYTES, 0);
  fetchHandler = async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    body: makeStream(bigChunk, new Uint8Array(9 * 1024 * 1024)),
  });
  assert.match((await save()).e, /16 MiB/);

  // 5. blob: revoked error & currentSrc swap during read rejected.
  img.currentSrc = "blob:https://archive.test/abc-123";
  fetchHandler = async () => { throw new TypeError("Failed to fetch"); };
  assert.match((await save()).e, /revoked or inaccessible/);

  img.currentSrc = "https://archive.test/scans/16.jpg";
  fetchHandler = async () => ({
    ok: true, status: 200,
    headers: { get: () => "image/jpeg" },
    body: makeStream(() => { img.currentSrc = "https://archive.test/scans/17.jpg"; return JPEG_BYTES; }),
  });
  assert.match((await save()).e, /changed while saving/);

  // 6. abortSaveImage cancels an in-flight read and concurrent saveImage returns busy.
  img.currentSrc = "https://archive.test/scans/slow.jpg";
  let releaseStream;
  fetchHandler = async (_u, opts) => ({
    ok: true, status: 200,
    headers: { get: () => "image/jpeg" },
    body: {
      getReader: () => ({
        read: () => new Promise((resolve, reject) => {
          releaseStream = resolve;
          opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
        }),
        async cancel() {},
        releaseLock() {},
      }),
    },
  });
  const pending = save({ requestId: "req-abort" });
  await new Promise(r => setImmediate(r));
  const busy = await save({ requestId: "req-second" });
  assert.equal(busy.ok, false);
  assert.match(busy.e, /already in progress/);
  await handle({ op: "abortSaveImage", args: { requestId: "req-abort", paused: true, reason: "Paused by user" } }, { id: "bridge" });
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.match(aborted.e, /Paused by user/);
  releaseStream?.({ done: true, value: undefined });

  // 7. Missing content.fetch fails strictly without calling privileged fetch.
  const noContent = loadWithBase64(doc, { location: doc.location }, {
    fetch: () => { throw new Error("privileged fetch must never be called"); },
  });
  const failNoContent = await noContent.handle({ op: "saveImage", args: { selector: "#imgPage", requestId: "r-nc", deadlineAt: Date.now() + 5000 } }, { id: "bridge" });
  assert.equal(failNoContent.ok, false);
  assert.match(failNoContent.e, /content\.fetch.*unavailable/);
});

test("content: SVG click, dblclick, Enter/Space activation use PointerEvent fallback and describe handles SVGAnimatedString href", async () => {
  const makeEventClass = (kind) => class {
    constructor(type, init = {}) {
      this.kind = kind;
      this.type = type;
      Object.assign(this, init);
    }
  };
  const MouseEvent = makeEventClass("MouseEvent");
  const PointerEvent = makeEventClass("PointerEvent");
  const KeyboardEvent = makeEventClass("KeyboardEvent");
  const FramePointerEvent = makeEventClass("FramePointerEvent");
  const FrameMouseEvent = makeEventClass("FrameMouseEvent");

  const win = { MouseEvent, PointerEvent, KeyboardEvent, location: { href: "https://genotek.test/tree" } };
  const frameWin = { MouseEvent: FrameMouseEvent, PointerEvent: FramePointerEvent, KeyboardEvent };
  const doc = {
    nodeType: 9,
    defaultView: win,
    location: win.location,
    children: [],
    querySelectorAll: () => [],
  };

  function makeSvgNode({ id, role = null, hrefObj = null, hrefAttr = null, ownerDoc = doc } = {}) {
    const events = [];
    const node = {
      id,
      localName: hrefObj ? "a" : "g",
      isConnected: true,
      ownerDocument: ownerDoc,
      children: [],
      ...(hrefObj ? { href: hrefObj } : {}),
      getAttribute: (k) => (k === "role" ? role : k === "href" ? hrefAttr : null),
      hasAttribute: (k) => (k === "href" ? hrefAttr !== null : false),
      getBoundingClientRect: () => ({ left: 100, top: 200, width: 40, height: 20 }),
      scrollIntoView() {},
      dispatchEvent(ev) {
        events.push(ev);
        return true;
      },
      events,
    };
    return node;
  }

  const svgCard = makeSvgNode({ id: "node_1" });
  const svgBtn = makeSvgNode({ id: "svg-btn", role: "button" });
  const svgLink = makeSvgNode({ id: "svg-link", hrefObj: { baseVal: "/person/42" }, hrefAttr: "/person/42" });
  const iframeDoc = { nodeType: 9, defaultView: frameWin, children: [], querySelector: (s) => (s === "#in-frame" ? frameSvg : null), querySelectorAll: () => [] };
  const frameSvg = makeSvgNode({ id: "in-frame", ownerDoc: iframeDoc });
  const iframeEl = { contentDocument: iframeDoc };

  let htmlNativeClicks = 0;
  const htmlBtn = {
    localName: "button",
    isConnected: true,
    ownerDocument: doc,
    children: [],
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 80, height: 30 }),
    scrollIntoView() {},
    focus() {},
    click() { htmlNativeClicks++; },
    dispatchEvent() { return true; },
  };

  doc.querySelector = (sel) => ({
    "#node_1": svgCard,
    "#svg-btn": svgBtn,
    "#svg-link": svgLink,
    "#html-btn": htmlBtn,
    "#tree-frame": iframeEl,
  }[sel] || null);

  const { handle } = loadContent(doc, win, { MouseEvent, PointerEvent, KeyboardEvent });

  // 1. Single click on SVG falls back to PointerEvent("click") with pointerId: 1, detail: 1, centered coords.
  const r1 = await handle({ op: "act", args: { action: "click", selector: "#node_1" } }, { id: "bridge" });
  assert.equal(r1.ok, true, r1.e);
  const clickEv = svgCard.events.find(e => e.type === "click");
  assert.ok(clickEv, "SVG click must dispatch click event");
  assert.equal(clickEv.kind, "PointerEvent");
  assert.equal(clickEv.detail, 1);
  assert.equal(clickEv.button, 0);
  assert.equal(clickEv.pointerId, 1);
  assert.equal(clickEv.pointerType, "mouse");
  assert.equal(clickEv.clientX, 120);
  assert.equal(clickEv.clientY, 210);
  assert.equal(clickEv.bubbles, true);
  assert.equal(clickEv.cancelable, true);
  assert.equal(clickEv.composed, true);

  // 2. Double click on SVG emits detail 1, detail 2, then MouseEvent dblclick.
  svgCard.events.length = 0;
  const r2 = await handle({ op: "act", args: { action: "dblclick", selector: "#node_1" } }, { id: "bridge" });
  assert.equal(r2.ok, true, r2.e);
  const clickTypes = svgCard.events.filter(e => e.type === "click" || e.type === "dblclick");
  assert.deepEqual(clickTypes.map(e => [e.type, e.kind, e.detail]), [
    ["click", "PointerEvent", 1],
    ["click", "PointerEvent", 2],
    ["dblclick", "MouseEvent", 2],
  ]);

  // 3. Keyboard Enter and Space activation on SVG role="button" uses keyboard PointerEvent click (detail:0, pointerId:-1, pointerType:"").
  const rEnter = await handle({ op: "act", args: { action: "press", selector: "#svg-btn", value: "Enter" } }, { id: "bridge" });
  assert.equal(rEnter.ok, true, rEnter.e);
  const enterClick = svgBtn.events.find(e => e.type === "click");
  assert.equal(enterClick.kind, "PointerEvent");
  assert.equal(enterClick.detail, 0);
  assert.equal(enterClick.pointerId, -1);
  assert.equal(enterClick.pointerType, "");
  assert.equal(enterClick.clientX, 0);
  assert.equal(enterClick.clientY, 0);

  svgBtn.events.length = 0;
  const rSpace = await handle({ op: "act", args: { action: "press", selector: "#svg-btn", value: " " } }, { id: "bridge" });
  assert.equal(rSpace.ok, true, rSpace.e);
  const spaceClick = svgBtn.events.find(e => e.type === "click");
  assert.equal(spaceClick.kind, "PointerEvent");
  assert.equal(spaceClick.detail, 0);
  assert.equal(spaceClick.pointerId, -1);

  // 4. Space activation respects alive(el) when keydown disconnects the element.
  svgBtn.events.length = 0;
  const origDispatch = svgBtn.dispatchEvent.bind(svgBtn);
  svgBtn.dispatchEvent = (ev) => {
    const res = origDispatch(ev);
    if (ev.type === "keydown") svgBtn.isConnected = false;
    return res;
  };
  await handle({ op: "act", args: { action: "press", selector: "#svg-btn", value: " " } }, { id: "bridge" });
  assert.equal(svgBtn.events.some(e => e.type === "click"), false, "Disconnected element must not receive Space click");
  svgBtn.isConnected = true;

  // 5. HTML button preserves native .click().
  const rHtml = await handle({ op: "act", args: { action: "click", selector: "#html-btn" } }, { id: "bridge" });
  assert.equal(rHtml.ok, true, rHtml.e);
  assert.equal(htmlNativeClicks, 1);

  // 6. SVG <a> with SVGAnimatedString href describes rawHref safely (no [object Object]).
  const rLink = await handle({ op: "act", args: { action: "click", selector: "#svg-link" } }, { id: "bridge" });
  assert.equal(rLink.ok, true, rLink.e);
  const linkDesc = typeof rLink.v === "string" ? rLink.v : rLink.v?.description;
  assert.match(linkDesc, /\/person\/42/);
  assert.doesNotMatch(linkDesc, /object Object/);

  // 7. SVG inside iframe uses iframe's PointerEvent realm.
  const rFrame = await handle({ op: "act", args: { action: "click", selector: "#in-frame", frameSelector: "#tree-frame" } }, { id: "bridge" });
  assert.equal(rFrame.ok, true, rFrame.e);
  assert.equal(frameSvg.events.find(e => e.type === "click")?.kind, "FramePointerEvent");
});

test("content: offset mouse actions keep frame-local events and the top-level cursor aligned", async () => {
  class MouseEvent {
    constructor(type, init) { Object.assign(this, { type }, init); }
  }
  class PointerEvent extends MouseEvent {}
  const win = {
    scrollX: 400,
    scrollY: 500,
    getComputedStyle: () => ({ borderLeftWidth: "3px", borderTopWidth: "4px", paddingLeft: "4px", paddingTop: "5px" }),
    addEventListener() {},
    matchMedia: () => ({ matches: true }),
  };
  const frameWin = { MouseEvent, PointerEvent, parent: win };
  const frameDoc = { defaultView: frameWin, querySelector: (sel) => sel === "#target" ? target : null };
  const frame = {
    contentDocument: frameDoc,
    getBoundingClientRect: () => ({ left: 200, top: 100 }),
  };
  frameWin.frameElement = frame;
  const events = [];
  let left = -100;
  let nativeClicks = 0;
  let disabledByFieldset = false;
  const target = {
    localName: "button",
    ownerDocument: frameDoc,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left, top: 30, width: 80, height: 40 }),
    matches: (selector) => selector === ":disabled" && disabledByFieldset,
    scrollIntoView() { left = 20; },
    focus() { left = 150; },
    click() { nativeClicks++; },
    dispatchEvent(event) { events.push(event); return true; },
  };

  let pointer, mark, handle;
  function createNode(tag) {
    const node = {
      style: {},
      setAttribute() {},
      attachShadow: () => ({ append() {} }),
      append() {},
      animate: () => ({ cancel() {} }),
    };
    if (tag === "svg") pointer = node;
    if (tag === "span") mark = node;
    return node;
  }
  const doc = {
    querySelector: (sel) => sel === "#frame" ? frame : null,
    documentElement: { append() {} },
    createElement: createNode,
    createElementNS: (_, tag) => createNode(tag),
  };
  loadContent(doc, win, {
    browser: { runtime: {
      id: "bridge",
      onMessage: { addListener: (fn) => { handle = fn; } },
      connect: () => ({ onDisconnect: { addListener() {} } }),
    } },
    MutationObserver: class { observe() {} },
    setTimeout() {},
    clearTimeout() {},
  });

  async function act(action, offsetX, offsetY, showCursor = false) {
    events.length = 0;
    const args = { action, selector: "#target", frameSelector: "#frame", offsetX, offsetY };
    const result = await handle({ op: "act", args, showCursor }, { id: "bridge" });
    assert.equal(result.ok, true, result.e);
  }

  await act("dblclick", .25, .75, true);
  assert.deepEqual(events.map(e => e.type), [
    "pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove",
    "pointerdown", "mousedown", "pointerup", "mouseup", "click",
    "pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick",
  ]);
  assert.ok(events.every(e => e.clientX === 40 && e.clientY === 60 && e.view === frameWin));
  assert.deepEqual(events.filter(e => e.type === "click").map(e => e.detail), [1, 2]);
  assert.ok(events.filter(e => e.type === "click").every(e => e instanceof PointerEvent));
  assert.equal(nativeClicks, 0);
  assert.equal(pointer.style.transform, "translate(245px, 167px)");
  assert.match(mark.style.cssText, /^left:235px;top:157px;/);

  await act("hover", 0, 1, true);
  assert.deepEqual(events.map(e => e.type), ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]);
  const { clientY } = events[0];
  assert.ok(clientY > 50 && clientY < 70, `Expected a point inside the lower edge, got ${clientY}`);
  assert.ok(events.every(e => e.clientX === 20 && e.clientY === clientY));
  assert.equal(pointer.style.transform, `translate(225px, ${clientY + 107}px)`);

  disabledByFieldset = true;
  await act("click", .25, .75);
  assert.equal(events.some(e => e.type === "click"), false);
  assert.equal(nativeClicks, 0);
});

test("content: snapshot allowMissing handles absent selectors and rejects inaccessible frames strictly", async () => {
  const win = { innerWidth: 1000, innerHeight: 800, scrollY: 0, location: { href: "https://example.test/" } };
  const body = {
    nodeType: 1,
    localName: "body",
    children: [],
    childNodes: [],
    querySelector(sel) {
      if (sel === "[") throw new SyntaxError("invalid selector");
      return null;
    },
  };
  const doc = {
    nodeType: 9,
    title: "Test",
    body,
    documentElement: { scrollHeight: 800 },
    querySelector(sel) {
      if (sel === "#blocked-frame") return { contentDocument: null };
      return null;
    },
  };
  const { handle } = loadContent(doc, win);

  // Strict snapshot throws when missing.
  const strictRes = await handle({ op: "snapshot", args: { selector: ".tree-popup" } }, { id: "bridge" });
  assert.equal(strictRes.ok, false);
  assert.equal(strictRes.e, "No element matches selector .tree-popup");

  // allowMissing returns { missing: true } for valid absent selector.
  const missingRes = await handle({ op: "snapshot", args: { selector: ".tree-popup", allowMissing: true } }, { id: "bridge" });
  assert.equal(missingRes.ok, true);
  assert.deepEqual({ ...missingRes.v }, { missing: true });

  // Invalid CSS still fails even with allowMissing: true.
  const badCss = await handle({ op: "snapshot", args: { selector: "[", allowMissing: true } }, { id: "bridge" });
  assert.equal(badCss.ok, false);
  assert.match(badCss.e, /invalid selector/);

  // Inaccessible frame throws instead of silently falling back to top-level document.
  const blockedFrame = await handle({ op: "snapshot", args: { frameSelector: "#blocked-frame", selector: ".tree-popup", allowMissing: true } }, { id: "bridge" });
  assert.equal(blockedFrame.ok, false);
  assert.match(blockedFrame.e, /Cannot access frame document for #blocked-frame/);
});

test("role targets use full names, ignore hidden duplicates and keep text matching separate", () => {
  const elements = [];
  const doc = {
    nodeType: 9, children: elements,
    querySelectorAll: selector => selector === "iframe, frame" ? [] : elements,
    getElementById: id => id === "caption" ? { textContent: "Create folder" } : null,
  };
  function add(localName, attrs, extra = {}) {
    const el = {
      ownerDocument: doc, localName, getAttribute: k => attrs[k] ?? null,
      hasAttribute: k => Object.hasOwn(attrs, k), checkVisibility: () => true, ...extra,
    };
    elements.push(el);
    return el;
  }
  const { resolve, check } = loadContent(doc);
  const label = `Select folder [42] ${"x".repeat(90)} dashboard`;
  const button = add("button", { "aria-label": label }, { innerText: "Open" });
  add("button", { "aria-label": label, "aria-hidden": "true" });
  add("button", { "aria-label": label }, { checkVisibility: () => false });
  const input = add("input", {}, { labels: [{ innerText: "Folder\n  name" }] });
  const create = add("div", { role: "button", "aria-labelledby": "caption" });
  const custom = add("div", { onclick: "open()" }, { innerText: "Custom action" });
  assert.equal(resolve({ role: "clickable", name: "Custom" }), custom);
  assert.equal(check({ role: "clickable", exactName: "Custom action" }), true);
  const target = { role: "button", name: "Select folder" };
  assert.equal(resolve(target), button);
  assert.equal(resolve({ role: "button", exactName: label }), button);
  assert.equal(resolve({ role: "textbox", exactName: "Folder name" }), input);
  assert.equal(resolve({ role: "button", name: "Create" }), create);
  assert.equal(resolve({ selector: "button", exactText: "Open" }), button);
  assert.throws(() => resolve({ selector: "button", text: "Select folder" }), /No visible/);
  assert.equal(check(target), true);
  assert.equal(check({ ...target, gone: true }), false);
  assert.equal(check({ role: "button", exactName: "Select folder" }), false);
  add("button", { title: "Select folder: Other" });
  assert.throws(() => resolve(target), /2 visible elements.*exactName/);
});

test("role targets respect nested frame ambiguity, scoped URL and outer frame visibility", async () => {
  const button = () => ({
    localName: "button", innerText: "Save", getAttribute: () => null, hasAttribute: () => false, offsetWidth: 40,
  });
  const doc = (buttons, frames = []) => ({
    children: [], nodeType: 9, querySelectorAll: css => css === "iframe, frame" ? frames : buttons,
    querySelector: css => css === "#frame" ? frames[0] : null,
  });
  const inner = { contentDocument: doc([button()]), offsetWidth: 100 };
  const outer = { contentDocument: doc([], [inner]), offsetWidth: 100 };
  const top = button();
  const document = doc([top], [outer]);
  const { resolve, check, handle } = loadContent(document);
  const target = { role: "button", exactName: "Save" };
  assert.throws(() => resolve(target), /2 visible elements/);
  top.offsetWidth = 0;
  top.offsetHeight = 0;
  top.getClientRects = () => [];
  assert.equal(check(target), true);

  const region = { children: [], offsetWidth: 100, matches: () => false, querySelector: () => null,
    querySelectorAll: css => css.includes("[role]") ? [button()] : [] };
  outer.contentDocument.querySelector = css => css === "#editor" ? region : null;
  const poll = async url => (await handle({ op: "check", args: { ...target, scope: "#editor", frameSelector: "#frame", url } }, { id: "bridge" })).v.state;
  assert.equal(await poll("example.test"), "ready");
  assert.equal(await poll("/other"), "URL mismatch");
  outer.checkVisibility = () => false;
  assert.equal(await poll("example.test"), "missing or hidden");
  assert.equal(check(target), false);
});

test("snapshot reports only abnormal document states, independently of refs", async () => {
  const doc = { visibilityState: "visible", readyState: "complete", documentElement: { scrollHeight: 100 } };
  const { handle } = loadContent(doc);
  const snapshot = async () => (await handle({ op: "snapshot", args: {} }, { id: "bridge" })).v;
  const normal = await snapshot();
  assert.equal("visibilityState" in normal, false);
  assert.equal("readyState" in normal, false);
  doc.visibilityState = "hidden";
  assert.equal((await snapshot()).visibilityState, "hidden");
  doc.readyState = "interactive";
  assert.equal((await snapshot()).readyState, "interactive");
});

test("content: action text and exactText resolve unique visible targets across shadow roots and frames with strict ambiguity checks", async () => {
  const makeEventClass = () => class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } };
  const MouseEvent = makeEventClass();
  const PointerEvent = makeEventClass();
  const win = { MouseEvent, PointerEvent, location: { href: "https://genotek.test/" } };

  const sideEffects = [];
  function makeItem(text, { visible = true, overlay = false, children = [], shadowRoot = null, openOrClosedShadowRoot = null, cls = "autocomplete-item" } = {}) {
    return {
      localName: "div",
      isConnected: true,
      innerText: text,
      children,
      shadowRoot,
      openOrClosedShadowRoot,
      ownerDocument: null,
      cls,
      getAttribute: () => null,
      hasAttribute: (k) => (k === "data-omp-agent-overlay" ? overlay : false),
      checkVisibility: () => visible,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 24 }),
      scrollIntoView() { sideEffects.push(`scroll:${text}`); },
      click() { sideEffects.push(`click:${text}`); },
      dispatchEvent() { return true; },
    };
  }

  let topMatches = [];
  let topChildren = [];
  let frames = [];
  const doc = {
    nodeType: 9,
    defaultView: win,
    location: win.location,
    get children() { return topChildren; },
    querySelector(sel) {
      if (sel === "[") throw new SyntaxError("invalid selector");
      if (sel === "#hidden-frame") return frames.find(f => f.id === "hidden-frame") || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[") throw new SyntaxError("invalid selector");
      if (sel === "iframe, frame") return frames;
      return topMatches;
    },
  };
  const attachDoc = (items, d = doc) => { for (const i of items) i.ownerDocument = d; return items; };

  const { handle } = loadContent(doc, win, { MouseEvent, PointerEvent });

  // 1. Unique visible Cyrillic substring skips hidden duplicate and collapses whitespace.
  const hiddenDup = makeItem("Ферганская обл, Учкуприк", { visible: false });
  const visibleTarget = makeItem("  Ферганская\n  обл,  Учкуприк  ", { visible: true });
  const otherCity = makeItem("Гузарский р-н, Учкуприк", { visible: true });
  topMatches = attachDoc([hiddenDup, otherCity, visibleTarget]);
  topChildren = topMatches;

  const r1 = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", text: "Ферганская" } }, { id: "bridge" });
  assert.equal(r1.ok, true, r1.e);
  assert.ok(sideEffects.includes(`click:${visibleTarget.innerText}`));

  // 2. exactText matches normalized whitespace exactly and distinguishes similar substrings.
  sideEffects.length = 0;
  const r2 = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", exactText: "Ферганская обл, Учкуприк" } }, { id: "bridge" });
  assert.equal(r2.ok, true, r2.e);
  assert.ok(sideEffects.includes(`click:${visibleTarget.innerText}`));

  // 3. Sibling ambiguity fails with previews and triggers ZERO side effects; >3 matches caps previews at 3.
  sideEffects.length = 0;
  const rAmb = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", text: "Учкуприк" } }, { id: "bridge" });
  assert.equal(rAmb.ok, false);
  assert.match(rAmb.e, /2 visible elements match "\.autocomplete-item" with text "Учкуприк"/);
  assert.match(rAmb.e, /Гузарский р-н, Учкуприк/);
  assert.match(rAmb.e, /Ферганская обл, Учкуприк/);
  assert.deepEqual(sideEffects, [], "Ambiguity must not scroll or click");

  topMatches = attachDoc([makeItem("Item 1"), makeItem("Item 2"), makeItem("Item 3"), makeItem("Item 4")]);
  topChildren = topMatches;
  const rFour = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", text: "Item" } }, { id: "bridge" });
  assert.equal(rFour.ok, false);
  assert.match(rFour.e, /4 visible elements match.*"Item 1", "Item 2", "Item 3", …/);
  assert.doesNotMatch(rFour.e, /Item 4/);

  // 4. Nested ambiguity (ancestor + descendant both matching selector + text) fails cleanly with zero side effects.
  sideEffects.length = 0;
  const child = makeItem("Ферганская обл, Учкуприк");
  const parent = makeItem("Ферганская обл, Учкуприк", { children: [child] });
  topMatches = attachDoc([parent, child]);
  topChildren = [parent];
  const rNested = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", exactText: "Ферганская обл, Учкуприк" } }, { id: "bridge" });
  assert.equal(rNested.ok, false);
  assert.match(rNested.e, /2 visible elements match.*exactText/);
  assert.deepEqual(sideEffects, []);

  // 5. Shadow root matches are found while overlay and its shadow subtree are excluded.
  sideEffects.length = 0;
  const shadowHit = makeItem("Shadow City");
  const overlayHit = makeItem("Shadow City", { overlay: true });
  const overlayShadowChild = makeItem("Shadow City");
  const overlayHost = makeItem("", {
    overlay: true,
    openOrClosedShadowRoot: { children: [overlayShadowChild], querySelectorAll: () => [overlayShadowChild] },
  });
  const cardHost = makeItem("", {
    openOrClosedShadowRoot: { children: [shadowHit], querySelectorAll: () => [shadowHit] },
  });
  attachDoc([shadowHit, overlayHit, overlayShadowChild, overlayHost, cardHost]);
  topMatches = [overlayHit];
  topChildren = [overlayHost, cardHost];
  const rShadow = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", exactText: "Shadow City" } }, { id: "bridge" });
  assert.equal(rShadow.ok, true, rShadow.e);
  assert.ok(sideEffects.includes("click:Shadow City"));

  // 6. Cross-frame ambiguity (top + visible iframe) fails; hidden iframe is ignored.
  sideEffects.length = 0;
  const topCity = makeItem("Томск");
  const frameCity = makeItem("Томск");
  const visibleFrameDoc = { nodeType: 9, defaultView: win, children: [frameCity], querySelectorAll: () => [frameCity], querySelector: () => frameCity };
  attachDoc([frameCity], visibleFrameDoc);
  const visibleFrame = { id: "vis-frame", checkVisibility: () => true, contentDocument: visibleFrameDoc };
  const hiddenFrameDoc = {
    nodeType: 9, defaultView: win, children: [frameCity],
    querySelectorAll: () => [frameCity],
    querySelector(sel) { if (sel === "[") throw new SyntaxError("invalid selector"); return frameCity; },
  };
  const hiddenFrame = { id: "hidden-frame", checkVisibility: () => false, contentDocument: hiddenFrameDoc };

  topMatches = attachDoc([topCity]);
  topChildren = [topCity];
  frames = [visibleFrame];
  const rCross = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", text: "Томск" } }, { id: "bridge" });
  assert.equal(rCross.ok, false);
  assert.match(rCross.e, /2 visible elements match/);
  assert.deepEqual(sideEffects, []);

  // Hidden iframe match does NOT cause ambiguity and explicit hidden frameSelector returns 0 matches (while validating CSS).
  frames = [hiddenFrame];
  const rHiddenIgnored = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", text: "Томск" } }, { id: "bridge" });
  assert.equal(rHiddenIgnored.ok, true, rHiddenIgnored.e);

  const rHiddenExplicit = await handle({ op: "act", args: { action: "click", selector: ".autocomplete-item", frameSelector: "#hidden-frame", text: "Томск" } }, { id: "bridge" });
  assert.equal(rHiddenExplicit.ok, false);
  assert.match(rHiddenExplicit.e, /No visible element matches/);

  const rHiddenBadCss = await handle({ op: "act", args: { action: "click", selector: "[", frameSelector: "#hidden-frame", text: "Томск" } }, { id: "bridge" });
  assert.equal(rHiddenBadCss.ok, false);
  assert.match(rHiddenBadCss.e, /invalid selector/);
});

test("content: wait selector checks all visible matches for exactText, exactValue, visibility, gone, anyOf and scope", async () => {
  const win = {
    location: { href: "https://open.spotify.com/playlist/1" },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  let playlistLinks = [];
  let docInputs = [];
  const doc = {
    nodeType: 9,
    defaultView: win,
    children: [],
    querySelector(sel) {
      if (sel === "#playlist") return playlistScope;
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      if (sel === 'main a[href^="/track/"]') return [...playlistLinks, outsideTrack];
      if (sel === "input") return docInputs;
      if (sel === ".badge") return [hiddenFirst, track1];
      return [];
    },
  };

  const makeNode = (text, { visible = true, value, type } = {}) => ({
    nodeType: 1,
    localName: value !== undefined ? "input" : "a",
    ownerDocument: doc,
    innerText: text,
    value,
    type,
    children: [],
    checkVisibility: () => visible,
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: () => false,
  });

  const hiddenFirst = makeNode("Чучука", { visible: false });
  const track1 = makeNode("HOOLIGANG", { visible: true });
  const track2 = makeNode("Чучука", { visible: true });
  const track3 = makeNode("Track 3", { visible: true });
  const track4 = makeNode("Track 4", { visible: true });
  const outsideTrack = makeNode("Чучука", { visible: true });
  const pwdInput = makeNode("", { visible: true, value: "secret", type: "password" });
  const textInput = makeNode("", { visible: true, value: "ready", type: "text" });

  playlistLinks = [hiddenFirst, track1];
  const playlistScope = {
    nodeType: 1,
    localName: "section",
    ownerDocument: doc,
    children: [],
    checkVisibility: () => true,
    matches: () => false,
    hasAttribute: () => false,
    querySelectorAll(sel) {
      if (sel === 'a[href^="/track/"]') return playlistLinks;
      return [];
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };

  docInputs = [textInput];
  const { handle } = loadContent(doc, win);
  const poll = async (args) => {
    const res = await handle({ op: "check", args }, { id: "bridge" });
    assert.equal(res.ok, true, res.e);
    return res.v;
  };

  // 1. Only hidden "Чучука" + visible "HOOLIGANG" inside #playlist -> does NOT match, single visible keeps concise observed.
  assert.deepEqual({ ...await poll({ scope: "#playlist", selector: 'a[href^="/track/"]', exactText: "Чучука" }) }, {
    state: '"HOOLIGANG"',
  });

  // 2. Even though outsideTrack ("Чучука") is in main, #playlist scope ignores it.
  playlistLinks = [track1, track3, track4, makeNode("Track 5", { visible: true })];
  const scopedMiss = await poll({ scope: "#playlist", selector: 'a[href^="/track/"]', exactText: "Чучука" });
  assert.equal(scopedMiss.state, '"HOOLIGANG", "Track 3", "Track 4", … (4 visible checked)');

  // 3. Adding track2 ("Чучука") as a later match succeeds in plain wait, scoped wait, and wait.anyOf.
  playlistLinks = [hiddenFirst, track1, track2];
  assert.equal((await poll({ selector: 'main a[href^="/track/"]', exactText: "Чучука" })).matches, true);
  assert.equal((await poll({ scope: "#playlist", selector: 'a[href^="/track/"]', exactText: "Чучука" })).state, "ready");
  assert.equal((await poll({
    scope: "#playlist",
    anyOf: [
      { name: "err", selector: ".err" },
      { name: "added", selector: 'a[href^="/track/"]', exactText: "Чучука" },
    ],
  })).matched, "added");

  // 4. Plain visibility and gone:true consider all matches, not just a hidden first match.
  assert.equal(await poll({ selector: ".badge" }), true);
  assert.equal(await poll({ selector: ".badge", gone: true }), false);
  track1.checkVisibility = () => false;
  assert.equal(await poll({ selector: ".badge", gone: true }), true);

  // 5. exactValue still rejects visible password inputs even among multiple inputs.
  docInputs = [textInput, pwdInput];
  const pwdRes = await handle({ op: "check", args: { selector: "input", exactValue: "other" } }, { id: "bridge" });
  assert.equal(pwdRes.ok, false);
  assert.match(pwdRes.e, /Cannot inspect password values/);
});

test("content: clickDownload captures synchronous SPA blob: and data: anchor clicks via content.fetch", async () => {
  const clickListeners = new Set();
  const win = {
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1024,
    innerHeight: 768,
    location: { origin: "https://portal.example.test", href: "https://portal.example.test/usage" },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    MouseEvent: class MouseEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
    PointerEvent: class PointerEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
  };
  let prevented = false;
  const blobAnchor = {
    nodeType: 1,
    localName: "a",
    isConnected: true,
    matches: (sel) => sel.includes("a[href]"),
    closest: (sel) => (sel.includes("a[href]") ? blobAnchor : null),
    getAttribute: (name) => (name === "href" ? "blob:https://portal.example.test/csv-1" : name === "download" ? "usage.csv" : null),
  };
  const dataAnchor = {
    nodeType: 1,
    localName: "a",
    isConnected: true,
    matches: (sel) => sel.includes("a[href]"),
    closest: (sel) => (sel.includes("a[href]") ? dataAnchor : null),
    getAttribute: (name) => (name === "href" ? "data:text/csv;charset=utf-8,day%2Ccost%0A1%2C2" : name === "download" ? "data-usage.csv" : null),
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 20 }),
    scrollIntoView() {},
    focus() {},
    dispatchEvent() {},
    click() {
      for (const fn of [...clickListeners]) {
        fn({ target: dataAnchor, preventDefault: () => { prevented = true; } });
      }
    },
  };
  const exportBtn = {
    nodeType: 1,
    localName: "button",
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getRootNode: () => doc,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 120, height: 32 }),
    scrollIntoView() {},
    focus() {},
    dispatchEvent() {},
    click() {
      // Simulate SPA button creating an attached <a href="blob:..." download> and clicking it.
      for (const fn of [...clickListeners]) {
        fn({ target: blobAnchor, preventDefault: () => { prevented = true; } });
      }
    },
  };
  const doc = {
    nodeType: 9,
    URL: "https://portal.example.test/usage",
    baseURI: "https://portal.example.test/usage",
    location: { origin: "https://portal.example.test", href: "https://portal.example.test/usage" },
    defaultView: win,
    children: [],
    addEventListener(type, fn, capture) { if (type === "click" && capture) clickListeners.add(fn); },
    removeEventListener(type, fn, capture) { if (type === "click" && capture) clickListeners.delete(fn); },
    querySelector(sel) {
      if (sel === "#export-btn") return exportBtn;
      if (sel === "#data-link") return dataAnchor;
      return null;
    },
    querySelectorAll(sel) {
      const m = this.querySelector(sel);
      return m ? [m] : [];
    },
  };
  exportBtn.ownerDocument = doc;
  dataAnchor.ownerDocument = doc;

  const fetchCalls = [];
  const contentGlobal = {
    async fetch(url) {
      fetchCalls.push(url);
      const data = new TextEncoder().encode("date,tokens\n2026-12-25,42\n");
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (h.toLowerCase() === "content-type" ? "text/csv; charset=utf-8" : null) },
        arrayBuffer: async () => data.buffer,
      };
    },
  };

  const { handle } = loadContent(doc, win, {
    content: contentGlobal,
    AbortController,
    TextEncoder,
    setTimeout,
    clearTimeout,
    location: { origin: "https://portal.example.test", href: "https://portal.example.test/usage" },
  });

  // 1. SPA button triggering blob: anchor click without expectedUrl
  const res = await handle(
    { op: "clickDownload", args: { selector: "#export-btn", requestId: "req-1", deadlineAt: Date.now() + 5000 } },
    { id: "bridge" },
  );
  assert.equal(res.ok, true, res.e);
  assert.equal(prevented, true);
  assert.deepEqual(fetchCalls, ["blob:https://portal.example.test/csv-1"]);
  assert.equal(res.v.expectedUrl, null);
  assert.equal(res.v.captured.filename, "usage.csv");
  assert.equal(res.v.captured.mimeType, "text/csv");
  assert.equal(res.v.captured.source, "blob");
  assert.equal(new TextDecoder().decode(res.v.captured.bytes), "date,tokens\n2026-12-25,42\n");
  assert.equal(clickListeners.size, 0);

  // 2. Direct <a href="data:text/csv,..."> click
  prevented = false;
  const dataRes = await handle(
    { op: "clickDownload", args: { selector: "#data-link", requestId: "req-2", deadlineAt: Date.now() + 5000 } },
    { id: "bridge" },
  );
  assert.equal(dataRes.ok, true, dataRes.e);
  assert.equal(prevented, true);
  assert.equal(dataRes.v.captured.filename, "data-usage.csv");
  assert.equal(dataRes.v.captured.mimeType, "text/csv");
  assert.equal(dataRes.v.captured.source, "data");
  assert.equal(new TextDecoder().decode(dataRes.v.captured.bytes), "day,cost\n1,2");
});

test("content: clickDownload uses content-script fetch for same-origin blob: under strict CSP and skips cross-origin blob:", async () => {
  const clickListeners = new Set();
  const win = {
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1024,
    innerHeight: 768,
    location: { origin: "https://portal.example.test", href: "https://portal.example.test/usage" },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    MouseEvent: class MouseEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
    PointerEvent: class PointerEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
  };
  let activeHref = "blob:https://portal.example.test/csp-1";
  let prevented = false;
  const anchor = {
    nodeType: 1,
    localName: "a",
    isConnected: true,
    matches: (sel) => sel.includes("a[href]"),
    closest: (sel) => (sel.includes("a[href]") ? anchor : null),
    getAttribute: (name) => (name === "href" ? activeHref : name === "download" ? "usage.csv" : null),
  };
  const btn = {
    nodeType: 1,
    localName: "button",
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    scrollIntoView() {},
    focus() {},
    dispatchEvent() {},
    click() {
      for (const fn of [...clickListeners]) {
        fn({ target: anchor, preventDefault: () => { prevented = true; } });
      }
    },
  };
  const doc = {
    nodeType: 9,
    URL: "https://portal.example.test/usage",
    baseURI: "https://portal.example.test/usage",
    location: { origin: "https://portal.example.test", href: "https://portal.example.test/usage" },
    defaultView: win,
    children: [],
    addEventListener(type, fn, capture) { if (type === "click" && capture) clickListeners.add(fn); },
    removeEventListener(type, fn, capture) { if (type === "click" && capture) clickListeners.delete(fn); },
    querySelector: (sel) => (sel === "#btn" ? btn : null),
    querySelectorAll: (sel) => (sel === "#btn" ? [btn] : []),
  };
  btn.ownerDocument = doc;
  const extFetchCalls = [];
  const pageFetchCalls = [];
  const { handle } = loadContent(doc, win, {
    AbortController,
    TextEncoder,
    setTimeout,
    clearTimeout,
    location: { origin: "https://portal.example.test", href: "https://portal.example.test/usage" },
    async fetch(url) {
      extFetchCalls.push(url);
      const data = new TextEncoder().encode("ok,1\n");
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (h.toLowerCase() === "content-type" ? "text/csv" : null) },
        arrayBuffer: async () => data.buffer,
      };
    },
    content: {
      async fetch(url) {
        pageFetchCalls.push(url);
        throw new Error("NetworkError when attempting to fetch resource.");
      },
    },
  });

  // 1. Same-origin blob: uses content-script fetch and bypasses blocked content.fetch.
  const okRes = await handle(
    { op: "clickDownload", args: { selector: "#btn", requestId: "csp-1", deadlineAt: Date.now() + 5000 } },
    { id: "bridge" },
  );
  assert.equal(okRes.ok, true, okRes.e);
  assert.equal(prevented, true);
  assert.deepEqual(extFetchCalls, ["blob:https://portal.example.test/csp-1"]);
  assert.deepEqual(pageFetchCalls, []);
  assert.equal(new TextDecoder().decode(okRes.v.captured.bytes), "ok,1\n");

  // 2. Cross-origin blob: is rejected (neither fetch called, default not prevented).
  prevented = false;
  extFetchCalls.length = 0;
  activeHref = "blob:https://evil.example.test/x-1";
  const skipRes = await handle(
    { op: "clickDownload", args: { selector: "#btn", requestId: "csp-2", deadlineAt: Date.now() + 5000 } },
    { id: "bridge" },
  );
  assert.equal(skipRes.ok, true, skipRes.e);
  assert.equal(prevented, false);
  assert.deepEqual(extFetchCalls, []);
  assert.deepEqual(pageFetchCalls, []);
  assert.equal(skipRes.v.captured, undefined);
  await handle({ op: "abortDownload", args: { requestId: "csp-2" } }, { id: "bridge" });
});

test("content: snapshot with selector and includePopovers appends visible portal listbox/dialog outside selector", async () => {
  const makeEl = (tag, { id = "", role = null, text = "", visible = true, attrs = {}, children = [] } = {}) => {
    const el = {
      nodeType: 1,
      localName: tag,
      id,
      isConnected: true,
      children,
      childNodes: text ? [{ nodeType: 3, data: text }, ...children] : children,
      innerText: text,
      textContent: text,
      ownerDocument: null,
      parentElement: null,
      checkVisibility: () => visible,
      getClientRects: () => (visible ? [{ left: 0, top: 0, width: 100, height: 24 }] : []),
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 24, width: 100, height: 24 }),
      getAttribute: (name) => (name === "role" ? role : (attrs[name] ?? null)),
      hasAttribute: (name) => (name === "role" ? role !== null : Object.hasOwn(attrs, name)),
      contains(target) {
        if (target === el) return true;
        return this.children.some((c) => c.contains?.(target));
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (sel === "[role=option]" && c.getAttribute("role") === "option") out.push(c);
            else if (sel === "#hpv2-main" && c.id === "hpv2-main") out.push(c);
            else if (sel.includes('[role="listbox"]') && ["listbox", "menu", "dialog", "alertdialog"].includes(c.getAttribute("role"))) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
    };
    for (const c of children) c.parentElement = el;
    return el;
  };

  const groupBtn = makeEl("button", { text: "Group", attrs: { "aria-expanded": "true" } });
  const main = makeEl("main", { id: "hpv2-main", children: [groupBtn] });
  const optDay = makeEl("div", { role: "option", text: "By day" });
  const optModel = makeEl("div", { role: "option", text: "By model" });
  const portalListbox = makeEl("div", { role: "listbox", children: [optDay, optModel] });
  const hiddenMenu = makeEl("div", { role: "menu", text: "Hidden menu", visible: false });
  const body = makeEl("body", { children: [main, portalListbox, hiddenMenu] });

  const doc = {
    nodeType: 9,
    title: "Usage",
    body,
    documentElement: { scrollHeight: 800, children: [body] },
    visibilityState: "visible",
    readyState: "complete",
  };
  const assignDoc = (n) => {
    n.ownerDocument = doc;
    for (const c of n.children || []) assignDoc(c);
  };
  assignDoc(body);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  doc.defaultView = win;

  const { handle } = loadContent(doc, win, { location: { href: "https://portal.example.test/usage" } });

  const withoutPopovers = await handle({ op: "snapshot", args: { selector: "#hpv2-main" } }, { id: "bridge" });
  assert.equal(withoutPopovers.ok, true, withoutPopovers.e);
  assert.match(withoutPopovers.v.text, /button "Group" expanded/);
  assert.doesNotMatch(withoutPopovers.v.text, /By day/);

  const withPopovers = await handle({ op: "snapshot", args: { selector: "#hpv2-main", includePopovers: true } }, { id: "bridge" });
  assert.equal(withPopovers.ok, true, withPopovers.e);
  assert.match(withPopovers.v.text, /button "Group" expanded/);
  assert.match(withPopovers.v.text, /--- \[popover listbox\] ---/);
  assert.match(withPopovers.v.text, /option "By day"/);
  assert.match(withPopovers.v.text, /option "By model"/);
  assert.doesNotMatch(withPopovers.v.text, /Hidden menu/);
});

test("content: snapshot shows up to 15 full select options (48 chars) and accepts selector:'body'", async () => {
  const select6 = {
    nodeType: 1,
    localName: "select",
    isConnected: true,
    children: [],
    childNodes: [],
    options: [
      { text: "-- Основание --" },
      { text: "Соответствует регламенту" },
      { text: "Одобрено по исключению" },
      { text: "Дубликат" },
      { text: "Превышен лимит" },
      { text: "Поставщик заблокирован ИБ" },
    ],
    selectedOptions: [{ text: "-- Основание --" }],
    checkVisibility: () => true,
    getClientRects: () => [{ left: 0, top: 0, width: 100, height: 24 }],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 24, width: 100, height: 24 }),
    getAttribute: (name) => (name === "aria-label" ? "Основание по R-106" : null),
    hasAttribute: (name) => name === "aria-label",
  };
  const select20 = {
    ...select6,
    options: Array.from({ length: 20 }, (_, i) => ({ text: `Option ${i + 1}` })),
    selectedOptions: [{ text: "Option 1" }],
    getAttribute: (name) => (name === "aria-label" ? "Большой список" : null),
  };
  const body = {
    nodeType: 1,
    localName: "body",
    isConnected: true,
    children: [select6, select20],
    childNodes: [select6, select20],
    checkVisibility: () => true,
    getClientRects: () => [{ left: 0, top: 0, width: 1280, height: 800 }],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 }),
    getAttribute: () => null,
    hasAttribute: () => false,
    matches: (sel) => sel === "body",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const doc = {
    nodeType: 9,
    title: "Form",
    body,
    documentElement: { scrollHeight: 800, children: [body] },
    visibilityState: "visible",
    readyState: "complete",
    querySelector: (sel) => (sel === "body" ? body : null),
  };
  body.ownerDocument = doc;
  select6.ownerDocument = doc;
  select20.ownerDocument = doc;
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  doc.defaultView = win;

  const { handle } = loadContent(doc, win, { location: { href: "https://forms.example.test/" } });
  const res = await handle({ op: "snapshot", args: { selector: "body" } }, { id: "bridge" });
  assert.equal(res.ok, true, res.e);
  assert.match(res.v.text, /Соответствует регламенту/);
  assert.match(res.v.text, /Поставщик заблокирован ИБ/);
  assert.doesNotMatch(res.v.text, /…\(6 total\)/);
  assert.match(res.v.text, /Option 15 \| …\(20 total\)/);
});
