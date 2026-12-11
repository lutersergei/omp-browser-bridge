// Persistent background page: holds the native-messaging port to the omp host and executes requests.
const HOST_NAME = "omp_firefox";
const VERSION = browser.runtime.getManifest().version;

let port = null;
let retryMs = 2000;
let clients = 0;
let paused = false;
let allowEval = false;
let groupTabs = true;
const browserSession = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Date.now());
const PAUSE_ERROR = "The user paused agent control in Firefox (OMP Browser Bridge popup or Alt+Shift+O). Ask them to resume it.";
let hostConnected = false;
let lastDisconnectError = null;

browser.storage.local.get({ allowEval: false, paused: false, groupTabs: true }).then((res) => {
  allowEval = !!res.allowEval;
  paused = !!res.paused;
  groupTabs = res.groupTabs !== false;
  updateBadge();
  broadcastState();
}).catch(() => {});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if ("allowEval" in changes) {
      allowEval = !!changes.allowEval.newValue;
      broadcastState();
    }
    if ("paused" in changes) {
      paused = !!changes.paused.newValue;
      updateBadge();
      broadcastState();
    }
    if ("groupTabs" in changes) {
      groupTabs = changes.groupTabs.newValue !== false;
      broadcastState();
    }
  }
});

const agentTabs = new Set();
const groupByWindow = new Map();
const activity = []; // in-memory ring buffer (max 50)
// Upload staging: omp streams files in base64 chunks (native messaging caps each message at 1 MB).
const staged = new Map(); // id -> { name, type, parts: string[], at }
const STAGE_TTL_MS = 120_000;
const MAX_STAGED_CHARS = 72 * 1024 * 1024; // ≈54 MB of file data

function broadcastState() {
  browser.runtime.sendMessage({ type: "state_changed" }).catch(() => {
    // Popup may not be open, ignore errors
  });
}

function updateBadge() {
  const text = !hostConnected ? "" : paused ? "II" : clients ? "ON" : "";
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color: paused ? "#D97706" : "#7C3AED" });
  const title = !hostConnected
    ? "OMP Browser Bridge: native host not connected"
    : paused
      ? "OMP Browser Bridge: paused"
      : clients
        ? `OMP Browser Bridge: controlling (${clients} session${clients > 1 ? "s" : ""})`
        : "OMP Browser Bridge: idle";
  browser.browserAction.setTitle({ title });
}

function summarizeUrl(raw) {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return String(raw || "").slice(0, 40);
  }
}

function summarizeMethod(method, params = {}) {
  switch (method) {
    case "navigate": {
      if (params.url) return summarizeUrl(params.url);
      if (params.action) return params.action;
      return "navigate";
    }
    case "act": {
      const steps = params.steps || [];
      const count = steps.length;
      if (count === 0) return "0 steps";
      const names = steps.map((s) => s.action || "step").slice(0, 3).join(", ");
      const more = count > 3 ? "…" : "";
      return `${count} step${count > 1 ? "s" : ""}: ${names}${more}`;
    }
    case "eval": {
      const len = typeof params.code === "string" ? params.code.length : 0;
      return `eval (${len} chars)`;
    }
    case "screenshot": {
      const mode = params.fullPage ? "full page" : (params.selector || params.ref !== undefined) ? "element" : "viewport";
      return `screenshot (${mode})`;
    }
    case "tabs": {
      const act = params.action || "list";
      if (act === "open") return `open tab${params.url ? ` ${summarizeUrl(params.url)}` : ""}`;
      if (act === "close") return `close tab ${params.tabId ?? ""}`.trim();
      if (act === "activate") return `focus tab ${params.tabId ?? ""}`.trim();
      return `${act} tabs`;
    }
    case "snapshot":
      return "page snapshot";
    default:
      return method;
  }
}

function recordActivity(method, summary, ok, error) {
  const item = {
    ts: Date.now(),
    method,
    summary,
    ok: !!ok,
  };
  if (error) item.error = String(error);
  activity.unshift(item);
  if (activity.length > 50) activity.length = 50;
  broadcastState();
}

