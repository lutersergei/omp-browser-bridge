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

test("content: scroll finds a nested list in a fixed main but never switches away at a boundary", () => {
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
    node.scrollBy = ({ top }) => { node.scrollTop = Math.min(node.scrollHeight - node.clientHeight, node.scrollTop + top); };
  }
  const { act } = loadContent(doc, win);
  const scroll = { action: "scroll", value: "100" };
  assert.match(act(scroll), /nested \[1\] scrollY=100 of 800/);
  assert.match(act({ ...scroll, selector: "main" }), /nested \[1\] scrollY=200/);
  assert.equal(page.scrollTop, 0);
  page.scrollHeight = 600;
  page.scrollTop = 200;
  assert.match(act(scroll), /^scrollY=200 of 600/);
  assert.equal(list.scrollTop, 200);
});

test("content: auto-scroll reaches a shadow list, but explicit overflow:hidden scrolls its own box", () => {
  const win = { innerHeight: 500, innerWidth: 800, getComputedStyle: node => ({ overflowY: node.overflow }) };
  const doc = { defaultView: win, scrollingElement: { scrollHeight: 500 }, elementFromPoint: () => null };
  function box(overflow) {
    return {
      ownerDocument: doc, scrollTop: 0, clientHeight: 200, scrollHeight: 800, offsetWidth: 100,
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
  const { act } = loadContent(doc, win);
  act({ action: "scroll", value: "80" });
  assert.deepEqual([main.scrollTop, list.scrollTop], [0, 80]);
  act({ action: "scroll", selector: "main", value: "123" });
  assert.deepEqual([main.scrollTop, list.scrollTop], [123, 80]);
});

test("content: scroll fallback ranks the visible area inside both ordinary and shadow clip ancestors", () => {
  const win = { innerHeight: 500, innerWidth: 800, getComputedStyle: el => ({ ...el.css }) };
  const doc = {
    defaultView: win, scrollingElement: { scrollHeight: 500 }, elementFromPoint: () => null,
  };
  function box([left, top, right, bottom], css, ...children) {
    const el = {
      ownerDocument: doc, css, children, offsetWidth: right - left, clientWidth: right - left,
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
  const { act } = loadContent(doc, win);
  const scroll = { action: "scroll", value: "80" };

  act(scroll);
  assert.deepEqual([fullyClipped.scrollTop, partlyClipped.scrollTop, visible.scrollTop], [0, 0, 80]);
  main.children.pop();
  act(scroll);
  assert.deepEqual([fullyClipped.scrollTop, partlyClipped.scrollTop], [0, 80]);
  act({ ...scroll, selector: "#fully-clipped" });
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
  const { handle } = loadContent(document, window, { PointerEvent });
  const download = () => handle({
    op: "clickDownload", args: { selector: "#download", deadlineAt: Number.MAX_SAFE_INTEGER },
  }, { id: "bridge" });
  const linked = await download();
  assert.equal(linked.ok, true, linked.e);
  assert.equal(linked.v.documentUrl, document.URL);
  assert.equal(linked.v.expectedUrl, "https://example.test/files/report?last=1");
  assert.equal(clicks, 1);

  href = null;
  assert.match((await download()).e, /Provide expectedUrl/);
  assert.equal(clicks, 1);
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
