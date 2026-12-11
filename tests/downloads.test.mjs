import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../firefox/downloads.js", import.meta.url), "utf8");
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
  const confirm = runInNewContext(`${script}\nconfirmClickDownload`, { setTimeout, clearTimeout, URL });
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