browser.commands.onCommand.addListener((command) => {
  if (command === "toggle-pause") {
    paused = !paused;
    browser.storage.local.set({ paused }).catch(() => {});
    updateBadge();
    broadcastState();
  }
});

async function getState() {
  const tabList = [];
  const extPrefix = browser.runtime.getURL("");
  for (const tabId of Array.from(agentTabs)) {
    try {
      const t = await browser.tabs.get(tabId);
      if (t.url && (t.url.startsWith("moz-extension://") || t.url.startsWith(extPrefix))) {
        continue;
      }
      tabList.push({
        id: t.id,
        title: t.title || "Untitled",
        url: t.url || "",
        windowId: t.windowId,
        active: !!t.active,
      });
    } catch {
      agentTabs.delete(tabId);
    }
  }

  return {
    version: VERSION,
    browserSession,
    hostConnected,
    clients,
    paused,
    allowEval,
    groupTabs,
    agentTabs: tabList,
    activity: [...activity],
    lastDisconnectError,
  };
}

browser.runtime.onMessage.addListener((msg, sender) => {
  const popupPrefix = browser.runtime.getURL("popup/");
  if (
    sender.id !== browser.runtime.id ||
    (sender.tab && !sender.url?.startsWith(popupPrefix)) ||
    !sender.url ||
    !sender.url.startsWith(popupPrefix)
  ) {
    return;
  }
  if (!msg || typeof msg.type !== "string") return;
  return (async () => {
    switch (msg.type) {
      case "state":
        return getState();
      case "setPaused":
        paused = typeof msg.paused === "boolean" ? msg.paused : !paused;
        await browser.storage.local.set({ paused });
        updateBadge();
        broadcastState();
        return { ok: true, paused };
      case "setAllowEval":
        allowEval = !!msg.allowEval;
        await browser.storage.local.set({ allowEval });
        broadcastState();
        return { ok: true, allowEval };
      case "setGroupTabs":
        groupTabs = msg.groupTabs !== false;
        await browser.storage.local.set({ groupTabs });
        broadcastState();
        return { ok: true, groupTabs };
    case "closeAgentTabs": {
      const ids = Array.from(agentTabs);
      agentTabs.clear();
      if (ids.length) {
        await removeTabs(ids);
      }
      await restoreGroups().catch(() => {});
      broadcastState();
      return { ok: true, closed: ids.length };
    }
    case "focusTab": {
      const tabId = msg.tabId;
      if (!tabId) return { ok: false, error: "Missing tabId" };
      try {
        const t = await browser.tabs.update(tabId, { active: true });
        if (t.windowId) {
          await browser.windows.update(t.windowId, { focused: true });
        }
        broadcastState();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    }
      default:
        return { ok: false, error: `Unknown message type: ${msg.type}` };
    }
  })();
});

function connect() {
  try {
    port = browser.runtime.connectNative(HOST_NAME);
    hostConnected = true;
    lastDisconnectError = null;
    port.onMessage.addListener(onHostMessage);
    port.onDisconnect.addListener((p) => {
      const err = p.error?.message || "Host process disconnected";
      console.warn("omp host disconnected:", err);
      port = null;
      hostConnected = false;
      lastDisconnectError = err;
      clients = 0;
      updateBadge();
      broadcastState();
      restoreGroups().catch(() => {});
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 60000);
    });
    port.postMessage({ type: "hello", version: VERSION, browserSession });
    updateBadge();
    broadcastState();
  } catch (e) {
    port = null;
    hostConnected = false;
    lastDisconnectError = String(e?.message || e);
    updateBadge();
    broadcastState();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 60000);
  }
}

