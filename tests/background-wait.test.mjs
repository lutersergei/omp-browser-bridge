import test from "node:test";
import assert from "node:assert/strict";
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
  const call = async (method, params) => {
    const id = ++seq;
    await request({ type: "request", id, method, params: { tabId: 7, ...params } });
    return replies.get(id);
  };
  return { act: (...steps) => call("act", { steps }), call, tabs: browser.tabs, pause: () => command("toggle-pause") };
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
