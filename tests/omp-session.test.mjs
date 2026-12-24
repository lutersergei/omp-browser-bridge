import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { installHost } from "../scripts/install-host.mjs";

// The native host still runs on Node 18; the OMP extension itself is TypeScript.
const pluginTest = (name, fn) => test(name, { skip: !process.features.typescript }, fn);
const tab = (id, title) => ({ id, title, url: `https://example.test/${id}`, windowId: 1, active: false, agent: false });

function profile(browserSession, tabs, content = () => "Page text") {
  return {
    calls: [],
    closed: false,
    close() {
      this.closed = true;
      this.events.onClose(this);
    },
    async call(method, params) {
      if (method === "ping") return { browserSession, version: "test", tabHandoff: true, ...this.capabilities };
      if (method === "registerSession") {
        this.label = params.label;
        return {};
      }
      this.calls.push({ method, ...params });
      if (method === "tabs" && params.action === "list") return tabs;
      if (method === "tabs" && params.action === "info") return tabs.find(t => t.id === params.tabId);
      if (method === "stageFile") return this.stage?.(params);
      if (method === "act") return this.act(params);
      if (method === "extract") return this.extract(params);
      if (method === "screenshot") return this.screenshot(params);
      if (method === "saveImage") return this.saveImage(params);
      if (method === "snapshot") {
        const t = tabs.find(t => t.id === params.tabId);
        const body = content(t);
        const { offset = 0, maxChars = 10_000 } = params;
        const end = offset + maxChars;
        return {
          ...t, text: body.slice(offset, end), documentId: "doc", offset, total: body.length,
          nextOffset: end < body.length ? end : null, refs: 0, scroll: { y: 0, height: 100, viewport: 100 },
        };
      }
      throw new Error(`Unexpected request: ${method} ${params.action ?? ""}`);
    },
  };
}

async function openPlugin(t, ...profiles) {
  const { default: extension } = await import("../omp/index.ts");
  const { FirefoxBridge, explainBridgeAbsence } = await import("../omp/client.ts");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-session-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  await installHost({ home, runtime: "node", silent: true, skipRegistry: true });
  t.mock.method(FirefoxBridge, "connect", async events => {
    const browser = profiles.shift();
    assert.ok(browser, "Unexpected bridge connection");
    browser.events = events;
    return browser;
  });

  const statuses = new EventEmitter();
  const notices = [];
  const ctx = {
    cwd: path.join(home, `${"p".repeat(39)}🪐Overflow`),
    sessionManager: { getSessionName: () => `${"s".repeat(99)}🦊Overflow` },
    ui: { setStatus: (_key, status) => statuses.emit(String(status)), notify: message => notices.push(message) },
  };
  const tools = new Map();
  const hooks = new Map();
  let command;
  // Only expose constructors and modifiers available on OMP's pi.zod.
  const build = () => schema;
  const schema = { int: build, min: build, max: build, default: build, optional: build, describe: build };
  const zod = {
    object: () => ({ strict: build }),
    string: build, boolean: build, number: build, unknown: build, enum: build,
    array: build, record: build, union: build,
  };
  extension({
    zod, registerFlag() {}, on: (name, fn) => hooks.set(name, fn),
    registerTool: tool => tools.set(tool.name, tool), registerCommand: (_name, c) => { command = c.handler; },
    getActiveTools: () => [], setActiveTools() {},
  });
  t.after(() => hooks.get("session_shutdown")());
  await command("on", ctx);
  assert.match(notices.at(-1), /Firefox control on/);
  return {
    statuses, home, explainBridgeAbsence,
    run: (tool, args = {}) => tools.get(`firefox_${tool}`).execute("test", args, undefined, undefined, ctx),
  };
}

const output = result => result.content[0].text;
const body = result => output(result).slice(output(result).indexOf("\n\n") + 2);