async function onHostMessage(msg) {
  if (msg.type === "clients") {
    retryMs = 2000;
    const prevClients = clients;
    clients = msg.count;
    hostConnected = true;
    lastDisconnectError = null;
    updateBadge();
    broadcastState();
    if (prevClients > 0 && clients === 0) {
      restoreGroups().catch(() => {});
    }
    return;
  }
  if (msg.type !== "request") return;

  const isPing = msg.method === "ping";
  // Chunk transfers are part of the following act call; don't flood the activity log with them.
  const quiet = isPing || msg.method === "stageFile";
  const summary = quiet ? "" : summarizeMethod(msg.method, msg.params);
  let reply;
  try {
    const fn = Object.hasOwn(methods, msg.method) ? methods[msg.method] : null;
    if (!fn) throw new Error(`Unknown method ${msg.method}`);
    if (paused && !isPing) throw new Error(PAUSE_ERROR);
    const result = await fn(msg.params || {});
    reply = { type: "response", id: msg.id, ok: true, result };
    if (!quiet) {
      recordActivity(msg.method, summary, true);
    }
  } catch (e) {
    const errorMsg = String(e?.message || e);
    reply = { type: "response", id: msg.id, ok: false, error: errorMsg };
    if (!quiet) {
      recordActivity(msg.method, summary, false, errorMsg);
    }
  }
  try {
    port?.postMessage(reply);
  } catch (err) {
    const sendErr = `Extension response failed to send (payload may exceed 1 MB limit): ${err?.message || err}`;
    if (!quiet) {
      recordActivity(msg.method, summary, false, sendErr);
    }
    try {
      port?.postMessage({ type: "response", id: msg.id, ok: false, error: sendErr });
    } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const REMOVE_TAB_ATTEMPTS = 3;
const REMOVE_TAB_RETRY_MS = 500;

/** Firefox/Chrome can refuse a tab close for a moment (tab being dragged or unloaded); retry before failing. */
async function removeTab(tabId) {
  for (let attempt = 1; ; attempt++) {
    try {
      await browser.tabs.remove(tabId);
      return;
    } catch (error) {
      const msg = String(error?.message || error);
      if (/Invalid tab id|No tab with id|Tabs cannot be edited/i.test(msg)) return;
      if (attempt >= REMOVE_TAB_ATTEMPTS) throw error;
      await sleep(REMOVE_TAB_RETRY_MS);
    }
  }
}

async function removeTabs(tabIds) {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  for (const id of ids) {
    await removeTab(id).catch(() => {});
  }
}

/** Dissolve every omp-titled tab group on disconnect or when agent tabs are released. */
async function restoreGroups() {
  if (typeof browser.tabs?.ungroup !== "function") {
    groupByWindow.clear();
    return;
  }
  try {
    if (browser.tabGroups?.query) {
      const groups = await browser.tabGroups.query({ title: "omp" }).catch(() => []);
      for (const group of groups) {
        const tabs = await browser.tabs.query({ groupId: group.id }).catch(() => []);
        const ids = tabs.map((t) => t.id).filter((id) => id !== undefined);
        if (ids.length > 0) await browser.tabs.ungroup(ids).catch(() => {});
      }
    } else if (groupByWindow.size > 0) {
      for (const groupId of groupByWindow.values()) {
        const tabs = await browser.tabs.query({ groupId }).catch(() => []);
        const ids = tabs.map((t) => t.id).filter((id) => id !== undefined);
        if (ids.length > 0) await browser.tabs.ungroup(ids).catch(() => {});
      }
    }
  } catch (e) {
    console.warn("omp: restoreGroups failed", e);
  } finally {
    groupByWindow.clear();
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function scriptError(e) {
  const m = String(e?.message || e);
  if (/Missing host permission|cannot be scripted|privileged/i.test(m)) {
    return new Error("This page cannot be scripted by extensions (privileged Firefox or AMO page)");
  }
  return e instanceof Error ? e : new Error(m);
}

function isNavigationError(e) {
  return /Message manager disconnected|context unloaded|navigat|No matching message handler|Actor .* destroyed|Could not establish connection|Receiving end does not exist/i.test(String(e?.message || e));
}

// Navigation-inducing actions that may trigger page transitions.
const NAV_ACTIONS = new Set(["click", "dblclick", "submit"]);

function isNavigatingAction(step) {
  if (NAV_ACTIONS.has(step?.action)) return true;
  if (step?.action === "press") {
    const val = String(step.value || "").toLowerCase();
    return val === "enter" || val.endsWith("+enter") || val === "space" || val === " ";
  }
  return false;
}

// Sends an operation to the tab's content script via tabs.sendMessage.
// Optimistically attempts tabs.sendMessage first (sub-millisecond when content.js is already running),
// only falling back to tabs.executeScript if the receiving end is not yet connected.
async function sendTab(tabId, op, args, timeoutMs = 15000) {
  const run = async () => {
    try {
      return await browser.tabs.sendMessage(tabId, { op, args }, { frameId: 0 });
    } catch (initialErr) {
      const initialMsg = String(initialErr?.message || initialErr);
      if (/Receiving end does not exist|Could not establish connection/i.test(initialMsg)) {
        try {
          await browser.tabs.executeScript(tabId, { file: "/content.js", frameId: 0 });
          return await browser.tabs.sendMessage(tabId, { op, args }, { frameId: 0 });
        } catch (scriptErr) {
          throw scriptError(scriptErr);
        }
      }
      throw scriptError(initialErr);
    }
  };
  const res = await withTimeout(run(), timeoutMs, "Page script");
  if (!res) throw new Error("Page script returned nothing (page may be navigating)");
  if (!res.ok) throw new Error(res.e);
  return res.v;
}

function takeStaged(ids) {
  if (!Array.isArray(ids) || !ids.length) throw new Error("upload needs files");
  return ids.map((id) => {
    const entry = staged.get(id);
    if (!entry) throw new Error("Staged upload expired or missing; retry the step");
    return { name: entry.name, type: entry.type, data: entry.parts.join("") };
  });
}

async function runActSteps(tabId, steps, timeoutMs) {
  const done = [];
  for (const [i, step] of steps.entries()) {
    try {
      if (paused) throw new Error(PAUSE_ERROR);
      if (step.action === "wait") {
        await waitFor(tabId, step);
        done.push(`wait ✓`);
        continue;
      }
      const isNav = isNavigatingAction(step);
      const load = trackLoad(tabId, timeoutMs);
      let desc;
      try {
        desc = step.action === "upload"
          ? await sendTab(tabId, "act", { ...step, files: takeStaged(step.files) }, 60000)
          : await sendTab(tabId, "act", step);
      } catch (e) {
        if (!isNavigationError(e)) {
          load.cancel();
          throw e;
        }
        desc = "(page unloaded during action)";
      }
      let note = "";
      if (isNav) {
        // Navigation-capable actions get a brief window to observe navigation triggers.
        if (!load.sawLoading) await sleep(60);
        if (load.sawLoading) note = (await load.promise) ? " → page loaded" : " → page still loading";
        else load.cancel();
      } else {
        // Pure input actions (fill, type, focus, select, check, scroll) proceed immediately without delay.
        if (load.sawLoading) note = (await load.promise) ? " → page loaded" : " → page still loading";
        else load.cancel();
      }
      done.push(`${step.action} ${desc}${note}`.trim());
    } catch (e) {
      return { steps: done, error: `step ${i + 1} (${step.action}) failed: ${e.message}`, tab: await tabInfo(tabId) };
    }
  }
  return { steps: done, tab: await tabInfo(tabId) };
}

// Only eval (when allowed) may use executeScript({ code }).
async function executeEval(tabId, code, args = [], frameSelector, timeoutMs = 15000) {
  const fsJson = JSON.stringify(frameSelector || null);
  // `window`/`document` are parameters of an inner function, so the outer scope can still read the real ones.
  const evalCode = `(async () => {
    try {
      let w = window;
      let d = document;
      const fs = ${fsJson};
      if (fs) {
        const frame = document.querySelector(fs);
        if (!frame) throw new Error("No frame matches frameSelector " + fs);
        if (frame.contentWindow) {
          w = frame.contentWindow;
          d = frame.contentDocument;
        }
      }
      const omp = window.__omp;
      const run = async (window, document, page, args, ref) => {
        ${code}
      };
      const v = await run(w, d, w.wrappedJSObject || w, ${JSON.stringify(args)}, (n) => omp.resolve({ ref: n, frameSelector: fs }));
      return { ok: true, v: omp.toJSONSafe(v) };
    } catch (e) {
      return { ok: false, e: String((e && e.message) || e) };
    }
  })()`;
  const run = async () => {
    try {
      await browser.tabs.executeScript(tabId, { file: "/content.js", frameId: 0 });
      const [res] = await browser.tabs.executeScript(tabId, { code: evalCode, frameId: 0 });
      return res;
    } catch (e) {
      throw scriptError(e);
    }
  };
  const res = await withTimeout(run(), timeoutMs, "Page script");
  if (!res) throw new Error("Page script returned nothing (page may be navigating)");
  if (!res.ok) throw new Error(res.e);
  return res.v;
}

// Tracks a load started after creation. Resolves true on load complete, false on timeout.
function trackLoad(tabId, timeoutMs) {
  let sawLoading = false;
  let settle;
  const promise = new Promise((resolve) => {
    settle = resolve;
  });
  const listener = (id, info, tab) => {
    if (id !== tabId) return;
    if (info.status === "loading") sawLoading = true;
    else if (info.status === "complete" && sawLoading && tab.url !== "about:blank") finish(true);
  };
  const onRemoved = (id) => {
    if (id === tabId) finish(false);
  };
  const timer = setTimeout(() => finish(false), timeoutMs);
  let idle;
  function finish(loaded) {
    clearTimeout(timer);
    clearTimeout(idle);
    browser.tabs.onUpdated.removeListener(listener);
    browser.tabs.onRemoved.removeListener(onRemoved);
    settle(loaded);
  }
  browser.tabs.onUpdated.addListener(listener, { tabId, properties: ["status"] });
  browser.tabs.onRemoved.addListener(onRemoved);
  return {
    promise,
    get sawLoading() {
      return sawLoading;
    },
    cancel: () => finish(false),
    // Same-document navigations never report "loading"; resolve once the tab looks settled.
    settleIfIdle(afterMs) {
      idle = setTimeout(async () => {
        if (sawLoading) return;
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!tab || tab.status === "complete") finish(true);
      }, afterMs);
      return promise;
    },
  };
}

async function tabInfo(tabId) {
  const t = await browser.tabs.get(tabId);
  return { id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, status: t.status, agent: agentTabs.has(t.id), discarded: t.discarded, pinned: !!t.pinned };
}

async function groupAgentTab(tabId) {
  if (!groupTabs || !browser.tabs.group) return;
  try {
    const tab = await browser.tabs.get(tabId);
    // Grouping silently unpins; never touch pinned tabs (matching upstream browser-relay)
    if (tab.pinned) return;
    const windowId = tab.windowId;

    let groupId = groupByWindow.get(windowId);
    if (groupId !== undefined) {
      try {
        await browser.tabs.group({ tabIds: [tabId], groupId });
        return;
      } catch {
        groupByWindow.delete(windowId);
      }
    }

    if (browser.tabGroups?.query) {
      const existing = await browser.tabGroups.query({ windowId, title: "omp" }).catch(() => []);
      if (existing && existing.length > 0) {
        groupId = existing[0].id;
        groupByWindow.set(windowId, groupId);
        // Heal duplicate same-title groups left behind by races
        for (const dupe of existing.slice(1)) {
          const dupeTabs = await browser.tabs.query({ groupId: dupe.id }).catch(() => []);
          const dupeIds = dupeTabs.map((t) => t.id).filter((id) => id !== undefined);
          if (dupeIds.length > 0) await browser.tabs.group({ tabIds: dupeIds, groupId }).catch(() => {});
        }
        await browser.tabs.group({ tabIds: [tabId], groupId });
        return;
      }
    }

    groupId = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    groupByWindow.set(windowId, groupId);
    await browser.tabGroups?.update(groupId, { title: "omp", color: "purple", collapsed: false }).catch(() => {});
  } catch (e) {
    console.warn("omp: tab grouping failed", e);
  }
}

browser.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined && tab.openerTabId !== undefined && agentTabs.has(tab.openerTabId)) {
    agentTabs.add(tab.id);
    groupAgentTab(tab.id).catch(() => {});
    broadcastState();
  }
});

