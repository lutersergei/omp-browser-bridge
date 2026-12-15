// Loaded on the first extraction for a document, in the content-script isolated world.
(() => {
  if (typeof window.__ompExtract === "function") return;

  const PAGE_CHARS = 30_000;
  const isOverlay = node => node.hasAttribute?.("data-omp-agent-overlay");
  const isSelf = field => field === ":scope" || field === "";
  const ALLOWED_FIELD_KEYS = new Set(["selector", "attr", "prop"]);
  const isHtmlImg = node => node.localName === "img" && (!node.namespaceURI || node.namespaceURI === "http://www.w3.org/1999/xhtml");
  // Explicit read-only getters avoid arbitrary property lookup on DOM nodes.
  const PROP_READERS = Object.assign(Object.create(null), {
    naturalWidth: node => isHtmlImg(node) && typeof node.naturalWidth === "number" ? node.naturalWidth : null,
    naturalHeight: node => isHtmlImg(node) && typeof node.naturalHeight === "number" ? node.naturalHeight : null,
    complete: node => isHtmlImg(node) ? Boolean(node.complete) : null,
    currentSrc: node => isHtmlImg(node) ? (typeof node.currentSrc === "string" ? node.currentSrc : "") : null,
    rectWidth: node => typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect().width : null,
    rectHeight: node => typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect().height : null,
  });

  function selector(value, label) {
    if (typeof value !== "string" || !value.trim() || value.length > 1000) {
      throw new Error(`${label} must be a non-empty CSS selector (at most 1000 characters)`);
    }
    return value;
  }

  function integer(value, name, min, max) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be an integer from ${min} to ${max}`);
    }
  }

  function extract({ kind, selector: target, tableIndex, fields, frameSelector, offset = 0, limit = 25, maxTextChars = 160 } = {}) {
    selector(target, "selector");
    integer(offset, "offset", 0, Number.MAX_SAFE_INTEGER);
    integer(limit, "limit", 1, 100);
    integer(maxTextChars, "maxTextChars", 1, 256);

    let root = document;
    if (frameSelector !== undefined) {
      const frame = document.querySelector(selector(frameSelector, "frameSelector"));
      if (!frame) throw new Error(`No frame matches frameSelector ${frameSelector}`);
      root = frame.contentDocument;
      if (!root) throw new Error(`Cannot access frame document for ${frameSelector} (cross-origin or sandboxed)`);
    }

    let truncated = false;
    function clip(value) {
      if (value.length > maxTextChars) {
        truncated = true;
        return `${value.slice(0, maxTextChars - 1)}…`;
      }
      return value;
    }
    function readText(node) {
      return clip((node.innerText ?? node.textContent ?? "").replace(/\s+/g, " ").trim());
    }
    function page(nodes, key, read) {
      const records = [];
      let remaining = PAGE_CHARS;
      const end = Math.min(nodes.length, offset + limit);
      for (let i = offset; i < end; i++) {
        truncated = false;
        const record = read(nodes[i], i);
        const size = record === null ? Infinity : JSON.stringify(record).length + 1;
        if (size > remaining) {
          if (!records.length) throw new Error(`Record ${i} exceeds the page budget${kind === "items" ? "; request fewer or smaller fields" : ""}`);
          break;
        }
        remaining -= size;
        records.push(record);
      }
      const next = offset + records.length;
      return { kind, offset, total: nodes.length, nextOffset: next < nodes.length ? next : null, [key]: records };
    }

    if (kind === "table") {
      if (fields !== undefined) throw new Error("fields is only supported for kind items");
      if (tableIndex === undefined) tableIndex = 0;
      integer(tableIndex, "tableIndex", 0, Number.MAX_SAFE_INTEGER);
      // The matching tables need not be siblings (e.g. GitHub wraps each table).
      let table;
      let matchedTables = 0;
      for (const match of root.querySelectorAll(target)) {
        if (match.localName !== "table" || !match.rows || isOverlay(match)) continue;
        if (matchedTables === tableIndex) table = match;
        matchedTables++;
      }
      if (!matchedTables) throw new Error(`Selector ${target} must match an HTML table`);
      if (!table) throw new Error(`tableIndex ${tableIndex} out of range: ${matchedTables} matching tables (0 to ${matchedTables - 1})`);
      const result = page(table.rows, "rows", (row, index) => {
        const cells = [];
        let remaining = PAGE_CHARS - 256;
        let attributeChars = 0;
        for (const cell of row.cells) {
          const parsed = {
            text: readText(cell),
            header: cell.localName === "th",
            rowSpan: cell.rowSpan,
            colSpan: cell.colSpan,
          };
          remaining -= JSON.stringify(parsed).length + 1;
          if (remaining < 0) {
            truncated = true;
            break;
          }
          // Preserve header associations intact. An oversized record must page or fail, not lose cells.
          for (const name of ["id", "scope", "headers"]) {
            const value = cell.getAttribute(name);
            if (value === null) continue;
            attributeChars += value.length;
            if (attributeChars > PAGE_CHARS) return null;
            parsed[name] = value;
          }
          cells.push(parsed);
        }
        // Cell array order is DOM order, not a flattened grid. In particular rowSpan: 0 spans the remaining row group.
        return { index, section: row.parentElement.localName, sectionRow: row.sectionRowIndex, cellCount: row.cells.length, cells, truncated };
      });
      return { matchedTables, tableIndex, ...result };
    }

    if (kind === "items") {
      if (tableIndex !== undefined) throw new Error("tableIndex is only supported for kind table");
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("items requires fields as a name-to-selector object");
      const entries = Object.entries(fields);
      if (entries.length < 1 || entries.length > 16) throw new Error("items requires 1 to 16 fields");
      const probe = root.createElement("div");
      const columns = entries.map(([name, field]) => {
        if (!name.trim() || name.length > 32) throw new Error("Field names must contain 1 to 32 characters");
        const text = typeof field === "string";
        if (!text) {
          if (!field || typeof field !== "object" || Array.isArray(field)) {
            throw new Error(`Field ${name} must be a CSS selector string or descriptor object`);
          }
          for (const key of Object.keys(field)) {
            if (!ALLOWED_FIELD_KEYS.has(key)) {
              throw new Error(`Field ${name} has unknown key ${JSON.stringify(key)}, expected: selector, attr, prop`);
            }
          }
        }
        const css = text ? field : (field.selector === undefined ? ":scope" : field.selector);
        const attr = text ? undefined : field.attr;
        const prop = text ? undefined : field.prop;
        if (!text) {
          const hasAttr = attr !== undefined;
          const hasProp = prop !== undefined;
          if (hasAttr === hasProp) throw new Error(`Field ${name} requires either attr or prop`);
          if (hasAttr && (typeof attr !== "string" || !attr || /[\p{Cc} "'<>/=]/u.test(attr))) {
            throw new Error(`Field ${name} requires a valid attribute name`);
          }
          if (hasProp && (typeof prop !== "string" || !Object.hasOwn(PROP_READERS, prop))) {
            throw new Error(`Field ${name} has unknown prop ${JSON.stringify(prop)}, expected: ${Object.keys(PROP_READERS).join(", ")}`);
          }
        }
        if (!isSelf(css)) probe.querySelector(selector(css, `Field ${name}`));
        return { name, css, attr, prop };
      });
      const nodes = root.querySelectorAll(target);
      const items = Array.prototype.some.call(nodes, isOverlay) ? Array.prototype.filter.call(nodes, node => !isOverlay(node)) : nodes;
      return page(items, "items", (item, index) => {
        const values = Object.create(null);
        for (const { name, css, attr, prop } of columns) {
          const match = isSelf(css) ? item : item.querySelector(css);
          if (!match || isOverlay(match)) values[name] = null;
          else if (prop !== undefined) values[name] = PROP_READERS[prop](match);
          else if (attr === undefined) values[name] = readText(match);
          else {
            if (match.type === "password" && attr.toLowerCase() === "value") throw new Error("Cannot inspect password values");
            // Keep relative URLs, whitespace and empty attributes intact. Never return a clipped URL.
            values[name] = match.getAttribute(attr);
          }
        }
        return { index, fields: values, truncated };
      });
    }

    throw new Error("kind must be table or items");
  }

  window.__ompExtract = extract;
})();
true;