pluginTest("a colliding numeric ID is stale after automatic reconnect until rediscovered", async t => {
  const previous = profile("previous", [tab(7, "Old profile")], () => "old page");
  const current = profile("current", [tab(7, "New profile"), tab(8, "Handed off")], t => t.title);
  const { run, statuses } = await openPlugin(t, previous, current);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await run("tabs");
  assert.equal(body(await run("snapshot", { tabId: 7 })), "old page");

  const ready = once(statuses, "firefox: on");
  previous.close();
  t.mock.timers.tick(2_000);
  await ready;
  await assert.rejects(run("snapshot", { tabId: 7 }), /Unknown tab ID 7/);
  await assert.rejects(run("tabs", { action: "open", tabId: 7, target: "New profile" }), /Unknown tab ID 7/);
  assert.deepEqual(current.calls, []);

  assert.equal(current.events.onTabHandoff(current, 8, "Handed off"), true);
  assert.equal(body(await run("snapshot")), "Handed off");
  assert.equal(body(await run("snapshot", { tabId: 8 })), "Handed off");
  await assert.rejects(run("snapshot", { tabId: 7 }), /Unknown tab ID 7/);
  await run("tabs");
  assert.equal(body(await run("snapshot", { tabId: 7 })), "New profile");
});

pluginTest("an error message from the page cannot clear a live tab by imitating TAB_CLOSED", async t => {
  let fail = false;
  const current = profile("current", [tab(7, "Search")], () => {
    if (fail) throw new Error("TAB_CLOSED: page error");
    return "Still here";
  });
  const { run } = await openPlugin(t, current);
  await run("tabs");
  await run("snapshot", { tabId: 7 });
  fail = true;
  await assert.rejects(run("snapshot"), /page error/);
  fail = false;
  assert.equal(body(await run("snapshot")), "Still here");
});

pluginTest("closing a tab after the last click clears selection without selecting a namesake or inventing a failed step", async t => {
  const current = profile("current", [tab(7, "Search"), tab(8, "Search")]);
  const { run } = await openPlugin(t, current);
  await run("tabs");
  await run("snapshot", { tabId: 7 });
  current.act = () => ({ steps: ["click Done"], code: "TAB_CLOSED", error: "TAB_CLOSED", tabError: "TAB_CLOSED" });
  const result = await run("act", { snapshot: true, steps: [{ action: "click", ref: 1 }] });
  assert.equal(result.details.code, "TAB_CLOSED");
  assert.equal(result.details.failedStep, undefined);
  assert.match(output(result), /1\. click Done/);
  await assert.rejects(run("snapshot"), /No current tab/);
  await assert.rejects(run("snapshot", { tabId: 7 }), /Unknown tab ID 7/);
  assert.equal(body(await run("snapshot", { tabId: 8 })), "Page text");
});

pluginTest("a failed follow-up snapshot cannot erase a wait timeout and completed steps", async t => {
  const current = profile("current", [tab(7, "Search")], () => { throw new Error("frame removed"); });
  const { run } = await openPlugin(t, current);
  await run("tabs");
  current.act = () => ({ steps: ["click button", "fill input"], failedStep: 3, error: "wait timed out" });
  const result = await run("act", { tabId: 7, snapshot: true, steps: [
    { action: "click", selector: "#open" }, { action: "fill", selector: "#q", value: "search" },
    { action: "wait", text: "done" },
  ] });
  assert.equal(result.details.failedStep, 3);
  assert.deepEqual(result.details.steps, ["click button", "fill input"]);
  assert.match(output(result), /failedStep: 3.*timed out/);
  assert.match(output(result), /1\. click button\n2\. fill input/);
  assert.match(output(result), /Snapshot unavailable.*frame removed/);
});

pluginTest("disconnecting during upload cannot stage the remaining files or act in another profile", async t => {
  const previous = profile("previous", [tab(7, "Old profile")]);
  const current = profile("current", [tab(7, "New profile")]);
  const { run, home } = await openPlugin(t, previous, current);
  const files = [path.join(home, "a.txt"), path.join(home, "b.txt")];
  await Promise.all(files.map(file => fs.writeFile(file, file)));
  await run("tabs");
  let refresh;
  previous.stage = () => {
    // Let the first stage RPC settle, then reconnect while the next file is being read.
    queueMicrotask(() => queueMicrotask(() => {
      previous.close();
      refresh = run("tabs");
    }));
  };
  await assert.rejects(run("act", { tabId: 7, steps: [{ action: "upload", selector: "input[type=file]", files }] }), /Firefox disconnected during the request/);
  await refresh;
  assert.deepEqual(previous.calls.filter(c => c.method === "stageFile").map(c => c.name), ["a.txt"]);
  assert.deepEqual(current.calls, [{ method: "tabs", action: "list" }]);
});

