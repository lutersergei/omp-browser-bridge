import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

// Browser globals missing from the Node 18 test runner.
globalThis.crypto ??= webcrypto;
globalThis.navigator ??= { userAgent: "Firefox" };

function mockDelay(t) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const legacy = major < 20 || (major === 20 && minor < 11) || (major === 21 && minor < 2);
  t.mock.timers.enable(legacy ? ["setTimeout"] : { apis: ["setTimeout"] });
}
let instance = 0;
test.afterEach(() => {
  delete globalThis.browser;
  delete globalThis.document;
});

// Enter through the native message listener, without either client's preflight.
async function extension(url, sendMessage) {
  const noop = () => {};
  const event = { addListener: noop, removeListener: noop };
  let request, command, seq = 0;
  const replies = new Map();
  const port = {
    onMessage: { addListener: fn => { request = fn; } }, onDisconnect: event,
    postMessage: message => { if (message.type === "response") replies.set(message.id, message); },
  };
  const browser = {
    runtime: {
      getManifest: () => ({}), connectNative: () => port, onConnect: event, onMessage: event,
      sendMessage: async () => {},
    },
    storage: { local: { get: async defaults => defaults, set: async () => {} }, onChanged: event },
    commands: { onCommand: { addListener: fn => { command = fn; } } },
    downloads: { onCreated: event, onChanged: event, onErased: event },
    browserAction: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    tabs: {
      get: async id => ({ id, url }), sendMessage,
      onUpdated: event, onRemoved: event, onCreated: event, onActivated: event,
    },
  };
  globalThis.browser = browser;
  globalThis.document = { createElement: () => ({ querySelector: noop }) };
  await import(`../firefox/background.js?instance=${++instance}`);
  const clients = clientIds => request({ type: "clients", clientIds, count: clientIds?.length ?? 1, sessions: [] });
  await clients([1]);
  const call = async (method, params, clientId = 1) => {
    const id = ++seq;
    await request({ type: "request", id, clientId, method, params: { tabId: 7, ...params } });
    return replies.get(id);
  };
  return { act: (...steps) => call("act", { steps }), call, clients, tabs: browser.tabs, pause: () => command("toggle-pause") };
}

test("a non-final alternative wait rejects the entire native batch before the first action", async () => {
  const actions = [];
  const { act } = await extension("https://example.test/", async (_id, msg) => {
    actions.push(msg.op);
    return { ok: true, v: "changed" };
  });
  const fill = { action: "fill", selector: "input", value: "new" };
  const wait = { action: "wait", anyOf: [{ name: "ok", url: "example" }, { name: "error", selector: "#error" }] };
  const response = await act(fill, wait, fill);
  assert.deepEqual(actions, []);
  assert.equal(response.ok, false);
  assert.match(response.error, /must be the last step/);
});

test("URL-only waits and a winning URL before DOM alternatives need no page permissions", async () => {
  let attempts = 0;
  const { act } = await extension("about:preferences", async () => { attempts++; throw new Error("privileged page"); });
  const settings = { name: "settings", url: "about:preferences" };
  const login = { name: "login", url: "/login" };
  for (const [anyOf, name] of [
    [[login, settings], "settings"],
    [[{ ...login, gone: true }, settings], "login"],
    [[{ ...login, selector: "form" }, settings, { name: "other", text: "other" }], "settings"],
  ]) {
    const response = await act({ action: "wait", anyOf, timeoutMs: 0 });
    assert.equal(response.result.matched, name);
  }
  assert.equal(attempts, 0);
});

test("a delay waits before dispatching the next action without probing the page", async t => {
  const operations = [];
  const { act } = await extension("https://example.test/", async (_, { op }) => {
    operations.push(op);
    return { ok: true, v: "input" };
  });
  mockDelay(t);

  const reply = act({ action: "wait", delayMs: 20 }, { action: "fill", selector: "#title", value: "New" });
  t.mock.timers.tick(19);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(operations, []);

  t.mock.timers.tick(1);
  assert.deepEqual((await reply).result.steps, ["wait ✓", "fill input"]);
  assert.deepEqual(operations, ["act"]);
});

