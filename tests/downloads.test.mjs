import assert from "node:assert/strict";
import test from "node:test";
import { confirmClickDownload as confirm, sanitizeDownloadFilename } from "../firefox/downloads.js";

const target = {
  documentUrl: "https://example.test/exports?year=2026#files",
  expectedUrl: "https://example.test/archive.csv?a=1",
  clickedAt: Date.parse("2026-01-01T10:00:00Z"),
  incognito: false,
  cookieStoreId: "firefox-default",
};

function event() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (value) => { for (const listener of listeners) listener(value); },
    get size() { return listeners.size; },
  };
}

function firefox(onSearch = () => {}) {
  const items = new Map();
  const downloads = {
    onCreated: event(),
    onChanged: event(),
    onErased: event(),
    async search({ id }) {
      onSearch();
      return items.has(id) ? [items.get(id)] : [];
    },
  };
  return {
    click: (action, timeoutMs = 1500) => confirm(downloads, timeoutMs, async () => { action(); return target; }),
    create(id, fields = {}) {
      const item = {
        id, url: target.expectedUrl, referrer: target.documentUrl,
        startTime: new Date(target.clickedAt).toISOString(), incognito: false, cookieStoreId: "firefox-default",
        state: "in_progress", filename: `/Downloads/${id}.csv`, exists: false, fileSize: -1, bytesReceived: 0,
        ...fields,
      };
      items.set(id, item);
      downloads.onCreated.emit(item);
    },
    change(id, fields) {
      items.set(id, { ...items.get(id), ...fields });
      downloads.onChanged.emit({ id });
    },
    listeners: () => [downloads.onCreated.size, downloads.onChanged.size, downloads.onErased.size],
  };
}

const complete = { state: "complete", exists: true, fileSize: 8, bytesReceived: 10 };

test("confirms a fast completion during the click and ignores provably unrelated downloads", async () => {
  const browser = firefox();
  const result = await browser.click(() => {
    browser.create(1, { ...complete, referrer: "https://example.test/other" });
    browser.create(2, { ...complete, cookieStoreId: "firefox-container-1" });
    browser.create(3, { ...complete, startTime: new Date(target.clickedAt - 1).toISOString() });
    browser.create(4);
    browser.change(4, { ...complete, filename: "/Downloads/archive (2).csv" });
  });
  assert.deepEqual({ ...result }, {
    id: 4, path: "/Downloads/archive (2).csv", status: "complete", size: 8, bytesReceived: 10, error: null,
  });
  assert.deepEqual(browser.listeners(), [0, 0, 0]);
});

test("reports an interruption without claiming a completed file size", async () => {
  let onSearch;
  const searched = new Promise((resolve) => { onSearch = resolve; });
  const browser = firefox(onSearch);
  const pending = browser.click(() => browser.create(1));
  await searched;
  browser.change(1, { state: "interrupted", error: "NETWORK_FAILED", bytesReceived: 3 });
  const result = await pending;
  assert.deepEqual({ ...result }, {
    id: 1, path: "/Downloads/1.csv", status: "interrupted", size: null, bytesReceived: 3, error: "NETWORK_FAILED",
  });
});

test("does not return a fast completion if a second possible match appears just after clicking", async () => {
  const browser = firefox();
  const result = browser.click(() => browser.create(1, complete));
  await Promise.resolve();
  browser.create(2, complete);
  await assert.rejects(result, /Ambiguous Firefox download/);
  assert.deepEqual(browser.listeners(), [0, 0, 0]);
});

test("refuses an unattributed same-URL download even when it is the only one", async () => {
  const browser = firefox();
  await assert.rejects(browser.click(() => browser.create(1, { ...complete, referrer: undefined })), /Ambiguous Firefox download/);
});

test("times out without returning an unrelated completed download", async () => {
  const browser = firefox();
  await assert.rejects(browser.click(() => browser.create(1, { ...complete, referrer: "https://example.test/other" }), 30), /No confirmed Firefox download/);
  assert.deepEqual(browser.listeners(), [0, 0, 0]);
});

test("does not execute a second bridge click while a download is being attributed", async () => {
  const browser = firefox();
  const first = browser.click(() => browser.create(1, complete));
  let clicked = false;
  await assert.rejects(browser.click(() => { clicked = true; }), /already being confirmed/);
  assert.equal(clicked, false);
  assert.equal((await first).id, 1);
});

test("sanitizeDownloadFilename strips traversal, separators, control chars, and falls back by MIME type", () => {
  assert.equal(sanitizeDownloadFilename("../../.bashrc", "text/csv"), "bashrc");
  assert.equal(sanitizeDownloadFilename("C:\\Users\\evil\\report.csv", "text/csv"), "report.csv");
  assert.equal(sanitizeDownloadFilename("..//...", "text/csv"), "download.csv");
  assert.equal(sanitizeDownloadFilename("", "application/json; charset=utf-8"), "download.json");
  assert.equal(sanitizeDownloadFilename("usage:2026?.csv", "text/csv"), "usage_2026_.csv");
});

