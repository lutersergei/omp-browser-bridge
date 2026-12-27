// Injected on demand into the tab's content-script (isolated) world. Idempotent per document.
(() => {
  if (typeof window.__omp?.snapshot === "function") return;

  const SKIP = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "svg", "canvas", "video", "audio", "object", "embed"]);
  const BLOCK = new Set([
    "address", "article", "aside", "blockquote", "dd", "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption",
    "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre",
    "section", "table", "tbody", "thead", "tfoot", "tr", "ul", "caption", "legend", "menu",
  ]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
    "combobox", "listbox", "textbox", "searchbox", "slider", "spinbutton", "treeitem", "file",
  ]);
  const VALUE_ROLES = new Set(["textbox", "searchbox", "spinbutton", "slider", "combobox"]);

  // Refs stay stable for the life of the document; strong refs keep Xray wrapper identity stable.
  const idOf = new WeakMap();
  const byId = new Map();
  let nextId = 1;
  const documentIds = new WeakMap();

  function documentIdentity(doc) {
    let identity = documentIds.get(doc);
    if (identity === undefined) {
      identity = crypto.getRandomValues(new BigUint64Array(1))[0];
      documentIds.set(doc, identity);
    }
    return identity;
  }

  function refOf(el) {
    let id = idOf.get(el);
    if (!id) {
      id = nextId++;
      idOf.set(el, id);
      byId.set(id, el);
    }
    return id;
  }

  // Elements from a destroyed iframe document become dead wrappers whose properties throw; drop them instead of failing.
  function alive(el) {
    try {
      return el.isConnected;
    } catch {
      return false;
    }
  }

  function pruneRefs() {
    for (const [id, el] of byId) if (!alive(el)) byId.delete(id);
  }

  function escapeRefMarkers(s) {
    return (s || "").replace(/\[(\d+)\]/g, "\\[$1]");
  }

  function clean(s, max = 80) {
    s = (s || "").replace(/\s+/g, " ").trim();
    s = escapeRefMarkers(s);
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function shortUrl(href) {
    try {
      const u = new URL(href, location.href);
      const s = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
      return clean(s, 100);
    } catch {
      return clean(href, 100);
    }
  }

  function style(el) {
    const win = el.ownerDocument.defaultView || window;
    return win.getComputedStyle(el);
  }

  const composedParent = el => el.assignedSlot || el.parentElement || el.getRootNode?.().host;

  function visible(el) {
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  // A display:contents element has no box for checkVisibility, but it can render text and children.
  function contentsVisibility(el) {
    if (!el.checkVisibility) return null;
    const css = style(el);
    if (css.display !== "contents") return null;
    for (let parent = composedParent(el); parent; parent = composedParent(parent)) {
      const ancestor = style(parent);
      if (ancestor.display === "none" || (ancestor.display !== "contents" &&
          (ancestor.opacity === "0" || ancestor.contentVisibility === "hidden"))) return null;
    }
    return css.visibility !== "hidden" && css.visibility !== "collapse";
  }

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().split(/\s+/)[0];
    switch (el.localName) {
      case "a":
        return el.hasAttribute("href") ? "link" : null;
      case "button":
      case "summary":
        return "button";
      case "select":
        return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "textarea":
        return "textbox";
      case "input": {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "hidden") return null;
        const map = {
          checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton", search: "searchbox",
          button: "button", submit: "button", reset: "button", image: "button", file: "file",
        };
        return map[t] || "textbox";
      }
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "textbox";
    return null;
  }

  const CONTAINER_TAGS = new Set(["div", "section", "article", "main", "aside", "header", "footer", "nav", "form", "fieldset"]);

  function isInteractive(el) {
    const role = roleOf(el);
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    const ti = el.getAttribute("tabindex");
    if (ti !== null && Number(ti) >= 0 && el.localName !== "body") {
      if (CONTAINER_TAGS.has(el.localName)) {
        return !el.querySelector("a[href], button, input, select, textarea, iframe, frame, [role='button'], [role='link']");
      }
      return true;
    }
    if (el.hasAttribute("onclick")) {
      // Suppress anonymous zero-content click targets (trackers, empty layout spacers)
      if (nameOf(el)) return true;
      if (el.innerText?.trim()) return true;
      if (el.querySelector?.("img[alt], svg")) return true;
      return false;
    }
    return false;
  }

  function nameOf(el, role) {
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return aria;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const root = el.getRootNode?.() ?? el.ownerDocument;
      const t = labelledBy.split(/\s+/).map((id) => root.getElementById(id)?.textContent || "").join(" ");
      if (t.trim()) return t;
    }
    if (el.labels?.length) {
      const t = [...el.labels].map((l) => l.innerText).join(" ");
      if (t.trim()) return t;
    }
    if (el.localName === "input") {
      if (["submit", "button", "reset"].includes(el.type)) return el.value;
      if (el.type === "image") return el.alt;
    }
    if (role !== "menu" && el.localName !== "select" && !el.isContentEditable) {
      const t = el.innerText;
      if (t?.trim()) return t;
    }
    const img = el.querySelector?.("img[alt]");
    if (img?.alt.trim()) return img.alt;
    return el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("name") || "";
  }

  function describe(el, includeValue = true) {
    const role = roleOf(el) || "clickable";
    const parts = [`[${refOf(el)}] ${role}`];
    const name = clean(nameOf(el, role));
    if (name) parts.push(JSON.stringify(name));
    if (role === "link") {
      const rawHref = (el.getAttribute("href") || "").trim();
      if (rawHref && !rawHref.startsWith("javascript:") && rawHref !== "#" && rawHref !== "#!") {
        const targetUrl = shortUrl(typeof el.href === "string" ? el.href : rawHref);
        // Suppress redundant target URL if the link's label is identical or trivial match
        if (targetUrl && name?.toLowerCase() !== targetUrl.toLowerCase() && name !== rawHref) {
          parts.push(`→ ${targetUrl}`);
        }
      }
    }
    if (el.localName === "select") {
      const selected = [...el.selectedOptions].map((o) => clean(o.text, 48));
      parts.push(`= ${JSON.stringify(selected.join(", "))}`);
      const totalOpts = el.options.length;
      const opts = [...el.options].slice(0, 15).map((o) => clean(o.text, 48));
      parts.push(`options: ${opts.join(" | ")}${totalOpts > 15 ? ` | …(${totalOpts} total)` : ""}`);
    } else if (includeValue && VALUE_ROLES.has(role)) {
      if (el.isContentEditable) {
        const v = clean(el.innerText, 200);
        if (v) parts.push(`= ${JSON.stringify(v)}`);
      } else if ("value" in el) {
        const v = el.type === "password" ? "•".repeat(Math.min(el.value.length, 8)) : clean(String(el.value), 200);
        if (v) parts.push(`= ${JSON.stringify(v)}`);
        else if (el.placeholder && el.placeholder !== name) parts.push(`placeholder=${JSON.stringify(clean(el.placeholder, 60))}`);
      }
      if (el.type && el.type !== "text" && role === "textbox" && el.localName === "input") parts.push(`type=${el.type}`);
    }
    if (role === "checkbox" || role === "radio" || role === "switch") {
      const checked = "checked" in el ? el.checked : el.getAttribute("aria-checked") === "true";
      parts.push(checked ? "checked" : "unchecked");
    }
    const expanded = el.getAttribute("aria-expanded");
    if (expanded) {
      parts.push(expanded === "true" ? "expanded" : "collapsed");
    } else if (el.localName === "summary" && el.parentElement?.localName === "details") {
      parts.push(el.parentElement.open ? "expanded" : "collapsed");
    }
    if (el.getAttribute("aria-selected") === "true") parts.push("selected");
    if (el.getAttribute("aria-pressed") === "true") parts.push("pressed");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") parts.push("disabled");
    return parts.join(" ");
  }

  const isOverlay = node => node.hasAttribute?.("data-omp-agent-overlay");

  function querySelectorDeep(root, selector) {
    if (!root || isOverlay(root)) return null;

    function firstMatch(scope) {
      // Invalid CSS must fail, not satisfy a wait for a missing element.
      const found = scope.querySelector(selector);
      if (!found || !isOverlay(found)) return found;
      // Only scan all matches when the cursor masks a real page element.
      for (const el of scope.querySelectorAll(selector)) {
        if (!isOverlay(el)) return el;
      }
      return null;
    }

    const found = firstMatch(root);
    if (found) return found;

    function search(node) {
      if (isOverlay(node)) return null;
      const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
      if (shadow) {
        const match = firstMatch(shadow);
        if (match) return match;
        for (const child of shadow.children) {
          const res = search(child);
          if (res) return res;
        }
      }
      for (const child of node.children) {
        const res = search(child);
        if (res) return res;
      }
      return null;
    }

    if (root.nodeType === 9 || root.nodeType === 11) {
      for (const child of root.children) {
        const res = search(child);
        if (res) return res;
      }
      return null;
    }
    return search(root);
  }

  function forEachSelectorDeep(root, selector, visit) {
    if (!root || isOverlay(root)) return false;

    function visitMatches(scope) {
      // Invalid CSS must fail even when no elements match.
      if (typeof scope.querySelectorAll === "function") {
        const list = scope.querySelectorAll(selector);
        if (list.length > 0) {
          for (const el of list) {
            if (!isOverlay(el) && visit(el) === true) return true;
          }
          return false;
        }
      }
      if (typeof scope.querySelector === "function") {
        const first = scope.querySelector(selector);
        if (first && !isOverlay(first) && visit(first) === true) return true;
      }
      return false;
    }

    if (visitMatches(root)) return true;

    function walk(node) {
      if (isOverlay(node)) return false;
      const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
      if (shadow) {
        if (visitMatches(shadow)) return true;
        for (const child of shadow.children || []) {
          if (walk(child)) return true;
        }
      }
      for (const child of node.children || []) {
        if (walk(child)) return true;
      }
      return false;
    }

    if (root.nodeType === 9 || root.nodeType === 11) {
      for (const child of root.children || []) {
        if (walk(child)) return true;
      }
      return false;
    }
    return walk(root);
  }

  function frameVisible(frame) {
    if (typeof frame.checkVisibility === "function" || typeof frame.getClientRects === "function" || frame.offsetWidth !== undefined || frame.offsetHeight !== undefined) {
      return visible(frame);
    }
    return true;
  }

  function normalizeText(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
  }

  function elementText(el) {
    return normalizeText(el.innerText ?? el.textContent ?? "");
  }

  function previewText(value, limit = 80) {
    return JSON.stringify(value.length > limit ? `${value.slice(0, limit - 1)}…` : value);
  }

  function textContentDeep(root, renderedOnly = false) {
    if (!root) return "";
    let text = renderedOnly ? (root.innerText ?? root.textContent ?? "") : (root.innerText || root.textContent || "");
    function walkShadows(node) {
      if (isOverlay(node)) return;
      const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
      if (shadow) {
        if (renderedOnly) {
          for (const child of shadow.children) {
            if (visible(child) || contentsVisibility(child)) text += " " + (child.innerText ?? child.textContent ?? "");
          }
        } else text += " " + (shadow.innerText || shadow.textContent || "");
        for (const child of shadow.children) walkShadows(child);
      }
      for (const child of node.children) walkShadows(child);
    }
    if (root.nodeType === 9 || root.nodeType === 11) {
      for (const child of root.children) walkShadows(child);
    } else if (root.nodeType === 1) {
      walkShadows(root);
    }
    return text;
  }

  function snapshot({ mode = "page", scope = "page", selector, frameSelector, maxChars = 10000, offset = 0, allowMissing = false, includePopovers = false } = {}) {
    let root = document.body || document.documentElement;
    if (frameSelector) {
      const frame = document.querySelector(frameSelector);
      if (!frame) throw new Error(`No frame matches frameSelector ${frameSelector}`);
      let doc;
      try {
        doc = frame.contentDocument;
      } catch {
        doc = null;
      }
      if (!doc) {
        throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
      }
      root = doc.body || doc.documentElement;
      if (!root) throw new Error(`Frame document is not ready for ${frameSelector}`);
    }
    if (selector) {
      const matchedSelf = typeof root.matches === "function" && !isOverlay(root) && root.matches(selector);
      if (!matchedSelf) {
        root = querySelectorDeep(root, selector) || (root.ownerDocument ? querySelectorDeep(root.ownerDocument, selector) : null);
      }
      if (!root) {
        if (allowMissing) return { missing: true };
        throw new Error(`No element matches selector ${selector}`);
      }
    }
    pruneRefs();

    let identity = documentIdentity(root.ownerDocument || document);
    const onlyRefs = mode === "interactive";
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const lines = [];
    let cur = "";
    let refs = 0;
    const flush = () => {
      const t = cur.replace(/\s+/g, " ").trim();
      if (t) lines.push(t);
      cur = "";
    };
    const outOfView = (el) => {
      if (scope !== "viewport" || el.ownerDocument !== document) return false;
      const rects = el.getClientRects();
      if (!rects.length) return false;
      const r = el.getBoundingClientRect();
      return r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw;
    };

    const walkChildren = (node, includeText = true) => {
      const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
      let kids = shadow ? shadow.childNodes : node.childNodes;
      if (!shadow && node.localName === "slot") {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length) kids = assigned;
      }
      for (const kid of kids) if (includeText || kid.nodeType !== 3) walk(kid);
    };

    const walk = (node) => {
      if (node.nodeType === 3) {
        if (!onlyRefs) cur += escapeRefMarkers(node.data);
        return;
      }
      if (node.nodeType === 11) return walkChildren(node);
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = el.localName;
      if (SKIP.has(tag) || isOverlay(el) || el.getAttribute("aria-hidden") === "true") return;
      if (el.inert || el.hasAttribute("inert")) return;
      if (!visible(el)) {
        const contents = contentsVisibility(el);
        if (contents === null) return;
        // A child can override inherited visibility even when its boxless parent is hidden.
        if (!contents) return walkChildren(el, false);
      }
      if (outOfView(el)) return;

      if (tag === "iframe" || tag === "frame") {
        let doc = null;
        try {
          doc = el.contentDocument;
        } catch {}
        // Fold document identities in walk order so a frame reload changes this fixed-size ID.
        if (doc) identity = BigInt.asUintN(64, (identity ^ documentIdentity(doc)) * 1099511628211n);
        flush();
        const frameBody = doc?.body || doc?.documentElement;
        if (frameBody) {
          const frameLabel = el.id ? `#${el.id}` : (el.name ? `[name="${el.name}"]` : shortUrl(el.src || ""));
          if (!onlyRefs) lines.push(`--- [frame ${frameLabel}] ---`);
          walk(frameBody);
          if (!onlyRefs) lines.push(`--- [end frame ${frameLabel}] ---`);
        } else {
          lines.push(`[iframe ${shortUrl(el.src)}]`);
        }
        flush();
        return;
      }
      if (isInteractive(el)) {
        refs++;
        // A scoped read needs the editor's blocks, not a second, clipped copy of their text.
        const expandEditor = !onlyRefs && selector && el.isContentEditable && !el.parentElement?.isContentEditable;
        if (onlyRefs) lines.push(describe(el));
        else cur += ` ${describe(el, !expandEditor)} `;
        // A focusable menu is still a container: its items need their own action refs.
        const role = roleOf(el);
        if (expandEditor || role === "menu" || (role === "listbox" && el.localName !== "select" && el.querySelector("[role=option]"))) {
          flush();
          walkChildren(el);
          flush();
        }
        return;
      }
      if (tag === "img") {
        if (!onlyRefs && el.alt?.trim()) cur += ` [img ${JSON.stringify(clean(el.alt, 60))}] `;
        return;
      }
      if (tag === "br") return flush();

      const block = BLOCK.has(tag);
      if (block) flush();
      if (!onlyRefs) {
        if (/^h[1-6]$/.test(tag)) cur += `${"#".repeat(Number(tag[1]))} `;
        else if (tag === "li") cur += "- ";
        else if (tag === "td" || tag === "th") cur += " | ";
      }
      // A label's text is already the name of its control; skip it to avoid printing it twice.
      if (tag === "label" && el.control && !onlyRefs) {
        for (const kid of el.childNodes) if (kid.nodeType === 1) walk(kid);
      } else walkChildren(el);
      if (block) flush();
    };

    walk(root);
    flush();
    if (includePopovers && selector) {
      const doc = root.ownerDocument || document;
      const body = doc.body || doc.documentElement;
      if (body && body !== root) {
        const popoverSelectors = [
          '[role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]',
          '[popover]:popover-open',
        ];
        const found = [];
        const seen = new Set();
        const isAllowedPopover = (el) => {
          if (seen.has(el) || el === root || root.contains?.(el) || el.contains?.(root)) return false;
          if (isOverlay(el) || el.getAttribute("aria-hidden") === "true" || el.inert || el.hasAttribute("inert")) return false;
          if (!visible(el) && contentsVisibility(el) !== true) return false;
          for (let anc = composedParent(el); anc; anc = composedParent(anc)) {
            if (anc.inert || anc.hasAttribute?.("inert") || anc.getAttribute?.("aria-hidden") === "true") return false;
          }
          return true;
        };
        for (const sel of popoverSelectors) {
          try {
            forEachSelectorDeep(body, sel, (el) => {
              if (isAllowedPopover(el)) {
                seen.add(el);
                found.push(el);
              }
              return false;
            });
          } catch {}
        }
        // Keep only outermost portals so nested controls (e.g. a listbox inside a dialog) are not walked twice.
        const topPortals = found.filter((el) => !found.some((other) => other !== el && other.contains?.(el)));
        for (const portal of topPortals) {
          if (!onlyRefs) {
            const label = roleOf(portal) || portal.localName;
            lines.push(`--- [popover ${label}] ---`);
          }
          walk(portal);
          flush();
        }
      }
    }
    const full = lines.join("\n").replace(/\n{3,}/g, "\n\n");
    const text = full.slice(offset, offset + maxChars);
    return {
      title: (document.title || "").replace(/[\r\n]+/g, " ").trim(),
      url: location.href,
      documentId: identity.toString(16),
      text,
      offset,
      total: full.length,
      nextOffset: offset + maxChars < full.length ? offset + maxChars : null,
      refs,
      visibilityState: document.visibilityState === "visible" ? undefined : document.visibilityState,
      readyState: document.readyState === "complete" ? undefined : document.readyState,
      scroll: { y: Math.round(window.scrollY), height: document.documentElement.scrollHeight, viewport: vh },
    };
  }

  // Restrict roleOf checks to explicit roles and elements with an implicit role.
  const roleCandidates = "[role],a[href],button,summary,select,textarea,input,[contenteditable],[onclick],[tabindex]";

  function roleDocuments() {
    const roots = [document];
    // Snapshot also visits nested frames, including those inside shadow roots.
    for (const root of roots) {
      forEachSelectorDeep(root, "iframe, frame", frame => {
        if (!frameVisible(frame)) return;
        let doc;
        try { doc = frame.contentDocument; } catch { return; }
        if (doc) roots.push(doc);
      });
    }
    return roots;
  }

  function roleTarget(el, role) {
    const actual = roleOf(el);
    if (actual !== role && !(role === "clickable" && !actual && isInteractive(el))) return false;
    if (!visible(el)) return false;
    for (let node = el; node; node = composedParent(node)) {
      if (node.inert || node.hasAttribute("inert") || node.getAttribute("aria-hidden") === "true") return false;
    }
    return true;
  }

  function resolve({ ref, selector, frameSelector, text, exactText, role, name, exactName } = {}) {
    if (ref !== undefined && ref !== null) {
      const el = byId.get(Number(ref));
      if (!el || !alive(el)) {
        byId.delete(Number(ref));
        throw new Error(`Ref [${ref}] is stale or unknown; take a new snapshot`);
      }
      return el;
    }
    if (role) selector = roleCandidates;
    if (selector) {
      if (role || text !== undefined || exactText !== undefined) {
        const exact = exactText !== undefined || exactName !== undefined;
        const filterLabel = role ? (exact ? "exactName" : "name") : (exact ? "exactText" : "text");
        const wanted = normalizeText(exactName ?? name ?? exactText ?? text);
        if (!wanted) throw new Error(`${filterLabel} must be a non-empty string`);
        const roots = role && !frameSelector ? roleDocuments() : [];
        if (frameSelector) {
          const frame = document.querySelector(frameSelector);
          if (!frame) throw new Error(`No frame matches frameSelector ${frameSelector}`);
          let doc;
          try {
            doc = frame.contentDocument;
          } catch {
            doc = null;
          }
          if (!doc) throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
          if (visible(frame)) roots.push(doc);
          // Validate selector syntax even when the target frame is currently hidden.
          else doc.querySelector(selector);
        } else if (!role) {
          roots.push(document);
          for (const frame of document.querySelectorAll("iframe, frame")) {
            let doc;
            try {
              doc = frame.contentDocument;
            } catch {
              doc = null;
            }
            if (doc && visible(frame)) roots.push(doc);
          }
        }
        let firstMatch = null;
        let count = 0;
        const previews = [];
        for (const r of roots) {
          forEachSelectorDeep(r, selector, (el) => {
            if (role ? !roleTarget(el, role) : !visible(el)) return;
            const actual = role ? normalizeText(nameOf(el, role)) : elementText(el);
            const hit = exact ? actual === wanted : actual.includes(wanted);
            if (!hit) return;
            count++;
            if (!firstMatch) firstMatch = el;
            if (previews.length < 3) previews.push(previewText(actual));
          });
        }
        const target = role ? `role ${JSON.stringify(role)}` : JSON.stringify(selector);
        if (count === 0) {
          throw new Error(`No visible element matches ${target} with ${filterLabel} ${JSON.stringify(wanted)}`);
        }
        if (count > 1) {
          const more = count > previews.length ? ", …" : "";
          const hint = role ? "Use a unique exactName or snapshot ref." : exact ? "Narrow the selector." : "Narrow the selector or use exactText.";
          throw new Error(`${count} visible elements match ${target} with ${filterLabel} ${JSON.stringify(wanted)}: ${previews.join(", ")}${more}. ${hint}`);
        }
        return firstMatch;
      }
      let root = document;
      if (frameSelector) {
        const frame = document.querySelector(frameSelector);
        if (!frame) throw new Error(`No frame matches frameSelector ${frameSelector}`);
        try {
          root = frame.contentDocument || root;
          if (!frame.contentDocument) throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
        } catch {
          throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
        }
      }
      let el = querySelectorDeep(root, selector);
      if (!el && !frameSelector) {
        for (const frame of document.querySelectorAll("iframe, frame")) {
          try {
            const doc = frame.contentDocument;
            if (doc) {
              el = querySelectorDeep(doc, selector);
              if (el) break;
            }
          } catch {}
        }
      }
      if (!el) throw new Error(`No element matches selector ${selector}`);
      return el;
    }
    return null;
  }

  function eventCtor(el, name) {
    return el?.ownerDocument?.defaultView?.[name] || window[name] || globalThis[name];
  }

  function offsetIn(size, offset) {
    // At 100%, stay inside the far edge even on a subpixel-sized element.
    return offset === 1 ? size - Math.min(1, size / 2) : size * offset;
  }

  function offsetPoint(el, offsetX, offsetY) {
    const r = el.getBoundingClientRect();
    const dx = offsetIn(r.width, offsetX);
    const dy = offsetIn(r.height, offsetY);
    return { clientX: r.left + dx, clientY: r.top + dy, dx, dy };
  }

  function mouse(el, type, extra = {}, point) {
    const r = point ? null : el.getBoundingClientRect();
    const win = el.ownerDocument.defaultView || window;
    const init = {
      bubbles: !type.endsWith("enter"),
      cancelable: true,
      composed: true,
      view: win,
      clientX: point ? point.clientX : r.left + r.width / 2,
      clientY: point ? point.clientY : r.top + r.height / 2,
      button: 0,
      ...extra,
    };
    const isClick = type === "click";
    const isPointer = type.startsWith("pointer") || isClick;
    const Ctor = (isPointer ? eventCtor(el, "PointerEvent") : null) || eventCtor(el, "MouseEvent");
    if (isClick) {
      const keyboard = init.detail === 0;
      Object.assign(init, {
        pointerId: keyboard ? -1 : 1,
        pointerType: keyboard ? "" : "mouse",
      });
      if (keyboard) {
        init.clientX = 0;
        init.clientY = 0;
      }
    } else if (isPointer) {
      Object.assign(init, { pointerId: 1, pointerType: "mouse", isPrimary: true });
    }
    return el.dispatchEvent(new Ctor(type, init));
  }

  function activateClick(el, detail = 1, point) {
    // Native .click() preserves regular activation but cannot carry coordinates.
    if (!point && typeof el.click === "function") {
      el.click();
      return;
    }
    if (point && el.matches(":disabled")) return;
    mouse(el, "click", { detail }, point);
  }

  function hover(el, point) {
    for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      mouse(el, t, undefined, point);
    }
  }

  function click(el, count = 1, point) {
    hover(el, point);
    for (let i = 1; i <= count; i++) {
      mouse(el, "pointerdown", { buttons: 1, detail: i }, point);
      mouse(el, "mousedown", { buttons: 1, detail: i }, point);
      if (i === 1) {
        el.focus?.({ preventScroll: true });
        // An editable paragraph is not a focus target. Otherwise a following
        // untargeted key can edit the input that was focused before the click.
        if (el.isContentEditable && el.parentElement?.isContentEditable) {
          let editor = el.parentElement;
          while (editor.parentElement?.isContentEditable) editor = editor.parentElement;
          if (!editor.matches(":focus-within")) editor.focus({ preventScroll: true });
        }
      }
      mouse(el, "pointerup", { detail: i }, point);
      mouse(el, "mouseup", { detail: i }, point);
      activateClick(el, i, point);
    }
    if (count === 2) mouse(el, "dblclick", { detail: 2 }, point);
  }

  function input(el, inputType, data) {
    const Ctor = eventCtor(el, "InputEvent");
    el.dispatchEvent(new Ctor("input", { bubbles: true, composed: true, inputType, data }));
  }

  function fill(el, value) {
    el.focus();
    const EventCtor = eventCtor(el, "Event");
    if (el.isContentEditable) {
      const doc = el.ownerDocument;
      const win = doc.defaultView || window;
      const sel = win.getSelection?.();
      if (sel) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      doc.execCommand("selectAll");
      let ok = false;
      try {
        ok = doc.execCommand("insertText", false, value);
      } catch {}
      if (!ok) {
        el.textContent = value;
      }
      const InputEventCtor = eventCtor(el, "InputEvent");
      el.dispatchEvent(new InputEventCtor("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: value }));
      input(el, "insertText", value);
      el.dispatchEvent(new EventCtor("change", { bubbles: true }));
      return;
    }
    if (!("value" in el) || el.localName === "select") throw new Error("Element is not a text field; use click/select");
    // Xray assignment hits the native setter, so framework value trackers (React) see a change.
    el.value = value;
    input(el, "insertReplacementText", value);
    el.dispatchEvent(new EventCtor("change", { bubbles: true }));
  }

  const KEY_CODES = {
    Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27, " ": 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
  };

  function keyInit(key, mods, type = "keydown") {
    let code = key;
    if (key.length === 1) code = /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : "";
    // Legacy keyCode/which/charCode: Firefox preserves synthetic KeyboardEvent fields as passed.
    let keyCode;
    let charCode = 0;
    if (type === "keypress") {
      if (key === "Enter") {
        keyCode = 13;
        charCode = 13;
      } else if (key.length === 1) {
        charCode = key.charCodeAt(0);
        keyCode = charCode;
      } else {
        keyCode = KEY_CODES[key] ?? 0;
      }
    } else {
      keyCode = KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    }
    return {
      key,
      code,
      keyCode,
      which: keyCode,
      charCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: mods.has("control") || mods.has("ctrl"),
      shiftKey: mods.has("shift"),
      altKey: mods.has("alt") || mods.has("option"),
      metaKey: mods.has("meta") || mods.has("cmd") || mods.has("command"),
    };
  }

  function insertChar(el, ch) {
    if (el.isContentEditable) {
      el.ownerDocument.execCommand("insertText", false, ch);
    } else if ("value" in el) {
      el.value += ch;
      input(el, "insertText", ch);
    }
  }

  function typeText(el, text) {
    el.focus();
    const KeyboardEventCtor = eventCtor(el, "KeyboardEvent");
    const EventCtor = eventCtor(el, "Event");
    const mods = new Set();
    for (const ch of text) {
      let proceed = el.dispatchEvent(new KeyboardEventCtor("keydown", keyInit(ch, mods, "keydown")));
      if (proceed) proceed = el.dispatchEvent(new KeyboardEventCtor("keypress", keyInit(ch, mods, "keypress")));
      if (proceed) insertChar(el, ch);
      el.dispatchEvent(new KeyboardEventCtor("keyup", keyInit(ch, mods, "keyup")));
    }
    if (!el.isContentEditable) el.dispatchEvent(new EventCtor("change", { bubbles: true }));
  }

  function focusables(doc = document) {
    return [...doc.querySelectorAll("a[href],button,input,select,textarea,[tabindex],[contenteditable='true']")].filter(
      (e) => !e.disabled && e.tabIndex >= 0 && visible(e),
    );
  }

  function press(el, combo) {
    if (!combo) throw new Error("press needs value, e.g. \"Enter\" or \"Control+a\"");
    const raw = String(combo);
    let parts;
    let key;
    if (raw === "+") {
      key = "+";
      parts = [];
    } else if (raw.endsWith("++")) {
      parts = raw.slice(0, -2).split("+");
      key = "+";
    } else {
      parts = raw.split("+");
      key = parts.pop() || "+";
    }

    const mods = new Set(parts.map((p) => p.toLowerCase()));

    // Normalize common key aliases
    let codeOverride = null;
    if (key.toLowerCase() === "space" || key.toLowerCase() === "spacebar") {
      key = " ";
      codeOverride = "Space";
    } else if (key.toLowerCase() === "esc") {
      key = "Escape";
    } else if (key.toLowerCase() === "del") {
      key = "Delete";
    } else if (key.toLowerCase() === "up") {
      key = "ArrowUp";
    } else if (key.toLowerCase() === "down") {
      key = "ArrowDown";
    } else if (key.toLowerCase() === "left") {
      key = "ArrowLeft";
    } else if (key.toLowerCase() === "right") {
      key = "ArrowRight";
    }

    const makeInit = (type) => {
      const init = keyInit(key, mods, type);
      if (codeOverride) init.code = codeOverride;
      return init;
    };

    const KeyboardEventCtor = eventCtor(el, "KeyboardEvent");
    const downInit = makeInit("keydown");
    let proceed = el.dispatchEvent(new KeyboardEventCtor("keydown", downInit));
    if (proceed && (key.length === 1 || key === "Enter")) {
      proceed = el.dispatchEvent(new KeyboardEventCtor("keypress", makeInit("keypress")));
    }
    if (proceed) {
      if (key === "Enter") {
        if (alive(el) && el.localName === "input" && el.form) el.form.requestSubmit();
        else if (alive(el) && (["a", "button", "summary"].includes(el.localName) || roleOf(el) === "button")) activateClick(el, 0);
      } else if (key === " ") {
        if (
          alive(el) && (
            ["button", "summary"].includes(el.localName) ||
            (el.localName === "input" && ["checkbox", "radio", "button", "submit", "reset"].includes(el.type)) ||
            ["button", "checkbox", "radio", "switch"].includes(roleOf(el))
          )
        ) {
          activateClick(el, 0);
        } else if (alive(el) && (el.isContentEditable || "value" in el) && !downInit.ctrlKey && !downInit.metaKey) {
          insertChar(el, " ");
        }
      } else if (key === "Tab") {
        const doc = el.ownerDocument || document;
        const list = focusables(doc);
        const i = list.indexOf(el);
        list[(i + (downInit.shiftKey ? -1 : 1) + list.length) % list.length]?.focus();
      } else if (key === "Backspace" && "value" in el && !el.isContentEditable) {
        el.value = String(el.value).slice(0, -1);
        input(el, "deleteContentBackward", null);
      } else if (key.length === 1 && !downInit.ctrlKey && !downInit.metaKey) {
        insertChar(el, key);
      }
    }
    el.dispatchEvent(new KeyboardEventCtor("keyup", makeInit("keyup")));
  }

  function select(el, value) {
    if (el.localName !== "select") throw new Error("select works on <select>; for custom dropdowns click the option");
    const wanted = (Array.isArray(value) ? value : [value]).map((v) => String(v).trim().toLowerCase());
    let matched = 0;
    for (const o of el.options) {
      const hit = wanted.includes(o.value.toLowerCase()) || wanted.includes(o.text.trim().toLowerCase());
      if (hit) matched++;
      if (el.multiple || hit) o.selected = hit;
    }
    if (!matched) throw new Error(`No option matches ${JSON.stringify(value)}`);
    input(el, "insertReplacementText", null);
    const EventCtor = eventCtor(el, "Event");
    el.dispatchEvent(new EventCtor("change", { bubbles: true }));
  }

  function scrollable(el, explicit = false) {
    if (!el.clientHeight || el.scrollHeight <= el.clientHeight) return false;
    const overflow = style(el).overflowY;
    // Hidden suppresses the scrollbar, not programmatic scrolling. Clip disables both.
    return overflow === "auto" || overflow === "scroll" || (explicit && overflow === "hidden");
  }

  function mainRegion() {
    for (const main of document.querySelectorAll("main, [role=main]")) {
      if (!visible(main)) continue;
      const r = main.getBoundingClientRect();
      if (r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight) return main;
    }
    return document.body || document.documentElement;
  }

  const clippingOverflow = new Set(["auto", "scroll", "hidden", "clip"]);
  const CLIP_EPSILON = 0.5;

  function clipToAncestors(el, box, doc) {
    let { left, top, right, bottom } = box;
    for (let parent = composedParent(el); parent && right > left && bottom > top; parent = composedParent(parent)) {
      if (parent === doc.documentElement || parent === doc.scrollingElement) continue;
      const css = style(parent);
      if (css.display === "contents") continue;
      const clipX = clippingOverflow.has(css.overflowX);
      const clipY = clippingOverflow.has(css.overflowY);
      if (!clipX && !clipY) continue;
      const r = parent.getBoundingClientRect();
      if (clipX) {
        const x = r.left + (parent.clientLeft || 0);
        const w = typeof parent.clientWidth === "number" ? parent.clientWidth : r.width;
        left = Math.max(left, x);
        right = Math.min(right, x + w);
      }
      if (clipY) {
        const y = r.top + (parent.clientTop || 0);
        const h = typeof parent.clientHeight === "number" ? parent.clientHeight : r.height;
        top = Math.max(top, y);
        bottom = Math.min(bottom, y + h);
      }
    }
    return { left, top, right, bottom };
  }

  function visibleArea(el, doc, win) {
    const rect = el.getBoundingClientRect();
    const box = clipToAncestors(el, {
      left: Math.max(0, rect.left),
      top: Math.max(0, rect.top),
      right: Math.min(win.innerWidth, rect.right),
      bottom: Math.min(win.innerHeight, rect.bottom),
    }, doc);
    return box.right > box.left && box.bottom > box.top ? (box.right - box.left) * (box.bottom - box.top) : 0;
  }

  function scrollTarget(el) {
    const page = document.scrollingElement || document.documentElement;
    if (!el && page.scrollHeight > window.innerHeight) {
      const overflow = style(page).overflowY;
      const effective = overflow === "visible" && document.body ? style(document.body).overflowY : overflow;
      if (effective !== "hidden" && effective !== "clip") return page;
    }

    // Only fall back for a fixed shell, never when the requested list hits a boundary.
    const scope = el || mainRegion();
    if ((scope === page && el) || scrollable(scope, !!el)) return scope;
    const doc = scope.ownerDocument;
    const win = doc.defaultView;
    const box = scope.getBoundingClientRect();
    const x = (Math.max(0, box.left) + Math.min(win.innerWidth, box.right)) / 2;
    const y = (Math.max(0, box.top) + Math.min(win.innerHeight, box.bottom)) / 2;
    for (let node = doc.elementFromPoint(x, y); node && node !== scope && scope.contains(node); node = node.parentElement) {
      if (scrollable(node) && visible(node)) return node;
    }

    // The centre may be empty or covered by a player. Prefer the largest visible list.
    let best = el || page;
    let area = 0;
    function scan(root) {
      const shadow = root.openOrClosedShadowRoot || root.shadowRoot;
      if (shadow) scan(shadow);
      for (const node of root.children) {
        if (isOverlay(node)) continue;
        if (scrollable(node) && visible(node)) {
          const size = visibleArea(node, doc, win);
          if (size > area) {
            best = node;
            area = size;
          }
        }
        scan(node);
      }
    }
    scan(scope);
    return best;
  }

  // Virtual lists can replace the visible rows several times after scrollBy.
  // Wait for a quiet interval, but never block the batch on an animating page.
  function settleScroll(target) {
    return new Promise(resolve => {
      let quiet;
      const observer = new MutationObserver(changed);
      const deadline = setTimeout(() => finish(false), 800);
      function finish(settled) {
        clearTimeout(deadline);
        clearTimeout(quiet);
        observer.disconnect();
        resolve(settled);
      }
      function changed() {
        clearTimeout(quiet);
        const y = target.scrollTop;
        const height = target.scrollHeight;
        quiet = setTimeout(() => {
          if (target.scrollTop !== y || target.scrollHeight !== height || target.getAttribute("aria-busy") === "true") changed();
          else finish(true);
        }, 120);
      }
      observer.observe(target, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-busy", "style", "hidden"] });
      changed();
    });
  }

  async function scroll(target, value, nested) {
    const viewport = () => target === document.scrollingElement ? window.innerHeight : target.clientHeight;
    const page = viewport();
    const v = value ?? "down";
    if (v === "top") target.scrollTo({ top: 0, behavior: "instant" });
    else if (v === "bottom") target.scrollTo({ top: target.scrollHeight, behavior: "instant" });
    else {
      // Leave context on both sides of a page boundary for continuity checks.
      const dy = v === "down" ? page * 0.75 : v === "up" ? -page * 0.75 : Number(v);
      if (!Number.isFinite(dy)) throw new Error(`scroll value must be up/down/top/bottom or pixels, got ${v}`);
      target.scrollBy({ top: dy, behavior: "instant" });
    }
    const settled = await settleScroll(target);
    if (!alive(target)) throw new Error("Scroll container was replaced; take a new snapshot");
    const ref = refOf(target);
    const scrollY = Math.round(target.scrollTop);
    const maxScrollY = Math.max(0, target.scrollHeight - viewport());
    const atEnd = target.scrollTop >= maxScrollY - 1;
    return {
      description: `${nested ? "nested " : ""}[${ref}] scrollY=${scrollY} maxScrollY=${maxScrollY} atEnd=${atEnd} settled=${settled}`,
      scroll: { ref, scrollY, maxScrollY, atEnd, settled },
    };
  }

  function upload(el, files) {
    const input =
      el.localName === "input" && el.type === "file" ? el : el.control?.type === "file" ? el.control : el.querySelector('input[type="file"]');
    if (!input) throw new Error("Element is not a file input, a label for one, or a container with one; try selector 'input[type=file]'");
    if (input.disabled) throw new Error("File input is disabled");
    if (!Array.isArray(files) || !files.length) throw new Error("upload needs files");
    if (files.length > 1 && !input.multiple) throw new Error(`File input takes one file; got ${files.length}`);
    // Built in content-script scope: a page-compartment FileList is silently dropped by the Xray `files` setter.
    const dt = new DataTransfer();
    let bytes = 0;
    for (const f of files) {
      const data = Uint8Array.fromBase64(f.data);
      bytes += data.length;
      dt.items.add(new File([data], f.name, { type: f.type }));
    }
    input.files = dt.files;
    if (input.files.length !== files.length) throw new Error("The page did not accept the files");
    const EventCtor = eventCtor(input, "Event");
    input.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new EventCtor("change", { bubbles: true }));
    const size = bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
    return `→ ${files.map((f) => f.name).join(", ")} (${size})`;
  }

  let cursor;
  // Overlapping captures can finish out of order or in a new document.
  const captures = new Set();

  function removeCursor() {
    if (!cursor) return;
    const { host, observer, port, timer } = cursor;
    cursor = undefined;
    clearTimeout(timer);
    observer.disconnect();
    host.remove();
    port.disconnect();
    window.removeEventListener("pagehide", removeCursor);
  }

  function mountCursor() {
    const host = document.createElement("div");
    host.setAttribute("data-omp-agent-overlay", "");
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    const shadow = host.attachShadow({ mode: "closed" });
    const css = document.createElement("style");
    css.textContent = `
      :host {
        all: initial !important; position: fixed !important; inset: 0 !important;
        pointer-events: none !important; z-index: 2147483647 !important;
        overflow: hidden !important; contain: strict !important;
      }
      * { pointer-events: none; }
      svg, span { position: absolute; top: 0; left: 0; }
      svg { filter: drop-shadow(0 1px 2px #24134280); }
      @media (prefers-reduced-motion: no-preference) {
        svg { transition: transform 170ms cubic-bezier(.16,1,.3,1); }
      }
      span {
        opacity: 0; border: 2px solid #7c3aed; outline: 1px solid white;
        border-radius: 6px; background: #7c3aed10;
      }
    `;
    const layer = document.createElement("div");
    layer.hidden = captures.size > 0;
    const mark = document.createElement("span");
    const svgNS = "http://www.w3.org/2000/svg";
    const pointer = document.createElementNS(svgNS, "svg");
    pointer.setAttribute("width", "24");
    pointer.setAttribute("height", "28");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M2 2L22 15L13 16L9 25Z");
    path.setAttribute("fill", "#7c3aed");
    path.setAttribute("stroke", "white");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("stroke-linejoin", "round");
    pointer.append(path);
    layer.append(mark, pointer);
    shadow.append(css, layer);

    // Stay outside the app root. Watch only its siblings, not the entire page.
    const mount = () => {
      if (!host.isConnected && document.documentElement) document.documentElement.append(host);
    };
    mount();
    const observer = new MutationObserver(mount);
    observer.observe(document.documentElement, { childList: true });
    const port = browser.runtime.connect({ name: "agent-cursor" });
    port.onDisconnect.addListener(() => {
      if (cursor?.port === port) removeCursor();
    });
    window.addEventListener("pagehide", removeCursor);
    return { host, layer, pointer, mark, observer, port };
  }

  function pointAt(el, action, point) {
    const { x, y, width, height } = rectOf(el);
    const left = x - window.scrollX;
    const top = y - window.scrollY;
    const cx = left + (point?.dx ?? width / 2);
    const cy = top + (point?.dy ?? height / 2);
    cursor ??= mountCursor();
    const { pointer, mark } = cursor;
    pointer.style.transform = `translate(${cx - 2}px, ${cy - 2}px)`;
    const click = action === "click" || action === "dblclick";
    mark.style.cssText = click
      ? `left:${cx - 12}px;top:${cy - 12}px;width:20px;height:20px;border-radius:50%`
      : `left:${left - 3}px;top:${top - 3}px;width:${width + 2}px;height:${height + 2}px`;
    cursor.feedback?.cancel();
    const ripple = click && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    cursor.feedback = mark.animate({
      opacity: [1, .95, 0],
      ...(ripple && { transform: ["scale(.4)", "scale(1.6)", "scale(2)"] }),
    }, { duration: click ? 460 : 720, iterations: action === "dblclick" ? 2 : 1 });
    clearTimeout(cursor.timer);
    cursor.timer = setTimeout(removeCursor, 2500);
  }

  function blurElement(el) {
    const doc = el.ownerDocument || document;
    const wasActive = doc.activeElement === el;
    let fired = false;
    const onBlur = () => { fired = true; };
    if (wasActive && typeof el.addEventListener === "function") {
      el.addEventListener("blur", onBlur, { once: true });
    }
    try {
      el.blur?.();
    } finally {
      if (wasActive && typeof el.removeEventListener === "function") {
        el.removeEventListener("blur", onBlur);
      }
    }
    // Firefox suppresses native blur/focusout in background tabs even when activeElement changes.
    if (wasActive && !fired && typeof el.dispatchEvent === "function") {
      const FocusEventCtor = eventCtor(el, "FocusEvent") || eventCtor(el, "Event");
      el.dispatchEvent(new FocusEventCtor("blur", { bubbles: false, composed: true }));
      el.dispatchEvent(new FocusEventCtor("focusout", { bubbles: true, composed: true }));
    }
  }

  function act(step, showCursor) {
    const { action } = step;
    const el = resolve(step);
    if (action === "scroll") {
      const target = scrollTarget(el);
      const nested = target !== document.scrollingElement && target !== el;
      if (showCursor && target !== document.scrollingElement) pointAt(target, action);
      return scroll(target, step.value, nested);
    }
    if (!el && action !== "press") throw new Error(`${action} needs ref or selector`);
    if (el && action !== "blur") el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const desc = el ? describe(el) : "";
    const point = step.offsetX === undefined ? undefined : offsetPoint(el, step.offsetX, step.offsetY);
    if (showCursor && el && action !== "upload" && action !== "blur") pointAt(el, action, point);
    let note = "";
    switch (action) {
      case "click":
        click(el, 1, point);
        break;
      case "dblclick":
        click(el, 2, point);
        break;
      case "hover":
        hover(el, point);
        break;
      case "focus":
        el.focus?.();
        break;
      case "blur":
        blurElement(el);
        break;
      case "fill":
        fill(el, String(step.value ?? ""));
        break;
      case "type":
        typeText(el, String(step.value ?? ""));
        break;
      case "press":
        press(el || document.activeElement || document.body, step.value);
        break;
      case "select":
        select(el, step.value);
        break;
      case "check":
      case "uncheck": {
        const checked = "checked" in el ? el.checked : el.getAttribute("aria-checked") === "true";
        if (checked !== (action === "check")) click(el, 1);
        break;
      }
      case "submit": {
        const form = el.form || el.closest("form");
        if (!form) throw new Error("Element is not inside a form");
        form.requestSubmit();
        break;
      }
      case "upload":
        note = upload(el, step.files);
        break;
      default:
        throw new Error(`Unknown action ${action}`);
    }
    return [desc, note].filter(Boolean).join(" ");
  }

  const DOWNLOAD_CAPTURE_MAX_BYTES = 50 * 1024 * 1024;
  const DOWNLOAD_CAPTURE_MAX_BASE64 = Math.ceil(DOWNLOAD_CAPTURE_MAX_BYTES / 3) * 4;
  let activeDownload = null; // { requestId, doc, onClick, controller, timer, cancelReason }

  function clearActiveDownload(requestId, reason) {
    if (!activeDownload) return;
    if (requestId !== undefined && activeDownload.requestId !== requestId) return;
    const state = activeDownload;
    activeDownload = null;
    clearTimeout(state.timer);
    try {
      state.doc?.removeEventListener?.("click", state.onClick, true);
    } catch {}
    if (reason && !state.controller.signal.aborted) {
      state.cancelReason = reason;
      state.controller.abort(new Error(reason));
    }
  }

  function decodeDataUrl(raw) {
    const comma = raw.indexOf(",");
    if (comma < 0) throw new Error("Invalid data: download URL");
    const meta = raw.slice(5, comma).split(";").map((p) => p.trim()).filter(Boolean);
    const isBase64 = meta.some((p) => p.toLowerCase() === "base64");
    const mimeType = meta.length && meta[0].includes("/") ? meta[0].toLowerCase() : "application/octet-stream";
    const payload = raw.slice(comma + 1);
    let bytes;
    if (isBase64) {
      const b64 = payload.replace(/\s+/g, "");
      if (b64.length > DOWNLOAD_CAPTURE_MAX_BASE64) throw new Error("Download exceeds the 50 MiB capture limit");
      try {
        bytes = Uint8Array.fromBase64(b64);
      } catch {
        throw new Error("Invalid base64 data: download payload");
      }
    } else {
      let decoded;
      try {
        decoded = decodeURIComponent(payload);
      } catch {
        throw new Error("Invalid percent-encoded data: download payload");
      }
      bytes = new TextEncoder().encode(decoded);
    }
    if (bytes.byteLength > DOWNLOAD_CAPTURE_MAX_BYTES) throw new Error("Download exceeds the 50 MiB capture limit");
    return { bytes, mimeType };
  }

  async function readBoundedDownloadResponse(response, signal) {
    const declaredHeader = response.headers?.get?.("content-length");
    if (declaredHeader !== null && declaredHeader !== undefined && declaredHeader !== "") {
      const declared = Number(declaredHeader);
      if (Number.isFinite(declared) && declared > DOWNLOAD_CAPTURE_MAX_BYTES) {
        throw new Error("Download exceeds the 50 MiB capture limit");
      }
    }
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (signal.aborted) {
            await reader.cancel().catch(() => {});
            throw signal.reason || new Error("Download was cancelled");
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;
          const part = value instanceof Uint8Array ? value : new Uint8Array(value);
          total += part.byteLength;
          if (total > DOWNLOAD_CAPTURE_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error("Download exceeds the 50 MiB capture limit");
          }
          chunks.push(part);
        }
      } finally {
        try { reader.releaseLock?.(); } catch {}
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const part of chunks) {
        out.set(part, offset);
        offset += part.byteLength;
      }
      return out;
    }
    const buf = await response.arrayBuffer();
    if (signal.aborted) throw signal.reason || new Error("Download was cancelled");
    if (buf.byteLength > DOWNLOAD_CAPTURE_MAX_BYTES) throw new Error("Download exceeds the 50 MiB capture limit");
    return new Uint8Array(buf);
  }

  function startBlobOrDataCapture(anchor, doc, controller) {
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return null;
    let parsed;
    try {
      parsed = new URL(rawHref, doc.baseURI);
    } catch {
      return null;
    }
    if (parsed.protocol !== "blob:" && parsed.protocol !== "data:") return null;
    const filename = anchor.getAttribute("download") || "";
    if (parsed.protocol === "data:") {
      return {
        promise: Promise.resolve().then(() => {
          const { bytes, mimeType } = decodeDataUrl(parsed.href);
          return { bytes, filename, mimeType, source: "data" };
        }),
      };
    }
    // Strictly require same-origin blob: URL (zero network, no cookies, no redirects).
    // Read via content-script fetch so strict page CSP connect-src without blob: cannot block it
    // before synchronous URL.revokeObjectURL() runs. HTTP(S) is never fetched here.
    const docOrigin = doc.location?.origin || location.origin;
    let blobOrigin = null;
    try {
      blobOrigin = new URL(parsed.href.slice(5)).origin;
    } catch {}
    if (!docOrigin || docOrigin === "null" || !blobOrigin || blobOrigin !== docOrigin) return null;
    const blobFetch = typeof fetch === "function"
      ? fetch.bind(globalThis)
      : (typeof content !== "undefined" && typeof content?.fetch === "function" ? content.fetch.bind(content) : null);
    if (!blobFetch) return null;
    // Start fetch synchronously inside the click handler before page code can call URL.revokeObjectURL().
    const responsePromise = blobFetch(parsed.href, { signal: controller.signal });
    return {
      promise: (async () => {
        const response = await responsePromise;
        if (!response || !response.ok) throw new Error(`Blob download read failed with HTTP ${response?.status ?? "error"}`);
        const mimeType = (response.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
        const bytes = await readBoundedDownloadResponse(response, controller.signal);
        return { bytes, filename, mimeType, source: "blob" };
      })(),
    };
  }

  async function clickDownload(target) {
    const el = resolve(target);
    if (!el) throw new Error("Download click needs a ref or selector");
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const doc = el.ownerDocument || document;
    const documentUrl = doc.URL;
    let node = el;
    while (node && !node.matches?.("a[href], area[href]")) node = node.parentElement ?? node.getRootNode?.()?.host;

    const explicitUrl = target.expectedUrl !== undefined && target.expectedUrl !== null ? target.expectedUrl : null;
    const linkHref = node?.getAttribute("href") ?? null;
    let expectedUrl = null;
    let allowSelfAnchorCapture = false;

    if (explicitUrl !== null) {
      const parsed = new URL(explicitUrl, doc.baseURI);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Firefox can only confirm HTTP(S) download links; other schemes may omit attribution");
      }
      expectedUrl = parsed.href;
    } else if (linkHref !== null) {
      const parsed = new URL(linkHref, doc.baseURI);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        expectedUrl = parsed.href;
      } else if (parsed.protocol === "blob:" || parsed.protocol === "data:") {
        allowSelfAnchorCapture = true;
      } else if (parsed.protocol !== "javascript:") {
        throw new Error("Firefox can only confirm HTTP(S), blob:, or data: download links");
      }
    }

    const clickedAt = Date.now();
    if (clickedAt >= target.deadlineAt) throw new Error("Download confirmation timed out before clicking");

    if (expectedUrl !== null) {
      click(el);
      return { documentUrl, expectedUrl, clickedAt };
    }

    // SPA button or blob:/data: link: intercept attached <a href="blob:|data:"> clicks in capture phase
    // so Firefox saves via downloads.download({ saveAs: false }) without triggering a Save File dialog.
    clearActiveDownload(undefined, "Superseded by a new download");
    const controller = new AbortController();
    const requestId = target.requestId;
    let syncCapture = null;
    let dispatchingInitialClick = true;

    const onClick = (event) => {
      const rawTarget = event.target;
      const anchor = rawTarget?.closest?.("a[href], area[href]") || (rawTarget?.matches?.("a[href], area[href]") ? rawTarget : null);
      if (!anchor) return;
      if (dispatchingInitialClick && !allowSelfAnchorCapture && (anchor === el || anchor === node)) return;
      const started = startBlobOrDataCapture(anchor, doc, controller);
      if (!started) return;
      event.preventDefault();
      // Disarm immediately so only one anchor click is captured.
      try { doc.removeEventListener("click", onClick, true); } catch {}
      if (dispatchingInitialClick) {
        syncCapture = started.promise;
        return;
      }
      started.promise.then(
        (captured) => {
          clearActiveDownload(requestId);
          browser.runtime.sendMessage({ type: "capturedDownload", requestId, captured }).catch(() => {});
        },
        (err) => {
          const msg = String(err?.message || err);
          clearActiveDownload(requestId);
          browser.runtime.sendMessage({ type: "capturedDownload", requestId, error: msg }).catch(() => {});
        },
      );
    };

    const remainingMs = Number.isFinite(target.deadlineAt) ? Math.max(1, target.deadlineAt - Date.now()) : 30_000;
    const timer = setTimeout(() => clearActiveDownload(requestId, "Download capture timed out"), remainingMs);
    activeDownload = { requestId, doc, onClick, controller, timer, cancelReason: null };
    doc.addEventListener?.("click", onClick, true);

    try {
      click(el);
    } finally {
      dispatchingInitialClick = false;
    }

    if (syncCapture) {
      try {
        const captured = await syncCapture;
        clearActiveDownload(requestId);
        return { documentUrl, expectedUrl: null, clickedAt, captured };
      } catch (err) {
        clearActiveDownload(requestId);
        throw err;
      }
    }

    return { documentUrl, expectedUrl: null, clickedAt };
  }

  function waitRoot({ scope, frameSelector }) {
    let doc = document;
    if (frameSelector) {
      const frame = document.querySelector(frameSelector);
      if (!frame || !frameVisible(frame)) return null;
      doc = frame.contentDocument;
      if (!doc) throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
    }
    const root = querySelectorDeep(doc, scope);
    return root && (visible(root) || contentsVisibility(root)) ? root : null;
  }

  function regionText(root) {
    return textContentDeep(root, true).replace(/\s+/g, " ").trim();
  }

  const imageDecodes = new WeakMap(); // Element -> Map<waitId, { src, state, expiresAt }>
  const activeImageWaits = new Map(); // waitId -> Set<Element>
  window.addEventListener?.("pagehide", () => activeImageWaits.clear());

  function pruneDecodeEntries(el, map, now) {
    for (const [id, entry] of map) {
      if (entry.expiresAt <= now) {
        map.delete(id);
        const tracked = activeImageWaits.get(id);
        if (tracked) {
          tracked.delete(el);
          if (!tracked.size) activeImageWaits.delete(id);
        }
      }
    }
  }

  function clearImageWait(waitId) {
    if (waitId === undefined) return;
    const tracked = activeImageWaits.get(waitId);
    if (!tracked) return;
    activeImageWaits.delete(waitId);
    for (const el of tracked) {
      const map = imageDecodes.get(el);
      if (!map) continue;
      map.delete(waitId);
      if (!map.size) imageDecodes.delete(el);
    }
  }

  function startImageDecode(el, map, waitId, src, ttlMs) {
    const entry = { src, state: "pending", expiresAt: Date.now() + ttlMs };
    map.set(waitId, entry);
    let tracked = activeImageWaits.get(waitId);
    if (!tracked) {
      tracked = new Set();
      activeImageWaits.set(waitId, tracked);
    }
    tracked.add(el);
    if (typeof el.decode !== "function") {
      entry.state = "failed";
      return;
    }
    // Keep polling non-blocking so anyOf branches and Pause remain responsive.
    Promise.resolve()
      .then(() => el.decode())
      .then(
        () => {
          if (map.get(waitId) !== entry) return;
          const current = typeof el.currentSrc === "string" ? el.currentSrc : "";
          const stillReady = alive(el) && el.complete && el.naturalWidth > 0 && current === src;
          entry.state = stillReady ? "decoded" : "failed";
        },
        () => {
          if (map.get(waitId) === entry) entry.state = "failed";
        },
      );
  }

  function checkImage(el, { previousSrc, waitId, decodeTtlMs = 30_000 }) {
    if (!el) return { matches: false, observed: "missing" };
    if (!(visible(el) || contentsVisibility(el) === true)) return { matches: false, observed: "hidden" };
    if (el.localName !== "img" || (el.namespaceURI && el.namespaceURI !== "http://www.w3.org/1999/xhtml")) {
      return { matches: false, observed: `not-an-image (${el.localName || "node"})` };
    }
    const key = waitId ?? "default";
    const drop = () => {
      const map = imageDecodes.get(el);
      if (map) {
        map.delete(key);
        if (!map.size) imageDecodes.delete(el);
      }
      const tracked = activeImageWaits.get(key);
      if (tracked) {
        tracked.delete(el);
        if (!tracked.size) activeImageWaits.delete(key);
      }
    };
    const src = typeof el.currentSrc === "string" ? el.currentSrc : "";
    if (previousSrc !== undefined && src === previousSrc) {
      drop();
      return { matches: false, observed: "unchanged-src" };
    }
    if (!el.complete) {
      drop();
      return { matches: false, observed: "loading" };
    }
    if (!(el.naturalWidth > 0)) {
      drop();
      return { matches: false, observed: "broken-or-empty" };
    }
    const now = Date.now();
    let map = imageDecodes.get(el);
    if (!map) {
      map = new Map();
      imageDecodes.set(el, map);
    } else {
      pruneDecodeEntries(el, map, now);
    }
    const entry = map.get(key);
    if (entry && entry.src === src) {
      if (entry.state === "decoded") return { matches: true, observed: "decoded" };
      if (entry.state === "pending") {
        entry.expiresAt = now + decodeTtlMs;
        return { matches: false, observed: "decoding" };
      }
      // Retry decode on the next poll tick while keeping decode-failed visible in timeout diagnostics.
      startImageDecode(el, map, key, src, decodeTtlMs);
      return { matches: false, observed: "decode-failed" };
    }
    startImageDecode(el, map, key, src, decodeTtlMs);
    return { matches: false, observed: "decoding" };
  }

  function checkRegion(step) {
    if (step.url && location.href.includes(step.url) === !!step.gone) return { state: "URL mismatch" };
    const root = waitRoot(step);
    if (!root) return { state: "missing or hidden" };
    const busy = '[aria-busy="true"]';
    const loading = step.loadingSelector ? `${busy}, ${step.loadingSelector}` : busy;
    if (root.matches(loading) || Array.from(root.querySelectorAll(loading)).some(el => visible(el) || contentsVisibility(el))) {
      return { state: "loading" };
    }
    let matched;
    if (step.anyOf) {
      matched = checkAny(step.anyOf, root, step.waitId, step.decodeTtlMs).matched;
      if (matched === null) return { state: "no outcome matched" };
    } else {
      const outcome = check(step, false, root);
      if (outcome !== true && outcome?.matches !== true) {
        return { state: typeof outcome?.observed === "string" ? outcome.observed : "no outcome matched" };
      }
    }
    if (!step.changed) return { state: "ready", matched };
    const current = regionText(root);
    return current ? { state: "ready", matched, current } : { state: "blank" };
  }

  // Evaluate alternatives against one DOM in one message, in caller-defined priority order.
  function checkAny(conditions, within, waitId, decodeTtlMs) {
    for (const c of conditions) {
      if (within && c.url && location.href.includes(c.url) === !!c.gone) continue;
      const condition = waitId !== undefined ? { ...c, waitId, decodeTtlMs } : c;
      const result = check(condition, true, within);
      if (result === true || result?.matches) return { matched: c.name };
    }
    return { matched: null };
  }

  function check({ selector, text, exactText, exactValue, image, previousSrc, gone, frameSelector, waitId, decodeTtlMs, role, name, exactName } = {}, alternative = false, within) {
    let found = true;
    let root = within ?? document;
    if (!within && frameSelector) {
      const frame = document.querySelector(frameSelector);
      if (!frame) {
        if (selector) document.querySelector(selector); // Validate CSS before treating the frame as gone.
        if (gone || alternative) return !!gone;
        throw new Error(`No frame matches frameSelector ${frameSelector}`);
      }
      try {
        root = frame.contentDocument;
      } catch {
        root = null;
      }
      if (!root) throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
      if (role && !frameVisible(frame)) return !!gone;
    }
    if (selector || role) {
      if (image !== undefined) {
        let el = querySelectorDeep(root, selector);
        if (!el && !frameSelector && !within) {
          for (const frame of document.querySelectorAll?.("iframe, frame") || []) {
            try {
              const doc = frame.contentDocument;
              if (doc) {
                el = querySelectorDeep(doc, selector);
                if (el) break;
              }
            } catch {}
          }
        }
        return checkImage(el, { previousSrc, waitId, decodeTtlMs });
      }
      const roots = role && !frameSelector && !within ? roleDocuments() : [root];
      if (!role && !frameSelector && !within) {
        for (const frame of document.querySelectorAll?.("iframe, frame") || []) {
          let doc;
          try {
            doc = frame.contentDocument;
          } catch {
            doc = null;
          }
          if (doc && frameVisible(frame)) roots.push(doc);
        }
      }
      if (role) {
        const wanted = normalizeText(exactName ?? name);
        const hit = roots.some(r => forEachSelectorDeep(r, roleCandidates, el => {
          if (!roleTarget(el, role)) return false;
          const actual = normalizeText(nameOf(el, role));
          return exactName !== undefined ? actual === wanted : actual.includes(wanted);
        }));
        return gone ? !hit : hit;
      }
      if (exactText !== undefined || exactValue !== undefined) {
        const expected = exactValue ?? exactText;
        let matched = false;
        let totalFound = 0;
        let visibleCount = 0;
        let singleObserved = null;
        const samples = [];
        for (const r of roots) {
          if (forEachSelectorDeep(r, selector, (el) => {
            totalFound++;
            if (!(visible(el) || contentsVisibility(el) === true)) return false;
            visibleCount++;
            if (exactValue !== undefined && el.type === "password") throw new Error("Cannot inspect password values");
            const actual = exactValue !== undefined ? el.value : (el.innerText ?? el.textContent ?? "").trim();
            if (actual === expected) {
              matched = true;
              return true;
            }
            if (visibleCount === 1) {
              singleObserved = typeof actual === "string" ? JSON.stringify(actual.slice(0, 160)) : "no value";
            }
            if (samples.length < 3) {
              samples.push(typeof actual === "string" ? previewText(actual) : "no value");
            }
            return false;
          })) break;
        }
        if (matched) return { matches: true, observed: JSON.stringify(expected.slice(0, 160)) };
        if (totalFound === 0) return { matches: false, observed: "missing" };
        if (visibleCount === 0) return { matches: false, observed: "hidden" };
        if (visibleCount === 1) return { matches: false, observed: singleObserved };
        const more = visibleCount > samples.length ? ", …" : "";
        return {
          matches: false,
          observed: `${samples.join(", ")}${more} (${visibleCount} visible checked)`,
        };
      }
      found = false;
      for (const r of roots) {
        if (forEachSelectorDeep(r, selector, (el) => visible(el) || contentsVisibility(el) === true)) {
          found = true;
          break;
        }
      }
    }
    if (found && text) {
      const bodyText = within ? textContentDeep(within, true) : textContentDeep(root.body || root.documentElement);
      found = bodyText.includes(text);
      if (!found && !frameSelector && !within) {
        for (const frame of document.querySelectorAll("iframe, frame")) {
          try {
            const doc = frame.contentDocument;
            if (doc) {
              const frameText = textContentDeep(doc.body || doc.documentElement);
              if (frameText.includes(text)) {
                found = true;
                break;
              }
            }
          } catch {}
        }
      }
    }
    return gone ? !found : found;
  }

  // captureTab accepts document coordinates. Only nested scrollports can clip a
  // target outside the viewport; never move the top-level page for a crop.
  const pendingCrops = new Map();

  function scrollDeltaForAxis(offset, size, viewSize) {
    if (!(viewSize > 0)) return 0;
    if (size <= viewSize) {
      if (offset >= 0 && offset + size <= viewSize) return 0;
      return offset < 0 ? offset : offset + size - viewSize;
    }
    // Keep the caller's chosen slice when the target is larger than its container and already visible.
    if (offset < viewSize && offset + size > 0) return 0;
    return offset;
  }

  function revealBox(box, parent, viewLeft, viewTop, viewWidth, viewHeight, canScrollX, canScrollY, moved) {
    const dx = canScrollX ? scrollDeltaForAxis(box.left - viewLeft, box.right - box.left, viewWidth) : 0;
    const dy = canScrollY ? scrollDeltaForAxis(box.top - viewTop, box.bottom - box.top, viewHeight) : 0;
    if (!dx && !dy) return box;
    const old = { left: parent.scrollLeft, top: parent.scrollTop, behavior: "instant" };
    parent.scrollBy({ left: dx, top: dy, behavior: "instant" });
    const actualDx = parent.scrollLeft - old.left;
    const actualDy = parent.scrollTop - old.top;
    if (actualDx || actualDy) moved.push({ parent, old, left: parent.scrollLeft, top: parent.scrollTop });
    return {
      left: box.left - actualDx,
      top: box.top - actualDy,
      right: box.right - actualDx,
      bottom: box.bottom - actualDy,
    };
  }

  function frameContentOffset(frameEl, parentWin) {
    const fr = frameEl.getBoundingClientRect();
    const cs = (parentWin || window).getComputedStyle(frameEl);
    const left = fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
    const top = fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
    const right = Number.isFinite(fr.width)
      ? fr.left + fr.width - (parseFloat(cs.borderRightWidth) || 0) - (parseFloat(cs.paddingRight) || 0)
      : Infinity;
    const bottom = Number.isFinite(fr.height)
      ? fr.top + fr.height - (parseFloat(cs.borderBottomWidth) || 0) - (parseFloat(cs.paddingBottom) || 0)
      : Infinity;
    return { left, top, right, bottom };
  }

  function revealInScrollports(el, moved) {
    const r = el.getBoundingClientRect();
    let box = { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height };
    let child = el;
    while (child) {
      const doc = child.ownerDocument;
      const win = doc?.defaultView;
      const parent = composedParent(child);
      if (!parent || parent === doc.documentElement || parent === doc.scrollingElement) {
        const frame = win?.frameElement;
        if (!frame) return;
        const scroller = doc.scrollingElement;
        if (scroller && (scroller.scrollHeight > scroller.clientHeight || scroller.scrollWidth > scroller.clientWidth)) {
          const css = style(scroller);
          const canX = scroller.scrollWidth > scroller.clientWidth && css.overflowX !== "clip";
          const canY = scroller.scrollHeight > scroller.clientHeight && css.overflowY !== "clip";
          const vw = Number.isFinite(win.innerWidth) ? win.innerWidth : scroller.clientWidth;
          const vh = Number.isFinite(win.innerHeight) ? win.innerHeight : scroller.clientHeight;
          box = revealBox(box, scroller, 0, 0, vw, vh, canX, canY, moved);
        }
        if (Number.isFinite(win.innerWidth)) {
          box = { ...box, left: Math.max(box.left, 0), right: Math.min(box.right, win.innerWidth) };
        }
        if (Number.isFinite(win.innerHeight)) {
          box = { ...box, top: Math.max(box.top, 0), bottom: Math.min(box.bottom, win.innerHeight) };
        }
        const offset = frameContentOffset(frame, win.parent);
        box = {
          left: Math.max(box.left + offset.left, offset.left),
          top: Math.max(box.top + offset.top, offset.top),
          right: Math.min(box.right + offset.left, offset.right),
          bottom: Math.min(box.bottom + offset.top, offset.bottom),
        };
        child = frame;
        continue;
      }
      const css = style(parent);
      if (css.display !== "contents") {
        const clipX = clippingOverflow.has(css.overflowX);
        const clipY = clippingOverflow.has(css.overflowY);
        const canX = clipX && css.overflowX !== "clip" && parent.scrollWidth > parent.clientWidth;
        const canY = clipY && css.overflowY !== "clip" && parent.scrollHeight > parent.clientHeight;
        if (clipX || clipY) {
          const pRect = parent.getBoundingClientRect();
          const viewLeft = pRect.left + (parent.clientLeft || 0);
          const viewTop = pRect.top + (parent.clientTop || 0);
          const viewWidth = typeof parent.clientWidth === "number" ? parent.clientWidth : pRect.width;
          const viewHeight = typeof parent.clientHeight === "number" ? parent.clientHeight : pRect.height;
          if (canX || canY) {
            box = revealBox(box, parent, viewLeft, viewTop, viewWidth, viewHeight, canX, canY, moved);
          }
          // Clip the carried box so outer scrollports align the visible slice, not hidden overflow.
          if (clipX) {
            box = { ...box, left: Math.max(box.left, viewLeft), right: Math.min(box.right, viewLeft + viewWidth) };
          }
          if (clipY) {
            box = { ...box, top: Math.max(box.top, viewTop), bottom: Math.min(box.bottom, viewTop + viewHeight) };
          }
        }
      }
      child = parent;
    }
  }

  function restoreCrop(moved) {
    for (const { parent, old, left, top } of moved.reverse()) {
      // Do not undo a user's scroll that happened during capture.
      if (parent.isConnected && parent.scrollLeft === left && parent.scrollTop === top) parent.scrollTo(old);
    }
  }

  function cropGeometry(el) {
    const r = el.getBoundingClientRect();
    const doc = el.ownerDocument || document;
    let raw = { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height };
    let vis = clipToAncestors(el, { ...raw }, doc);
    let win = doc.defaultView;
    while (win && win !== window && win.frameElement) {
      if (Number.isFinite(win.innerWidth)) {
        vis.left = Math.max(vis.left, 0);
        vis.right = Math.min(vis.right, win.innerWidth);
      }
      if (Number.isFinite(win.innerHeight)) {
        vis.top = Math.max(vis.top, 0);
        vis.bottom = Math.min(vis.bottom, win.innerHeight);
      }
      const frameEl = win.frameElement;
      const offset = frameContentOffset(frameEl, win.parent);
      raw = {
        left: raw.left + offset.left,
        top: raw.top + offset.top,
        right: raw.right + offset.left,
        bottom: raw.bottom + offset.top,
      };
      vis = {
        left: Math.max(vis.left + offset.left, offset.left),
        top: Math.max(vis.top + offset.top, offset.top),
        right: Math.min(vis.right + offset.left, offset.right),
        bottom: Math.min(vis.bottom + offset.top, offset.bottom),
      };
      vis = clipToAncestors(frameEl, vis, frameEl.ownerDocument || document);
      win = win.parent;
    }
    const sx = window.scrollX || 0;
    const sy = window.scrollY || 0;
    raw = { left: raw.left + sx, top: raw.top + sy, right: raw.right + sx, bottom: raw.bottom + sy };
    vis = { left: vis.left + sx, top: vis.top + sy, right: vis.right + sx, bottom: vis.bottom + sy };

    const docEl = document.documentElement;
    const docWidth = Math.max(docEl?.scrollWidth || 0, window.innerWidth || 0);
    const docHeight = Math.max(docEl?.scrollHeight || 0, window.innerHeight || 0);
    if (docWidth > 0) {
      vis.left = Math.max(vis.left, 0);
      vis.right = Math.min(vis.right, docWidth);
    }
    if (docHeight > 0) {
      vis.top = Math.max(vis.top, 0);
      vis.bottom = Math.min(vis.bottom, docHeight);
    }

    const width = vis.right - vis.left;
    const height = vis.bottom - vis.top;
    if (!(width > 0 && height > 0)) {
      throw new Error("Target element has no visible area to capture");
    }

    const clipped =
      vis.left - raw.left > CLIP_EPSILON ||
      vis.top - raw.top > CLIP_EPSILON ||
      raw.right - vis.right > CLIP_EPSILON ||
      raw.bottom - vis.bottom > CLIP_EPSILON;

    return {
      rect: { x: vis.left, y: vis.top, width, height },
      elementRect: {
        x: raw.left,
        y: raw.top,
        width: Math.max(0, raw.right - raw.left),
        height: Math.max(0, raw.bottom - raw.top),
      },
      clipped,
    };
  }

  function prepareCrop(target) {
    const el = resolve(target);
    const moved = [];
    try {
      revealInScrollports(el, moved);
      const { rect, elementRect, clipped } = cropGeometry(el);
      if (!moved.length) return { rect, elementRect, clipped };
      const token = crypto.getRandomValues(new Uint32Array(4)).join("-");
      pendingCrops.set(token, moved);
      return { rect, elementRect, clipped, token };
    } catch (error) {
      restoreCrop(moved);
      throw error;
    }
  }

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window && win.frameElement) {
      const frameEl = win.frameElement;
      const fr = frameEl.getBoundingClientRect();
      const cs = (win.parent || window).getComputedStyle(frameEl);
      x += fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
      y += fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
      win = win.parent;
    }
    return {
      x: x + window.scrollX,
      y: y + window.scrollY,
      width: Math.max(1, r.width),
      height: Math.max(1, r.height),
    };
  }


  function pageRect() {
    const d = document.documentElement;
    return { x: 0, y: 0, width: Math.max(d.scrollWidth, window.innerWidth), height: Math.min(Math.max(d.scrollHeight, window.innerHeight), 16384) };
  }

  // JSON-safe conversion for eval results: DOM nodes, cycles, functions, bigint.
  function toJSONSafe(value) {
    const seen = new WeakSet();
    const text = JSON.stringify(value === undefined ? null : value, (_k, v) => {
      if (typeof v === "bigint") return `${v}n`;
      if (typeof v === "function") return `[Function ${v.name || "anonymous"}]`;
      if (v && typeof v === "object") {
        if (typeof v.nodeType === "number" && typeof v.nodeName === "string") {
          return v.nodeType === 1 ? (isInteractive(v) ? describe(v) : clean(v.outerHTML, 300)) : clean(v.textContent, 300);
        }
        if (seen.has(v)) return "[Circular]";
        seen.add(v);
      }
      return v;
    });
    return text === undefined ? null : JSON.parse(text);
  }

  const SAVE_IMAGE_MAX_BYTES = 16 * 1024 * 1024;
  const SAVE_IMAGE_MAX_BASE64 = Math.ceil(SAVE_IMAGE_MAX_BYTES / 3) * 4;
  const SAVE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
  let activeSaveImage = null; // { requestId, controller, abortedByPause, cancelReason }

  function normalizeImageMime(raw) {
    if (typeof raw !== "string") return "";
    const mime = raw.split(";")[0].trim().toLowerCase();
    return mime === "image/jpg" ? "image/jpeg" : mime;
  }

  function detectImageMime(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) return "image/png";
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return "image/webp";
    return null;
  }

  function assertReadyImage(el) {
    if (!el || !alive(el)) throw new Error("Target image is missing or detached");
    if (!(visible(el) || contentsVisibility(el) === true)) throw new Error("Target image is hidden");
    if (el.localName !== "img" || (el.namespaceURI && el.namespaceURI !== "http://www.w3.org/1999/xhtml")) {
      throw new Error(`Target element is not an HTML <img> (got ${el.localName || "node"})`);
    }
    if (!el.complete) throw new Error('Target image is still loading; wait for image: "decoded" first');
    if (!(el.naturalWidth > 0 && el.naturalHeight > 0)) {
      throw new Error("Target image has no intrinsic dimensions (broken or empty)");
    }
    const currentSrc = typeof el.currentSrc === "string" ? el.currentSrc : "";
    if (!currentSrc) throw new Error("Target image has no currentSrc");
    return { currentSrc, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight };
  }

  async function readResponseBytesBounded(response, signal) {
    const contentLengthHeader = response.headers?.get?.("content-length");
    if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== "") {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > SAVE_IMAGE_MAX_BYTES) {
        throw new Error("Image exceeds the 16 MiB size limit");
      }
    }
    if (!response.body || typeof response.body.getReader !== "function") {
      throw new Error("Streaming response body is unavailable for image capture");
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          throw signal.reason || new Error("save-image was cancelled");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        const part = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += part.byteLength;
        if (total > SAVE_IMAGE_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("Image exceeds the 16 MiB size limit");
        }
        chunks.push(part);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {}
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of chunks) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out;
  }

  async function saveImage({ ref, selector, frameSelector, requestId, deadlineAt } = {}) {
    if (ref !== undefined && frameSelector !== undefined) {
      throw new Error("save-image: use frameSelector with selector, not ref");
    }
    if (activeSaveImage) {
      throw new Error("Another save-image operation is already in progress");
    }
    const el = resolve({ ref, selector, frameSelector });
    if (!el) throw new Error("save-image needs ref or selector");
    const initial = assertReadyImage(el);
    const { currentSrc } = initial;

    const controller = new AbortController();
    const state = { requestId, controller, abortedByPause: false, cancelReason: null };
    activeSaveImage = state;
    const remainingMs = Number.isFinite(deadlineAt) ? Math.max(1, deadlineAt - Date.now()) : 30_000;
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        state.cancelReason = "save-image timed out";
        controller.abort(new Error(state.cancelReason));
      }
    }, remainingMs);

    try {
      let bytes;
      let declaredMime = "";
      let source;

      if (currentSrc.startsWith("data:")) {
        source = "data";
        const comma = currentSrc.indexOf(",");
        if (comma < 0) throw new Error("Invalid data URL");
        const metaParts = currentSrc.slice(5, comma).split(";").map((p) => p.trim().toLowerCase()).filter(Boolean);
        if (!metaParts.includes("base64")) {
          throw new Error("Only base64-encoded raster data URLs are supported");
        }
        declaredMime = normalizeImageMime(metaParts[0] === "base64" ? "" : metaParts[0]);
        if (!SAVE_IMAGE_MIMES.has(declaredMime)) {
          throw new Error("Image data URL is not a supported JPEG, PNG, or WebP image");
        }
        const b64 = currentSrc.slice(comma + 1).replace(/\s+/g, "");
        if (!b64) throw new Error("Empty image data URL");
        if (b64.length > SAVE_IMAGE_MAX_BASE64) {
          throw new Error("Image exceeds the 16 MiB size limit");
        }
        try {
          bytes = Uint8Array.fromBase64(b64);
        } catch {
          throw new Error("Invalid base64 image data");
        }
        if (bytes.byteLength > SAVE_IMAGE_MAX_BYTES) {
          throw new Error("Image exceeds the 16 MiB size limit");
        }
      } else {
        let parsed;
        try {
          parsed = new URL(currentSrc);
        } catch {
          throw new Error("Image has an invalid currentSrc URL");
        }
        if (parsed.protocol !== "blob:" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error(`Unsupported image URL scheme: ${parsed.protocol}`);
        }
        const doc = el.ownerDocument || document;
        const docOrigin = doc.location?.origin || location.origin;
        const topOrigin = window.location?.origin || location.origin;
        if (!docOrigin || docOrigin === "null" || (doc !== document && docOrigin !== topOrigin)) {
          throw new Error("Cannot save image from an opaque or mismatched document origin");
        }
        // Strictly require page-context content.fetch; never fall back to privileged extension fetch.
        const pageFetch = typeof content !== "undefined" && typeof content?.fetch === "function"
          ? content.fetch.bind(content)
          : null;
        if (!pageFetch) {
          throw new Error("Page-context fetch (content.fetch) is unavailable");
        }
        let response;
        if (parsed.protocol === "blob:") {
          source = "blob";
          try {
            response = await pageFetch(currentSrc, { signal: controller.signal });
          } catch (e) {
            if (controller.signal.aborted) throw new Error(state.cancelReason || "save-image was cancelled");
            throw new Error("Blob image URL is revoked or inaccessible");
          }
        } else {
          if (parsed.username || parsed.password) {
            throw new Error("Refusing to fetch image URL with embedded credentials");
          }
          source = "http";
          const sameOrigin = parsed.origin === docOrigin;
          try {
            response = await pageFetch(parsed.href, {
              mode: sameOrigin ? "same-origin" : "cors",
              credentials: sameOrigin ? "same-origin" : "omit",
              redirect: "error",
              cache: "default",
              referrerPolicy: "no-referrer",
              signal: controller.signal,
            });
          } catch {
            if (controller.signal.aborted) throw new Error(state.cancelReason || "save-image was cancelled");
            throw new Error(
              sameOrigin
                ? "Failed to read same-origin image resource (redirect, network, or policy error)"
                : "Cross-origin image cannot be read without CORS (or blocked by redirect/network); use screenshot or download",
            );
          }
        }
        if (!response || !response.ok) {
          throw new Error(`Image request failed with HTTP ${response?.status ?? "error"}`);
        }
        declaredMime = normalizeImageMime(response.headers?.get?.("content-type") || "");
        try {
          bytes = await readResponseBytesBounded(response, controller.signal);
        } catch (e) {
          if (controller.signal.aborted) throw new Error(state.cancelReason || "save-image was cancelled");
          throw e;
        }
      }

      if (controller.signal.aborted) {
        throw new Error(state.cancelReason || "save-image was cancelled");
      }

      const detectedMime = detectImageMime(bytes);
      if (!detectedMime) {
        throw new Error("Image data is not a supported JPEG, PNG, or WebP image");
      }
      if (declaredMime && declaredMime !== "application/octet-stream" && declaredMime !== detectedMime) {
        throw new Error(`Image MIME type (${declaredMime}) does not match its binary signature (${detectedMime})`);
      }

      // Re-verify the target did not swap slides or detach while reading.
      const finalCheck = assertReadyImage(el);
      if (finalCheck.currentSrc !== currentSrc) {
        throw new Error("Target image changed while saving; retry after waiting for the new frame");
      }

      if (controller.signal.aborted) {
        throw new Error(state.cancelReason || "save-image was cancelled");
      }

      const data = bytes.toBase64();
      if (data.length > SAVE_IMAGE_MAX_BASE64) {
        throw new Error("Image exceeds the 16 MiB size limit");
      }
      return {
        data,
        size: bytes.byteLength,
        mimeType: detectedMime,
        naturalWidth: finalCheck.naturalWidth,
        naturalHeight: finalCheck.naturalHeight,
        source,
      };
    } finally {
      clearTimeout(timer);
      if (activeSaveImage === state) activeSaveImage = null;
    }
  }

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id !== browser.runtime.id) return;
    if (!msg || typeof msg.op !== "string") return;
    return (async () => {
      try {
        if (msg.op === "saveImage") {
          // Return flat primitive payload directly to avoid extra JSON.stringify/parse copies on large base64 strings.
          const v = await saveImage(msg.args);
          return { ok: true, v };
        }
        if (msg.op === "clickDownload") {
          // Return directly so any captured Uint8Array survives structured cloning without JSON stringify overhead.
          const v = await clickDownload(msg.args);
          return { ok: true, v };
        }
        if (msg.op === "abortDownload") {
          clearActiveDownload(msg.args?.requestId, msg.args?.reason || "Download aborted");
          return { ok: true, v: true };
        }
        if (msg.op === "abortSaveImage") {
          if (activeSaveImage && activeSaveImage.requestId === msg.args?.requestId) {
            activeSaveImage.abortedByPause = !!msg.args?.paused;
            activeSaveImage.cancelReason = msg.args?.reason || "save-image aborted";
            activeSaveImage.controller.abort(new Error(activeSaveImage.cancelReason));
          }
          return { ok: true, v: true };
        }
        let result;
        switch (msg.op) {
          case "extract":
            result = window.__ompExtract?.(msg.args) ?? null;
            break;
          case "snapshot":
            result = snapshot(msg.args);
            break;
          case "act": {
            // Capture before the input event, including sites that update synchronously.
            const watch = msg.args.watch;
            const before = watch ? regionText(waitRoot(watch)) : undefined;
            const description = await act(msg.args, msg.showCursor);
            result = watch ? { before, description } : description;
            break;
          }
          case "cursorCapture":
            if (msg.args.start) captures.add(msg.args.id);
            else captures.delete(msg.args.id);
            if (cursor) cursor.layer.hidden = captures.size > 0;
            result = true;
            break;
          case "check":
            if (msg.args.scope) result = checkRegion(msg.args);
            else if (msg.args.expectedUrl !== undefined && location.href !== msg.args.expectedUrl) result = { stale: true };
            else result = msg.args.anyOf ? checkAny(msg.args.anyOf, undefined, msg.args.waitId, msg.args.decodeTtlMs) : check(msg.args);
            break;
          case "clearImageWait":
            clearImageWait(msg.args?.waitId);
            result = true;
            break;
          case "prepareCrop":
            result = prepareCrop(msg.args);
            break;
          case "restoreCrop": {
            const moved = pendingCrops.get(msg.args.token);
            pendingCrops.delete(msg.args.token);
            if (moved) restoreCrop(moved);
            result = true;
            break;
          }
          case "pageRect":
            result = pageRect();
            break;
          default:
            throw new Error(`Unknown content op: ${msg.op}`);
        }
        return { ok: true, v: toJSONSafe(result) };
      } catch (e) {
        return { ok: false, e: String((e && e.message) || e) };
      }
    })();
  });

  window.__omp = { snapshot, resolve, act, check, pageRect, toJSONSafe, describe, querySelectorDeep, textContentDeep, eventCtor };
})();
true;
