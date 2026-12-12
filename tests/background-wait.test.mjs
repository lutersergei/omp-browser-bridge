import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const background = readFileSync(new URL("../firefox/background.js", import.meta.url), "utf8");

// Enter through the native message listener, without either client's preflight.
function extension(url, sendMessage) {
  const noop = () => {};
  const event = { addListener: noop, removeListener: noop };
  let request, reply;
  const port = {
    onMessage: { addListener: fn => { request = fn; } }, onDisconnect: event,
    postMessage: message => { reply = message; },
  };
  const browser = {
    runtime: {
      getManifest: () => ({}), connectNative: () => port, onConnect: event, onMessage: event,
      sendMessage: async () => {},
    },
    storage: { local: { get: async defaults => defaults }, onChanged: event },
    commands: { onCommand: event },
    browserAction: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    tabs: {
      get: async id => ({ id, url }), sendMessage,
      onUpdated: event, onRemoved: event, onCreated: event, onActivated: event,
    },
  };
  runInNewContext(background, { browser, crypto: {}, setTimeout, clearTimeout });
  return async (...steps) => {
    await request({ type: "request", id: 1, method: "act", params: { tabId: 7, steps } });
    return reply;
  };
}

test("a non-final alternative wait rejects the entire native batch before the first action", async () => {
  const actions = [];
  const act = extension("https://example.test/", async (_id, msg) => {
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
  const act = extension("about:preferences", async () => { attempts++; throw new Error("privileged page"); });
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
  const act = extension("https://example.test/checkout", async (_id, { args }) => {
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