test("Pause cancels a delay immediately and Resume does not dispatch the next action", async t => {
  const operations = [];
  const { act, pause } = await extension("https://example.test/", async (_, { op }) => {
    operations.push(op);
    return { ok: true, v: "input" };
  });
  mockDelay(t);

  const reply = act({ action: "wait", delayMs: 5_000 }, { action: "fill", selector: "#title", value: "New" });
  pause();
  pause();

  const response = await Promise.race([reply, new Promise(resolve => setImmediate(resolve))]);
  assert.ok(response, "Pause must settle the request without waiting for the timer");
  assert.equal(response.result.failedStep, 1);
  assert.deepEqual(response.result.steps, []);
  assert.match(response.result.error, /paused/);

  t.mock.timers.tick(5_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(operations, []);
});

test("a departing CLI cancels only its own delayed action; an old host refuses before dispatch", async t => {
  const sent = [];
  const { call, clients } = await extension("https://example.test/", async (_, { args }) => {
    sent.push(args.value);
    return { ok: true, v: "input" };
  });
  mockDelay(t);
  const delay = { action: "wait", delayMs: 400 };
  const fill = value => ({ action: "fill", selector: "#title", value });
  await clients([1, 2]);
  assert.equal((await call("ping", {})).result.delayMs, true);
  const first = call("act", { steps: [delay, fill("abandoned")] }, 1);
  const second = call("act", { steps: [delay, fill("kept")] }, 2);
  await clients([2]);
  t.mock.timers.tick(400);
  assert.match((await first).result.error, /Client disconnected/);
  assert.equal((await second).result.error, undefined);
  await clients(undefined);
  assert.equal((await call("ping", {})).result.delayMs, false);
  assert.match((await call("act", { steps: [fill("old"), delay] })).error, /native host/);
  assert.deepEqual(sent, ["kept"]);
});

test("a delay does not succeed if the target tab closes before it ends", async t => {
  const operations = [];
  const { act, tabs } = await extension("https://example.test/", async (_, { op }) => {
    operations.push(op);
    return { ok: true, v: "input" };
  });
  mockDelay(t);

  const reply = act({ action: "wait", delayMs: 0 }, { action: "fill", selector: "#title", value: "New" });
  tabs.get = async () => { throw new Error("Invalid tab ID: 7"); };
  t.mock.timers.tick(1);

  const { result } = await reply;
  assert.equal(result.failedStep, 1);
  assert.deepEqual(result.steps, []);
  assert.deepEqual(operations, []);
});

test("zero timeout checks once even when the response is asynchronous and keeps DOM priority over a URL", async () => {
  let calls = 0;
  const { act } = await extension("https://example.test/checkout", async (_id, { args }) => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 8));
    if (!args.anyOf) return { ok: true, v: args.selector === "#ready" };
    return { ok: true, v: { matched: args.anyOf[0].selector === "#ready" ? "ready" : null } };
  });
  const wait = { action: "wait", timeoutMs: 0 };
  const ready = { name: "ready", selector: "#ready", url: "/checkout" };
  const url = { name: "checkout", url: "/checkout" };
  assert.equal((await act({ ...wait, anyOf: [ready, url] })).result.matched, "ready");
  assert.equal((await act({ ...wait, anyOf: [{ ...ready, selector: "#later" }, url] })).result.matched, "checkout");
  assert.equal((await act({ ...wait, selector: "#ready" })).result.steps[0], "wait ✓");
  assert.match((await act({ ...wait, selector: "#later" })).result.error, /wait timed out after 0ms/);
  assert.equal(calls, 4);
});

test("bad native steps, alternatives and timers never run the first click", async () => {
  const calls = [];
  const { act, call } = await extension("https://example.test/", async (_, msg) => {
    calls.push(msg.op);
    return { ok: true, v: "clicked" };
  });
  const click = { action: "click", selector: "#save" };
  for (const [step, reason] of [
    [{ action: "press", key: "Enter" }, /unknown field/],
    [{ action: "fill", selector: "#title" }, /needs value/],
    [{ action: "wait", anyOf: [{ name: "ok" }, { name: "error", text: "error" }] }, /needs selector/],
    [{ action: "wait", anyOf: [{ name: "ok", text: "yes" }, { name: "ok", text: "no" }] }, /unique name/],
    [{ action: "upload", selector: "#file", files: ["missing"] }, /Staged upload/],
    [{ action: "scroll", value: "sideways" }, /scroll needs/],
  ]) assert.match((await act(click, step)).error, reason);
  assert.match((await call("act", { steps: [click], timeoutMs: "5s" })).error, /timeoutMs/);
  assert.deepEqual(calls, []);
  const clear = await act({ action: "fill", selector: "#title", value: "" });
  assert.equal(clear.ok, true);
  assert.deepEqual(calls, ["act"]);
});

