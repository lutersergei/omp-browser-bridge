import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const popup = readFileSync(new URL("../firefox/popup/popup.js", import.meta.url), "utf8");

async function openPopup(sessions) {
  const controls = {};
  const sent = [];
  const noop = () => {};
  let refresh;
  const document = {
    getElementById(id) {
      return controls[id] ??= {
        value: "", classList: { add: noop }, setAttribute: noop, toggleAttribute: noop,
        replaceChildren(first) { this.value = first.value; },
        addEventListener(name, fn) { this[name] = fn; },
      };
    },
  };
  const browser = {
    tabs: { query: async () => [{ id: 8, url: "https://example.test/" }] },
    runtime: {
      onMessage: { addListener: noop },
      async sendMessage(message) {
        if (message.type === "state") return { hostConnected: true, sessions };
        if (message.type === "handoffCurrentTab") sent.push(message.sessionKey);
        return { ok: true };
      },
    },
  };
  runInNewContext(popup, {
    browser, document, console, window: { addEventListener: noop },
    Option: class { constructor(_, value) { this.value = value; } },
    setInterval(fn) { refresh = fn; },
  });
  // Let both initial queries cross the VM's promise boundary before simulating user input.
  await new Promise(setImmediate);
  return { sent, refresh, send: controls["handoff-send"], select: controls["handoff-session"], destination: controls["handoff-destination"] };
}

test("losing the chosen session never silently sends a tab to the remaining agent", async () => {
  const sessions = [{ key: "a", label: "OMP" }, { key: "b", label: "AGY" }];
  const { sent, refresh, send, select, destination } = await openPopup(sessions);
  select.value = "a";
  select.change();
  assert.equal(send.disabled, false);
  sessions.shift();
  await refresh();
  await refresh();
  assert.equal(destination.hidden, false);
  assert.equal(send.disabled, true);
  await send.click();
  assert.deepEqual(sent, []);
  select.value = "b";
  select.change();
  await send.click();
  assert.deepEqual(sent, ["b"]);
});

test("a sole recipient can receive immediately, but its replacement needs a new choice", async () => {
  const sessions = [{ key: "first", label: "OMP" }];
  const { sent, refresh, send, destination } = await openPopup(sessions);
  await send.click();
  assert.deepEqual(sent, ["first"]);
  sessions[0] = { key: "second", label: "OMP" };
  await refresh();
  assert.equal(destination.hidden, false);
  assert.equal(send.disabled, true);
});