browser.tabs.onRemoved.addListener((id) => {
  if (agentTabs.delete(id)) {
    broadcastState();
  }
});

browser.tabs.onUpdated.addListener((id, changeInfo) => {
  if (agentTabs.has(id) && (changeInfo.title || changeInfo.url)) {
    broadcastState();
  }
});

browser.tabs.onActivated.addListener((activeInfo) => {
  if (agentTabs.has(activeInfo.tabId)) {
    broadcastState();
  }
});

async function navigate({ tabId, url, action, timeoutMs = 20000 }) {
  const load = trackLoad(tabId, timeoutMs);
  try {
    if (url) await browser.tabs.update(tabId, { url });
    else if (action === "back") await browser.tabs.goBack(tabId);
    else if (action === "forward") await browser.tabs.goForward(tabId);
    else if (action === "reload") await browser.tabs.reload(tabId);
    else throw new Error("navigate needs url or action back|forward|reload");
  } catch (e) {
    load.cancel();
    throw e;
  }
  const loaded = await load.settleIfIdle(350);
  broadcastState();
  return { ...(await tabInfo(tabId)), loaded };
}

async function waitFor(tabId, { selector, text, exactText, exactValue, url, gone, frameSelector, timeoutMs = 10000 }) {
  const expected = exactValue ?? exactText;
  if (expected !== undefined && (!selector || text !== undefined || gone || (exactText !== undefined && exactValue !== undefined))) {
    throw new Error("Exact wait requires a selector and one of exactText/exactValue; do not combine it with text or gone");
  }
  let observed = "not checked";
  if (!selector && !text && !url) throw new Error("wait needs selector, text, or url");
  const deadline = Date.now() + timeoutMs;
  let pollDelay = 40;
  while (true) {
    if (paused) throw new Error(PAUSE_ERROR);
    let ok = false;
    if (url) {
      const t = await browser.tabs.get(tabId);
      ok = t.url.includes(url) !== !!gone;
    }
    if ((selector || text) && (!url || ok)) {
      try {
        const result = await sendTab(tabId, "check", { selector, text, exactText, exactValue, gone: !!gone, frameSelector }, 3000);
        if (expected === undefined) ok = result;
        else {
          if (typeof result?.matches !== "boolean") throw new Error("Update the Firefox add-on to use exact waits");
          ok = result.matches;
          observed = result.observed;
        }
      } catch (e) {
        if (!isNavigationError(e) && !/timed out|returned nothing/.test(e.message)) throw e;
        ok = false;
      }
    }
    if (ok) return;
    if (Date.now() > deadline) {
      const detail = expected === undefined ? "" : `: ${selector} expected ${JSON.stringify(expected.slice(0, 160))}, last observed ${observed}`;
      throw new Error(`wait timed out after ${timeoutMs}ms${detail}`);
    }
    await sleep(pollDelay);
    pollDelay = Math.min(pollDelay * 1.5, 200);
  }
}