pluginTest("open disambiguates by tabId and refuses a target mismatch without opening a new tab", async t => {
  const current = profile("current", [tab(7, "Order North"), tab(8, "Order South")], t => t.title);
  const { run } = await openPlugin(t, current);
  const open = args => run("tabs", { action: "open", url: "https://example.test/fallback", ...args });
  await assert.rejects(open({ target: "Order" }), /Multiple tabs match/);
  assert.match(output(await open({ target: "Order", tabId: 8 })), /Borrowed.*\n.*tab 8/);
  assert.equal(body(await run("snapshot")), "Order South");
  await assert.rejects(open({ target: "North", tabId: 8 }), /Tab 8 does not match target/);
  await assert.rejects(open({ target: "Missing", tabId: 8 }), /Tab 8 does not match target/);
  assert.equal(body(await run("snapshot")), "Order South");
  assert.ok(current.calls.every(c => c.action !== "open"));
});

pluginTest("snapshot diff accounts for its heading and resumes a large full window at the displayed offset", async t => {
  let page = "a".repeat(20_000);
  const current = profile("current", [tab(7, "Heading ".repeat(20))], () => page);
  const { run } = await openPlugin(t, current);
  await run("tabs");
  const snapshot = (args = {}) => run("snapshot", { tabId: 7, maxChars: 40_000, diff: true, ...args });
  await snapshot({ diff: false });

  // Removed + added lines fit by themselves, but not underneath the heading.
  page = "b".repeat(19_960);
  assert.equal(body(await snapshot()), page);
  assert.match(body(await snapshot()), /No changes/);

  // The full current window also exceeds the output budget once the heading is added.
  page = `${"🦊".repeat(19_980)}\nLast unread line`;
  const first = await snapshot();
  const next = first.details.nextOffset;
  assert.ok(next > 0 && next < page.length);
  assert.match(output(first), new RegExp(`chars 0-${next} of ${page.length}; more with offset=${next}`));
  assert.ok(output(first).length <= 40_000);
  assert.equal(body(first), page.slice(0, next));
  assert.equal(next % 2, 0, "Do not split an emoji in the middle");
  assert.equal(output(await snapshot()), output(first), "The incomplete output must not become the baseline");
  const last = await snapshot({ offset: next, diff: false });
  assert.equal(last.details.nextOffset, null);
  assert.equal(body(first) + body(last), page);
});

pluginTest("handoff registration preserves Unicode at both label boundaries", async t => {
  const current = profile("current", []);
  await openPlugin(t, current);
  assert.equal(current.label, `${"s".repeat(99)}🦊 — ${"p".repeat(39)}🪐 (PID ${process.pid})`);
});

pluginTest("a registered host with no bridge directs the user to the signed Zen XPI", async t => {
  const current = profile("current", []);
  const previousSocketDir = process.env.OMP_FIREFOX_DIR;
  delete process.env.OMP_FIREFOX_DIR;
  t.after(() => { if (previousSocketDir !== undefined) process.env.OMP_FIREFOX_DIR = previousSocketDir; });
  const { explainBridgeAbsence } = await openPlugin(t, current);
  const guidance = await explainBridgeAbsence(false);
  assert.match(guidance, /signed "OMP Bridge for Zen \(lutersergei\)" XPI from https:\/\/github\.com\/lutersergei\/omp-browser-bridge\/releases/);
  assert.doesNotMatch(guidance, /AMO|about:debugging|store/i);
});