test("pause during content injection stops a pending download before the click", async () => {
  let sends = 0;
  const { call, tabs, pause } = await extension("https://example.test/", async () => {
    sends++;
    throw new Error("Receiving end does not exist");
  });
  tabs.executeScript = async () => pause();
  const reply = await call("download", { selector: "#archive" });
  assert.match(reply.error, /paused/);
  assert.equal(sends, 1);
});

test("navigation during a DOM check invalidates even the URL fallback", async () => {
  const old = "https://example.test/old";
  const { act } = await extension(old, async (_, { args }) => {
    assert.equal(args.expectedUrl, old);
    return { ok: true, v: { stale: true } };
  });
  const both = { url: "/old", selector: "#ready" };
  for (const condition of [both, { anyOf: [{ name: "ready", ...both }, { name: "old", url: "/old" }] }]) {
    const response = await act({ action: "wait", timeoutMs: 0, ...condition });
    assert.match(response.result.error, /wait timed out/);
  }
});

test("stale results never confirm a search and timeouts preserve the completed prefix", async () => {
  const actions = [];
  let current = "Previous";
  const { act } = await extension("https://example.test/", async (_, { op, args }) => {
    if (op === "check") return { ok: true, v: { state: "ready", matched: "results", current } };
    actions.push(args.action);
    if (args.action === "click") return { ok: true, v: "open" };
    assert.equal(args.watch.scope, "#results");
    return { ok: true, v: { description: "input", before: "Previous" } };
  });
  const click = { action: "click", selector: "#open" };
  const fill = { action: "fill", selector: "#q", value: "new" };
  const wait = { action: "wait", scope: "#results", changed: true, timeoutMs: 0,
    anyOf: [{ name: "results", selector: ".item" }, { name: "empty", selector: ".empty" }] };
  const failure = (await act(click, fill, wait)).result;
  assert.equal(failure.failedStep, 3);
  assert.deepEqual(failure.steps, ["click open", "fill input"]);
  assert.deepEqual(actions, ["click", "fill"]);
  assert.match(failure.error, /timed out.*unchanged/);
  assert.equal(failure.matched, undefined);

  current = "New";
  const success = (await act(fill, wait)).result;
  assert.equal(success.matched, "results");
  assert.equal(success.failedStep, undefined);
});

test("a missing named target blocks the next action even on a matching URL", async () => {
  const actions = [];
  const { act } = await extension("https://example.test/dashboards", async (_, { op, args }) => {
    if (op === "act") actions.push(args.action);
    return { ok: true, v: args.role === "menuitem" && args.exactName === "Import" };
  });
  const wait = { action: "wait", role: "menuitem", exactName: "Import", url: "/dashboards", timeoutMs: 0 };
  const click = { action: "click", ref: 12 };
  assert.equal((await act({ ...wait, exactName: "Other" }, click)).result.failedStep, 1);
  assert.deepEqual(actions, []);
  assert.equal((await act(wait, click)).result.error, undefined);
  assert.deepEqual(actions, ["click"]);
});

test("closed tab preserves the completed prefix, and page errors cannot impersonate browser errors", async () => {
  const { act, call, tabs } = await extension("https://example.test/", async () => ({ ok: false, e: "Invalid tab ID: 7" }));
  const pageError = await call("snapshot", {});
  assert.equal(pageError.error, "Invalid tab ID: 7");
  assert.equal(pageError.code, undefined);
  let sent = 0;
  tabs.get = async () => { throw new Error("Invalid tab ID: 7"); };
  tabs.sendMessage = async () => {
    if (++sent === 1) return { ok: true, v: "first" };
    throw new Error("Invalid tab ID: 7");
  };
  const step = { action: "focus", ref: 2 };
  const { result } = await act(step, step, step);
  assert.equal(result.code, "TAB_CLOSED");
  assert.equal(result.failedStep, 2);
  assert.deepEqual(result.steps, ["focus first"]);
  assert.equal(sent, 2);
  assert.equal((await call("snapshot", {})).code, "TAB_CLOSED");
});

test("a later timeout and unavailable tab do not erase per-step scroll positions", async () => {
  const scroll = { ref: 9, scrollY: 250, maxScrollY: 500, atEnd: false, settled: true };
  const { act, tabs } = await extension("https://example.test/", async (_, { op }) => ({
    ok: true, v: op === "act" ? { description: "list", scroll } : false,
  }));
  tabs.get = async () => { throw new Error("tab closed"); };
  const { result } = await act({ action: "scroll" }, { action: "wait", selector: "#missing", timeoutMs: 0 });
  assert.equal(result.failedStep, 2);
  assert.deepEqual(result.scrolls, [{ step: 1, ...scroll }]);
  assert.match(result.error, /wait timed out/);
  assert.match(result.tabError, /tab closed/);
});