const methods = {
  async ping() {
    return { version: VERSION, paused, browserSession, userAgent: navigator.userAgent, exactWait: true };
  },

  async stageFile({ id, name, type, data }) {
    if (typeof id !== "string" || typeof data !== "string") throw new Error("stageFile needs id and data");
    const now = Date.now();
    let stagedChars = 0;
    for (const [key, entry] of staged) {
      if (now - entry.at > STAGE_TTL_MS) staged.delete(key);
      else stagedChars += entry.parts.reduce((sum, p) => sum + p.length, 0);
    }
    if (stagedChars + data.length > MAX_STAGED_CHARS) throw new Error("Upload too large for the browser bridge (limit ≈54 MB)");
    let entry = staged.get(id);
    if (!entry) {
      entry = { name: String(name || "file"), type: String(type || "application/octet-stream"), parts: [], at: now };
      staged.set(id, entry);
    }
    entry.parts.push(data);
    entry.at = now;
    return { parts: entry.parts.length };
  },

  async tabs({ action = "list", tabId, url, active = false, timeoutMs }) {
    switch (action) {
      case "list": {
        const tabs = await browser.tabs.query({});
        return tabs.map((t) => ({
          id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, agent: agentTabs.has(t.id), discarded: t.discarded, pinned: !!t.pinned,
        }));
      }
      case "open": {
        const tab = await browser.tabs.create({ url: "about:blank", active: !!active });
        if (tab.id === undefined) throw new Error("Created tab has no id");
        if (!hostConnected || !port) {
          removeTab(tab.id).catch(() => {});
          throw new Error("Host disconnected while opening tab");
        }
        agentTabs.add(tab.id);
        await groupAgentTab(tab.id);
        broadcastState();
        if (url) return navigate({ tabId: tab.id, url, timeoutMs });
        return tabInfo(tab.id);
      }
      case "close":
        agentTabs.delete(tabId);
        broadcastState();
        await removeTab(tabId);
        return { closed: tabId };
      case "activate": {
        const t = await browser.tabs.update(tabId, { active: true });
        await browser.windows.update(t.windowId, { focused: true });
        broadcastState();
        return tabInfo(tabId);
      }
      case "info":
        return tabInfo(tabId);
      default:
        throw new Error(`Unknown tabs action ${action}`);
    }
  },

  navigate,

  async snapshot({ tabId, ...opts }) {
    return sendTab(tabId, "snapshot", opts);
  },

  async act({ tabId, steps, timeoutMs = 15000 }) {
    try {
      return await runActSteps(tabId, steps, timeoutMs);
    } finally {
      // Staged uploads are single-use; drop them even when an earlier step failed.
      for (const step of steps) if (step.action === "upload") for (const id of step.files || []) staged.delete(id);
    }
  },

  async eval({ tabId, code, args = [], frameSelector, timeoutMs = 15000 }) {
    if (!allowEval) {
      throw new Error('firefox_eval is disabled. Ask the user to turn on "Allow page JavaScript" in the OMP Browser Bridge popup in Firefox.');
    }
    return executeEval(tabId, code, args, frameSelector, timeoutMs);
  },

  async screenshot({ tabId, fullPage, ref, selector, frameSelector, format = "png", quality = 80, scale = 1 }) {
    let rect;
    if (ref !== undefined || selector) rect = await sendTab(tabId, "rectOf", { ref, selector, frameSelector });
    else if (fullPage) rect = await sendTab(tabId, "pageRect");
    let opts = { format, scale };
    if (format === "jpeg") opts.quality = quality;
    if (rect) opts.rect = rect;
    let dataUrl = await browser.tabs.captureTab(tabId, opts);
    if (dataUrl.length > 900_000) {
      opts = { format: "jpeg", quality: Math.min(quality, 70), scale };
      if (rect) opts.rect = rect;
      dataUrl = await browser.tabs.captureTab(tabId, opts);
      if (dataUrl.length > 900_000) {
        opts = { format: "jpeg", quality: Math.min(quality, 70), scale: Math.min(scale, 0.5) };
        if (rect) opts.rect = rect;
        dataUrl = await browser.tabs.captureTab(tabId, opts);
      }
    }
    return { dataUrl, rect: rect || null };
  },
};

connect();