pluginTest("firefox_screenshot surfaces clipping and compression warnings and omits unknown fields on old add-ons", async t => {
  const current = profile("current", [tab(7, "Scan Viewer")]);
  const { run } = await openPlugin(t, current);
  await run("tabs");

  current.screenshot = () => ({
    dataUrl: "data:image/jpeg;base64,AAAA",
    rect: { x: 100, y: 120, width: 900.2, height: 600.4 },
    elementRect: { x: 100, y: -1280, width: 900.2, height: 2400 },
    clipped: true,
    format: "jpeg",
    quality: 70,
    scale: 0.5,
  });
  const clipped = await run("screenshot", { tabId: 7, selector: "#imgPage" });
  assert.equal(output(clipped), "Screenshot of tab 7, 900x600 CSS px. Clipped from 900x2400. JPEG quality 70, scale 0.5.");
  assert.deepEqual(clipped.details, {
    tabId: 7,
    format: "jpeg",
    rect: { x: 100, y: 120, width: 900.2, height: 600.4 },
    elementRect: { x: 100, y: -1280, width: 900.2, height: 2400 },
    clipped: true,
    quality: 70,
    scale: 0.5,
  });

  // Old add-on response: no clipped/scale/quality synthesized.
  current.screenshot = () => ({ dataUrl: "data:image/png;base64,AAAA", rect: null });
  const legacy = await run("screenshot", { tabId: 7 });
  assert.equal(output(legacy), "Screenshot of tab 7 viewport");
  assert.deepEqual(legacy.details, { tabId: 7, format: "png", rect: null });
  assert.equal("clipped" in legacy.details, false);
  assert.equal("scale" in legacy.details, false);
});

pluginTest("OMP tools reject image waits and property extraction before RPC on an old add-on", async t => {
  const old = profile("old", [tab(7, "Viewer")]);
  old.capabilities = { waitAnyOf: true, extractAttributes: true };
  const { run } = await openPlugin(t, old);
  await run("tabs");
  old.calls.length = 0;

  await assert.rejects(
    run("act", {
      tabId: 7,
      steps: [
        { action: "click", selector: "#next" },
        { action: "wait", anyOf: [{ name: "err", selector: ".err" }, { name: "ok", selector: "#img", image: "decoded" }] },
      ],
    }),
    /Update the Firefox add-on to wait for decoded images/,
  );
  await assert.rejects(
    run("extract", { tabId: 7, kind: "items", selector: "#img", fields: { nw: { prop: "naturalWidth" } } }),
    /Update the Firefox add-on to extract element properties/,
  );
  await assert.rejects(
    run("act", { tabId: 7, steps: [{ action: "blur", selector: "#zoom" }] }),
    /Update the Firefox add-on to use blur/,
  );
  await assert.rejects(
    run("save_image", { tabId: 7, selector: "#imgPage" }),
    /Update the Firefox add-on to use save-image/,
  );
  assert.deepEqual(old.calls, []);
});

pluginTest("firefox_save_image writes verified bytes to a private temp file without embedding image content in LLM output", async t => {
  const current = profile("current", [tab(7, "Archive Viewer")]);
  current.capabilities = { saveImage: true };
  const { run } = await openPlugin(t, current);
  await run("tabs");

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  current.saveImage = () => ({
    data: pngBytes.toString("base64"),
    size: pngBytes.length,
    mimeType: "image/png",
    naturalWidth: 3617,
    naturalHeight: 2985,
    source: "http",
  });
  const res = await run("save_image", { tabId: 7, selector: "#imgPage" });
  const savedPath = res.details.path;
  t.after(() => fs.rm(path.dirname(savedPath), { recursive: true, force: true }));

  assert.equal(res.content.length, 1);
  assert.equal(res.content[0].type, "text");
  assert.match(output(res), /Saved image\/png \(3617x2985, 12 bytes, http\)/);
  assert.equal(res.details.status, "complete");
  assert.equal(res.details.mimeType, "image/png");
  assert.deepEqual(await fs.readFile(savedPath), pngBytes);
  assert.equal((await fs.stat(savedPath)).mode & 0o777, 0o600);

  // Mismatched binary signature is rejected before writing.
  current.saveImage = () => ({
    data: Buffer.from("not-a-png").toString("base64"),
    size: 9,
    mimeType: "image/png",
    naturalWidth: 10,
    naturalHeight: 10,
    source: "http",
  });
  await assert.rejects(run("save_image", { tabId: 7, selector: "#imgPage" }), /do not match the declared MIME type/);
});