test("concurrent crops on one tab restore before the next capture, including after failure", async () => {
  let position = "original";
  const { call, tabs } = await extension("https://example.test/", async (_, { op, args }) => {
    if (op === "prepareCrop") {
      const token = position;
      position = args.selector;
      return { ok: true, v: { token, rect: { width: 10, height: 10 } } };
    }
    if (op === "restoreCrop") position = args.token;
    return { ok: true, v: true };
  });
  tabs.captureTab = async () => {
    if (position === "#bad") throw new Error("capture error");
    return position;
  };
  const capture = selector => call("screenshot", { selector });
  const [first, bad, last] = await Promise.all(["#one", "#bad", "#two"].map(capture));
  assert.equal(first.result.dataUrl, "#one");
  assert.match(bad.error, /capture error/);
  assert.equal(last.result.dataUrl, "#two");
  assert.equal(position, "original");
});

test("native image waits reject timeoutMs:0, poll structured decode states, clean up waitId and hide full URLs on timeout", async () => {
  const ops = [];
  let checks = 0;
  const { act, call } = await extension("https://example.test/viewer", async (_, { op, args }) => {
    ops.push({ op, args });
    if (op === "clearImageWait") return { ok: true, v: true };
    if (op === "act") return { ok: true, v: "clicked" };
    checks++;
    if (args.selector === "#slow") return { ok: true, v: { matches: false, observed: "loading" } };
    if (checks === 1) return { ok: true, v: { matches: false, observed: "decoding" } };
    return { ok: true, v: { matches: true, observed: "decoded" } };
  });

  // Preflight rejects timeoutMs:0 before any click runs.
  const rejected = await act(
    { action: "click", selector: "#next" },
    { action: "wait", selector: "#img", image: "decoded", timeoutMs: 0 },
  );
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /requires timeoutMs > 0/);
  assert.deepEqual(ops, []);

  // Structured { matches: false } is never treated as truthy success, and waitId is cleared afterwards.
  const ok = await act({
    action: "wait",
    selector: "#img",
    image: "decoded",
    previousSrc: "https://archive.test/secret?token=xyz",
    timeoutMs: 500,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.result.error, undefined);
  assert.equal(checks, 2);
  assert.equal(ops.at(-1).op, "clearImageWait");
  assert.ok(ops.at(-1).args.waitId);

  // Timeout reports observed state without leaking previousSrc.
  const timedOut = await act({
    action: "wait",
    selector: "#slow",
    image: "decoded",
    previousSrc: "https://archive.test/secret?token=xyz",
    timeoutMs: 60,
  });
  assert.match(timedOut.result.error, /#slow expected decoded image, last observed loading/);
  assert.doesNotMatch(timedOut.result.error, /token=xyz/);
  assert.equal(ops.at(-1).op, "clearImageWait");

  // ping advertises the new capabilities.
  const ping = await call("ping", {});
  assert.equal(ping.result.imageWait, true);
  assert.equal(ping.result.extractProperties, true);
  assert.equal(ping.result.screenshotMetadata, true);
});

test("screenshot reports actual format, quality, scale and element clipping metadata after fallback compression", async () => {
  const { call, tabs } = await extension("https://example.test/viewer", async (_, { op }) => {
    if (op === "prepareCrop") {
      return {
        ok: true,
        v: {
          rect: { x: 100, y: 120, width: 900, height: 600 },
          elementRect: { x: 100, y: -1280, width: 900, height: 2400 },
          clipped: true,
        },
      };
    }
    return { ok: true, v: true };
  });

  let attempt = 0;
  tabs.captureTab = async (_tabId, opts) => {
    attempt++;
    if (attempt === 1) return `data:image/png;base64,${"A".repeat(950_000)}`;
    if (attempt === 2) return `data:image/jpeg;base64,${"B".repeat(950_000)}`;
    assert.equal(opts.format, "jpeg");
    assert.equal(opts.quality, 70);
    assert.equal(opts.scale, 0.5);
    return "data:image/jpeg;base64,SMALL";
  };

  const shot = await call("screenshot", { selector: "#imgPage" });
  assert.equal(shot.ok, true);
  assert.equal(shot.result.format, "jpeg");
  assert.equal(shot.result.quality, 70);
  assert.equal(shot.result.scale, 0.5);
  assert.equal(shot.result.clipped, true);
  assert.deepEqual(shot.result.rect, { x: 100, y: 120, width: 900, height: 600 });
  assert.deepEqual(shot.result.elementRect, { x: 100, y: -1280, width: 900, height: 2400 });

  // Viewport PNG omits quality, elementRect and clipped.
  tabs.captureTab = async () => "data:image/png;base64,OK";
  const vp = await call("screenshot", {});
  assert.equal(vp.ok, true);
  assert.deepEqual(vp.result, { dataUrl: "data:image/png;base64,OK", rect: null, format: "png", scale: 1 });
});

test("saveImage enforces global concurrency, cancels on Pause and stays cancelled across Pause->Resume", async () => {
  const aborts = [];
  let resolveFetch;
  const { call, pause } = await extension("https://archive.test/", async (_tabId, { op, args }) => {
    if (op === "abortSaveImage") {
      aborts.push(args);
      return { ok: true, v: true };
    }
    if (op === "saveImage") {
      return await new Promise(resolve => { resolveFetch = resolve; });
    }
    return { ok: true, v: true };
  });

  // Preflight validation rejects ref + frameSelector and ping advertises blur + saveImage.
  const bad = await call("saveImage", { ref: 1, frameSelector: "#f" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /frameSelector with selector, not ref/);
  const ping = await call("ping", {});
  assert.equal(ping.result.blur, true);
  assert.equal(ping.result.saveImage, true);

  // Start saveImage, verify second concurrent call fails with busy, then Pause -> Resume before late resolve.
  const first = call("saveImage", { selector: "#imgPage", timeoutMs: 5000 });
  await new Promise(r => setImmediate(r));
  const second = await call("saveImage", { selector: "#imgPage", timeoutMs: 5000 });
  assert.equal(second.ok, false);
  assert.match(second.error, /already in progress/);

  pause(); // Pause -> cancels active saveImage and dispatches abortSaveImage
  pause(); // Immediate Resume -> must NOT resurrect the cancelled operation
  assert.equal(aborts.length, 1);
  assert.equal(aborts[0].paused, true);

  // Even if content.js resolves late with valid bytes after Resume, background must reject it.
  resolveFetch({ ok: true, v: { data: "iVBORw0KGgo=", size: 8, mimeType: "image/png", naturalWidth: 10, naturalHeight: 10, source: "http" } });
  const outcome = await first;
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /paused/i);
});

test("content errors containing navigation keywords stop the batch instead of masquerading as page unload", async () => {
  const seen = [];
  const { act, call } = await extension("https://example.test/", async (_tabId, { op, args }) => {
    seen.push({ op, step: args?.action });
    if (args?.selector === ".navigation-item") {
      return { ok: false, e: '2 visible elements match ".navigation-item" with text "Navigate": "Navigate back", "Navigate home". Narrow the selector or use exactText.' };
    }
    if (args?.selector === "#transport-unload") {
      throw new Error("Message manager disconnected");
    }
    return { ok: true, v: { description: "ok" } };
  });

  const ping = await call("ping", {});
  assert.equal(ping.result.actionText, true);

  const failed = await act(
    { action: "click", selector: ".navigation-item", text: "Navigate" },
    { action: "click", selector: "#must-not-run" },
  );
  assert.equal(failed.ok, true);
  assert.equal(failed.result.failedStep, 1);
  assert.match(failed.result.error, /2 visible elements match "\.navigation-item"/);
  assert.deepEqual(failed.result.steps, []);
  assert.equal(seen.length, 1);

  // Genuine messaging/transport disconnect still records page unload during a click.
  seen.length = 0;
  const unloaded = await act({ action: "click", selector: "#transport-unload" });
  assert.equal(unloaded.ok, true);
  assert.equal(unloaded.result.failedStep, undefined);
  assert.match(unloaded.result.steps[0], /page unloaded during action/);
});

test("unscriptable page error wording covers browser error pages instead of blaming only privileged/AMO pages", async () => {
  const { call, tabs } = await extension("https://open.spotify.com/", async () => {
    throw new Error("Receiving end does not exist");
  });
  tabs.executeScript = async () => {
    throw new Error("Missing host permission for the tab");
  };
  const res = await call("snapshot", {});
  assert.equal(res.ok, false);
  assert.match(res.error, /browser error page/i);
  assert.match(res.error, /cannot be scripted/i);
});