test("saves captured SPA blob download via downloads.download({ saveAs: false }) and revokes object URL", async () => {
  const items = new Map();
  const calls = [];
  const revoked = [];
  const downloads = {
    onCreated: event(),
    onChanged: event(),
    onErased: event(),
    async download(opts) {
      calls.push(opts);
      const id = 99;
      items.set(id, {
        id,
        url: opts.url,
        state: "complete",
        exists: true,
        filename: `/Downloads/${opts.filename}`,
        fileSize: 11,
        bytesReceived: 11,
        mime: "text/csv",
        error: null,
      });
      queueMicrotask(() => downloads.onChanged.emit({ id }));
      return id;
    },
    async search({ id }) {
      return items.has(id) ? [items.get(id)] : [];
    },
  };
  const urlApi = {
    createObjectURL: () => "blob:moz-extension://test/captured-1",
    revokeObjectURL: (u) => revoked.push(u),
  };

  const result = await confirm(
    downloads,
    1500,
    async () => ({
      documentUrl: "https://portal.example.test/usage",
      expectedUrl: null,
      clickedAt: Date.now(),
      incognito: false,
      cookieStoreId: "firefox-default",
      captured: {
        bytes: new TextEncoder().encode("date,cost\n1"),
        filename: "../usage.csv",
        mimeType: "text/csv",
        source: "blob",
      },
    }),
    { urlApi },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].saveAs, false);
  assert.equal(calls[0].conflictAction, "uniquify");
  assert.equal(calls[0].filename, "usage.csv");
  assert.deepEqual(revoked, ["blob:moz-extension://test/captured-1"]);
  assert.deepEqual(result, {
    id: 99,
    status: "complete",
    path: "/Downloads/usage.csv",
    size: 11,
    bytesReceived: 11,
    mimeType: "text/csv",
    error: null,
  });
  assert.deepEqual([downloads.onCreated.size, downloads.onChanged.size, downloads.onErased.size], [0, 0, 0]);
});

test("saves asynchronously captured SPA download delivered via capturedPromise", async () => {
  const items = new Map();
  let resolveCaptured;
  const capturedPromise = new Promise((resolve) => { resolveCaptured = resolve; });
  const downloads = {
    onCreated: event(),
    onChanged: event(),
    onErased: event(),
    async download(opts) {
      const id = 101;
      items.set(id, {
        id,
        url: opts.url,
        state: "complete",
        exists: true,
        filename: `/Downloads/${opts.filename}`,
        fileSize: 4,
        bytesReceived: 4,
        mime: "application/json",
        error: null,
      });
      return id;
    },
    async search({ id }) {
      return items.has(id) ? [items.get(id)] : [];
    },
  };
  const urlApi = { createObjectURL: () => "blob:moz-extension://test/async-1", revokeObjectURL: () => {} };

  const pending = confirm(
    downloads,
    1500,
    async () => ({
      documentUrl: "https://portal.example.test/usage",
      expectedUrl: null,
      clickedAt: Date.now(),
      incognito: false,
      cookieStoreId: "firefox-default",
    }),
    { capturedPromise, urlApi },
  );
  setTimeout(() => {
    resolveCaptured({
      bytes: new TextEncoder().encode("{}\n"),
      filename: "export.json",
      mimeType: "application/json",
      source: "blob",
    });
  }, 15);

  const result = await pending;
  assert.equal(result.id, 101);
  assert.equal(result.status, "complete");
  assert.equal(result.path, "/Downloads/export.json");
  assert.equal(result.mimeType, "application/json");
});

test("unscoped button fallback matches same-origin blob: and same-referrer https:, ignoring cross-origin blobs", async () => {
  const items = new Map();
  const downloads = {
    onCreated: event(),
    onChanged: event(),
    onErased: event(),
    async search({ id }) {
      return items.has(id) ? [items.get(id)] : [];
    },
  };
  const emit = (id, fields) => {
    const item = {
      id,
      startTime: new Date(target.clickedAt + 5).toISOString(),
      incognito: false,
      cookieStoreId: "firefox-default",
      state: "complete",
      filename: `/Downloads/${id}.csv`,
      exists: true,
      fileSize: 12,
      bytesReceived: 12,
      mime: "text/csv",
      ...fields,
    };
    items.set(id, item);
    downloads.onCreated.emit(item);
  };

  const result = await confirm(downloads, 1500, async () => {
    // Cross-origin blob and unattributed HTTP download must be ignored.
    emit(1, { url: "blob:https://other.test/1111", referrer: "" });
    emit(2, { url: "https://example.test/no-ref.csv", referrer: "" });
    emit(3, { url: "blob:https://example.test/2222", referrer: "" });
    return {
      documentUrl: "https://example.test/usage",
      expectedUrl: null,
      clickedAt: target.clickedAt,
      incognito: false,
      cookieStoreId: "firefox-default",
    };
  });

  assert.equal(result.id, 3);
  assert.equal(result.status, "complete");
  assert.equal(result.mimeType, "text/csv");

  // Timeout on unscoped button includes Save File dialog hint.
  await assert.rejects(
    confirm(downloads, 30, async () => ({
      documentUrl: "https://example.test/usage",
      expectedUrl: null,
      clickedAt: target.clickedAt,
      incognito: false,
      cookieStoreId: "firefox-default",
    })),
    /browser\.download\.useDownloadDir/,
  );
});
