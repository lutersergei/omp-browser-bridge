// Persistent background page: holds the native-messaging port to the omp host and executes requests.
import { confirmClickDownload } from "./downloads.js";
import { checkKeys, validateSteps } from "./steps.js";

const HOST_NAME = "omp_firefox";
const VERSION = browser.runtime.getManifest().version;

let port = null;
let retryMs = 2000;
let clients = 0;
let sessions = null;
let portGeneration = 0;
let handoffSequence = 0;
const pendingHandoffs = new Map();
let paused = false;
let allowEval = false;
let groupTabs = true;
let showCursor = true;
// A short-lived port per visible cursor, including cursors in borrowed tabs.
// Closing a CLI request is not a host disconnect: keep the feedback visible.
const cursorPorts = new Set();
browser.runtime.onConnect.addListener((connection) => {
  if (connection.name !== "agent-cursor" || connection.sender.id !== browser.runtime.id) return;
  if (paused || !showCursor || !hostConnected) return connection.disconnect();
  cursorPorts.add(connection);
  connection.onDisconnect.addListener(() => cursorPorts.delete(connection));
});
const browserSession = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Date.now());
const PAUSE_ERROR = "The user paused agent control in Firefox (OMP Browser Bridge popup or Alt+Shift+O). Ask them to resume it.";
const SAVE_IMAGE_MAX_BYTES = 16 * 1024 * 1024;
const SAVE_IMAGE_MAX_BASE64 = Math.ceil(SAVE_IMAGE_MAX_BYTES / 3) * 4;
let hostConnected = false;
let lastDisconnectError = null;
let activeSaveImage = null; // { requestId, tabId, cancelled, cancelReason }
let saveImageSequence = 0;
let activeDownload = null; // { requestId, tabId, resolveCaptured, rejectCaptured, abort }
let downloadSequence = 0;
// Unlabelled CLI clients are absent from the handoff list, but own their own delays.
let connectedOwners = null;
const activeDelays = new Map();

function cancelDelays(reason, keep) {
  for (const [cancel, owner] of activeDelays) {
    if (!keep?.has(owner)) cancel(reason);
  }
}

function cancelActiveSaveImage(reason, byPause = false) {
  if (!activeSaveImage) return;
  activeSaveImage.cancelled = true;
  if (!activeSaveImage.cancelReason) activeSaveImage.cancelReason = reason;
  const { tabId, requestId } = activeSaveImage;
  // Direct sendMessage (not sendTab): must still deliver abort while paused and must not re-inject content.js.
  Promise.resolve(
    browser.tabs.sendMessage(tabId, { op: "abortSaveImage", args: { requestId, paused: byPause, reason } }, { frameId: 0 }),
  ).catch(() => {});
}

function cancelActiveDownload(reason, byPause = false) {
  if (!activeDownload) return;
  const current = activeDownload;
  current.abort(new Error(reason));
  if (!current.armed) return;
  current.armed = false;
  Promise.resolve(
    browser.tabs.sendMessage(current.tabId, { op: "abortDownload", args: { requestId: current.requestId, paused: byPause, reason } }, { frameId: 0 }),
  ).catch(() => {});
}

function setPausedState(next) {
  paused = !!next;
  if (paused) {
    cancelDelays(PAUSE_ERROR);
    cancelActiveSaveImage(PAUSE_ERROR, true);
    cancelActiveDownload(PAUSE_ERROR, true);
  }
}

browser.storage.local.get({ allowEval: false, paused: false, groupTabs: true, showCursor: true }).then((res) => {
  showCursor = res.showCursor !== false;
  allowEval = !!res.allowEval;
  setPausedState(res.paused);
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
      setPausedState(changes.paused.newValue);
      updateBadge();
      broadcastState();
    }
    if ("showCursor" in changes) {
      showCursor = changes.showCursor.newValue !== false;
      broadcastState();
    }
    if ("groupTabs" in changes) {
      groupTabs = changes.groupTabs.newValue !== false;
      broadcastState();
    }
  }
});

const agentTabs = new Map(); // tab id → bridge connection that opened it
const groupByWindow = new Map();
const activity = []; // in-memory ring buffer (max 50)
// Upload staging: omp streams files in base64 chunks (native messaging caps each message at 1 MB).
const staged = new Map(); // id -> { name, type, parts: string[], at }
const STAGE_TTL_MS = 120_000;
const MAX_STAGED_CHARS = 72 * 1024 * 1024; // ≈54 MB of file data

function broadcastState() {
  if (paused || !showCursor || !hostConnected) {
    for (const connection of cursorPorts) connection.disconnect();
    cursorPorts.clear();
  }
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
    case "saveImage":
      return "save image";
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
    setPausedState(!paused);
    browser.storage.local.set({ paused }).catch(() => {});
    updateBadge();
    broadcastState();
  }
});

function sessionKey(clientId) {
  return `${browserSession}:${portGeneration}:${clientId}`;
}

async function handoffCurrentTab(key, tabId) {
  const source = port;
  const session = sessions?.find((item) => sessionKey(item.id) === key);
  if (!source || !session) return { ok: false, error: "That OMP session disconnected. Choose a connected session." };
  if (paused) return { ok: false, error: "Resume agent control before sending this tab." };
  if (!Number.isInteger(tabId)) return { ok: false, error: "No current tab to send." };
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    return { ok: false, error: "That tab was closed. Reopen this popup on the tab you want to send." };
  }
  if (!tab.active || tab.url?.startsWith("moz-extension://")) {
    return { ok: false, error: "Reopen this popup on the tab you want to send." };
  }
  if (port !== source || !sessions?.some((item) => item.id === session.id)) {
    return { ok: false, error: "That OMP session disconnected. Choose a connected session." };
  }
  if (paused) return { ok: false, error: "Resume agent control before sending this tab." };

  const handoffId = ++handoffSequence;
  const delivery = new Promise((resolve) => pendingHandoffs.set(handoffId, { clientId: session.id, resolve }));
  try {
    source.postMessage({ type: "tabHandoff", handoffId, clientId: session.id, tab: { id: tabId, title: tab.title } });
    const ok = await withTimeout(delivery, 5000, "Sending tab");
    return ok ? { ok: true } : { ok: false, error: "The OMP session could not accept this tab. Choose a connected session." };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally {
    pendingHandoffs.delete(handoffId);
  }
}

async function getState() {
  const tabList = [];
  const extPrefix = browser.runtime.getURL("");
  for (const tabId of Array.from(agentTabs.keys())) {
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
    sessions: sessions?.map(({ id, label }) => ({ key: sessionKey(id), label, id })) ?? [],
    paused,
    allowEval,
    groupTabs,
    showCursor,
    agentTabs: tabList,
    activity: [...activity],
    lastDisconnectError,
  };
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (
    msg?.type === "capturedDownload" &&
    sender.id === browser.runtime.id &&
    activeDownload &&
    sender.tab?.id === activeDownload.tabId &&
    sender.frameId === 0 &&
    msg.requestId === activeDownload.requestId
  ) {
    if (msg.error) activeDownload.rejectCaptured(new Error(String(msg.error)));
    else if (msg.captured) activeDownload.resolveCaptured(msg.captured);
    return Promise.resolve({ ok: true });
  }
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
      case "handoffCurrentTab":
        return handoffCurrentTab(msg.sessionKey, msg.tabId);
      case "setPaused":
        setPausedState(typeof msg.paused === "boolean" ? msg.paused : !paused);
        await browser.storage.local.set({ paused });
        updateBadge();
        broadcastState();
        return { ok: true, paused };
      case "setAllowEval":
        allowEval = !!msg.allowEval;
        await browser.storage.local.set({ allowEval });
        broadcastState();
        return { ok: true, allowEval };
      case "setShowCursor":
        showCursor = !!msg.showCursor;
        broadcastState();
        await browser.storage.local.set({ showCursor });
        return { ok: true, showCursor };
      case "setGroupTabs":
        groupTabs = msg.groupTabs !== false;
        await browser.storage.local.set({ groupTabs });
        broadcastState();
        return { ok: true, groupTabs };
    case "closeAgentTabs": {
      const ids = Array.from(agentTabs.keys());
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
    const source = browser.runtime.connectNative(HOST_NAME);
    port = source;
    portGeneration++;
    hostConnected = true;
    lastDisconnectError = null;
    source.onMessage.addListener((msg) => onHostMessage(msg, source));
    source.onDisconnect.addListener((p) => {
      if (port !== source) return;
      const err = p.error?.message || "Host process disconnected";
      console.warn("omp host disconnected:", err);
      port = null;
      hostConnected = false;
      lastDisconnectError = err;
      clients = 0;
      sessions = null;
      connectedOwners = null;
      cancelDelays("Host process disconnected");
      cancelActiveSaveImage("Host process disconnected");
      cancelActiveDownload("Host process disconnected");
      for (const pending of pendingHandoffs.values()) pending.resolve(false);
      updateBadge();
      broadcastState();
      restoreGroups().catch(() => {});
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 60000);
    });
    source.postMessage({ type: "hello", version: VERSION, browserSession });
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

const TAB_CLOSED = "TAB_CLOSED: tab closed. Find or receive the intended tab again before continuing.";
const missingTab = e => !(e instanceof ContentOperationError) && /^(Invalid tab ID|No tab with id)\b/i.test(e.message);

async function onHostMessage(msg, source) {
  if (port !== source) return;
  if (msg.type === "tabHandoffResult") {
    const pending = pendingHandoffs.get(msg.handoffId);
    if (pending && pending.clientId === msg.clientId) pending.resolve(msg.ok === true);
    return;
  }
  if (msg.type === "clients") {
    retryMs = 2000;
    const prevClients = clients;
    clients = msg.count;
    connectedOwners = msg.clientIds ? new Set(msg.clientIds.map(sessionKey)) : null;
    if (activeDelays.size) cancelDelays("Client disconnected", connectedOwners);
    sessions = Array.isArray(msg.sessions) ? msg.sessions : null;
    for (const pending of pendingHandoffs.values()) {
      if (!sessions?.some(({ id }) => id === pending.clientId)) pending.resolve(false);
    }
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
    const result = await fn(msg.params || {}, sessionKey(msg.clientId), source);
    reply = { type: "response", id: msg.id, ok: true, result };
    if (!quiet) {
      const stepError = msg.method === "act" && result.error;
      recordActivity(msg.method, summary, !stepError, stepError || undefined);
    }
  } catch (e) {
    const closed = missingTab(e);
    const errorMsg = closed ? TAB_CLOSED : String(e?.message || e);
    reply = { type: "response", id: msg.id, ok: false, error: errorMsg, code: closed ? "TAB_CLOSED" : undefined };
    if (!quiet) {
      recordActivity(msg.method, summary, false, errorMsg);
    }
  }
  try {
    if (port === source) source.postMessage(reply);
  } catch (err) {
    const sendErr = `Extension response failed to send: ${err?.message || err}`;
    if (!quiet) {
      recordActivity(msg.method, summary, false, sendErr);
    }
    try {
      if (port === source) source.postMessage({ type: "response", id: msg.id, ok: false, error: sendErr });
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
    return new Error("This page cannot be scripted by extensions (browser error page, privileged/about: page, or restricted domain)");
  }
  return e instanceof Error ? e : new Error(m);
}

class ContentOperationError extends Error {}

function isNavigationError(e) {
  if (e instanceof ContentOperationError) return false;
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
async function sendTab(tabId, op, args, timeoutMs = 15000, shouldAbort) {
  const send = () => {
    const abortReason = shouldAbort?.();
    if (abortReason) throw new Error(abortReason);
    // Injection may have yielded to Pause. Cleanup must still restore the user's scroll position.
    if (paused && op !== "restoreCrop") throw new Error(PAUSE_ERROR);
    return browser.tabs.sendMessage(tabId, { op, args, showCursor: op === "act" && showCursor }, { frameId: 0 });
  };
  const run = async () => {
    try {
      return await send();
    } catch (initialErr) {
      const initialMsg = String(initialErr?.message || initialErr);
      if (/Receiving end does not exist|Could not establish connection/i.test(initialMsg)) {
        try {
          await browser.tabs.executeScript(tabId, { file: "/content.js", frameId: 0 });
          return await send();
        } catch (scriptErr) {
          throw scriptError(scriptErr);
        }
      }
      throw scriptError(initialErr);
    }
  };
  const res = await withTimeout(run(), timeoutMs, "Page script");
  if (!res) throw new Error("Page script returned nothing (page may be navigating)");
  if (!res.ok) throw new ContentOperationError(res.e);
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

async function runActSteps(tabId, steps, timeoutMs, owner) {
  const done = [];
  const result = { steps: done };
  let before;
  for (const [i, step] of steps.entries()) {
    try {
      if (paused) throw new Error(PAUSE_ERROR);
      if (step.action === "wait") {
        const matched = await waitFor(tabId, step, before, owner);
        before = undefined;
        if (matched !== undefined) result.matched = matched;
        done.push(matched === undefined ? "wait ✓" : `wait ✓ matched=${JSON.stringify(matched)}`);
        continue;
      }
      const isNav = isNavigatingAction(step);
      const load = trackLoad(tabId, timeoutMs);
      let desc;
      try {
        const next = steps[i + 1];
        const watch = next?.changed ? { scope: next.scope, frameSelector: next.frameSelector } : undefined;
        const reply = step.action === "upload"
          ? await sendTab(tabId, "act", { ...step, files: takeStaged(step.files) }, 60000)
          : await sendTab(tabId, "act", watch ? { ...step, watch } : step);
        if (watch) before = reply.before;
        if (reply.scroll) (result.scrolls ??= []).push({ step: i + 1, ...reply.scroll });
        desc = reply.description ?? reply;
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
      result.failedStep = i + 1;
      result.error = `step ${result.failedStep} (${step.action}) failed: ${e.message}`;
      break;
    }
  }
  // A tab may have closed during the batch. Keep the action receipt even then.
  try {
    result.tab = await tabInfo(tabId, owner);
  } catch (e) {
    result.tabError = e.message;
    if (missingTab(e)) {
      result.code = "TAB_CLOSED";
      result.tabError = TAB_CLOSED;
      result.error ??= TAB_CLOSED;
    }
  }
  return result;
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
  if (!res.ok) throw new ContentOperationError(res.e);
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

async function tabInfo(tabId, owner) {
  const t = await browser.tabs.get(tabId);
  return { id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, status: t.status, agent: owner !== undefined && agentTabs.get(t.id) === owner, discarded: t.discarded, pinned: !!t.pinned };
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
  const owner = agentTabs.get(tab.openerTabId);
  if (tab.id !== undefined && owner !== undefined) {
    agentTabs.set(tab.id, owner);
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

async function navigate({ tabId, url, action, timeoutMs = 20000 }, owner) {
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
  return { ...(await tabInfo(tabId, owner)), loaded };
}

// A URL-only match needs no content script, even on a privileged page. Only
// earlier DOM conditions can outrank it, so check those in one message.
async function matchAlternatives(tabId, conditions, currentUrl, waitId, decodeTtlMs) {
  let fallback;
  let candidates = conditions;
  if (currentUrl !== undefined) {
    candidates = [];
    for (const c of conditions) {
      if (c.url && currentUrl.includes(c.url) === !!c.gone) continue;
      if (!c.selector && !c.text) {
        fallback = c.name;
        break;
      }
      candidates.push(c);
    }
  }
  if (!candidates.length) return fallback;
  const payload = { anyOf: candidates, expectedUrl: currentUrl };
  if (waitId !== undefined) {
    payload.waitId = waitId;
    payload.decodeTtlMs = decodeTtlMs;
  }
  const result = await sendTab(tabId, "check", payload, 3000);
  // A redirect invalidates the URL fallback as well as the filtered DOM candidates.
  return result.stale ? undefined : result.matched ?? fallback;
}

let waitSequence = 0;

async function waitFor(tabId, step, before, owner) {
  if (step.delayMs !== undefined) {
    if (!connectedOwners?.has(owner)) throw new Error("Client disconnected");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        try {
          await browser.tabs.get(tabId);
          resolve();
        } catch (e) {
          reject(e);
        } finally {
          activeDelays.delete(cancel);
        }
      }, step.delayMs);
      const cancel = (reason) => {
        clearTimeout(timer);
        activeDelays.delete(cancel);
        reject(new Error(reason));
      };
      activeDelays.set(cancel, owner);
    });
  }

  const { selector, text, exactText, exactValue, image, previousSrc, url, gone, frameSelector, scope, changed, anyOf, timeoutMs = 10000 } = step;
  if (changed && before === undefined) throw new Error("Missing pre-input baseline; inspect the results before continuing");
  const expected = exactValue ?? exactText;
  const hasImage = image !== undefined || anyOf?.some(c => c.image !== undefined);
  const hasStructured = expected !== undefined || image !== undefined;
  const waitId = hasImage ? `${browserSession}:${++waitSequence}` : undefined;
  const decodeTtlMs = hasImage ? Math.min(Math.max(timeoutMs + 5000, 10000), 60000) : undefined;
  let observed = "not checked";
  const needsUrl = !scope && (url || anyOf?.some(c => c.url));
  const deadline = Date.now() + timeoutMs;
  let pollDelay = 40;
  try {
    // The deadline governs retries. Even timeoutMs:0 gets one complete IPC probe.
    do {
      if (paused) throw new Error(PAUSE_ERROR);
      const currentUrl = needsUrl ? (await browser.tabs.get(tabId)).url : undefined;
      try {
        if (scope) {
          const probeArgs = waitId !== undefined ? { ...step, waitId, decodeTtlMs } : step;
          const probe = await sendTab(tabId, "check", probeArgs, 3000);
          if (!probe?.state) throw new Error("Update the Firefox add-on to use scoped waits");
          observed = probe.state;
          if (probe.state === "ready") {
            if (!changed || probe.current !== before) return probe.matched;
            observed = "unchanged since input";
          }
        } else if (anyOf) {
          const matched = await matchAlternatives(tabId, anyOf, currentUrl, waitId, decodeTtlMs);
          if (matched !== undefined) return matched;
        } else if (!url || currentUrl.includes(url) !== !!gone) {
          if (!selector && !text && !step.role) return;
          const args = { selector, text, exactText, exactValue, gone: !!gone, frameSelector, expectedUrl: currentUrl };
          if (step.role) Object.assign(args, { role: step.role, name: step.name, exactName: step.exactName });
          if (image !== undefined) args.image = image;
          if (previousSrc !== undefined) args.previousSrc = previousSrc;
          if (waitId !== undefined) {
            args.waitId = waitId;
            args.decodeTtlMs = decodeTtlMs;
          }
          const result = await sendTab(tabId, "check", args, 3000);
          if (result.stale) {
            observed = "URL changed during check";
          } else if (!hasStructured) {
            if (result) return;
          } else {
            if (typeof result?.matches !== "boolean") {
              throw new Error(image !== undefined ? "Update the Firefox add-on to wait for decoded images" : "Update the Firefox add-on to use exact waits");
            }
            if (result.matches) return;
            observed = result.observed;
          }
        }
      } catch (e) {
        if (!isNavigationError(e) && !/^Page script (timed out|returned nothing)/.test(e.message)) throw e;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollDelay, remaining));
      pollDelay = Math.min(pollDelay * 1.5, 200);
    } while (Date.now() < deadline);
  } finally {
    if (waitId !== undefined) {
      Promise.resolve(browser.tabs.sendMessage(tabId, { op: "clearImageWait", args: { waitId } }, { frameId: 0 })).catch(() => {});
    }
  }
  let detail = "";
  if (anyOf) detail = `: none matched ${JSON.stringify(anyOf.map(c => c.name))}`;
  else if (step.role) detail = `: ${step.role} ${JSON.stringify(step.exactName ?? step.name)} not ${gone ? "gone" : "visible"}`;
  else if (expected !== undefined) detail = `: ${selector} expected ${JSON.stringify(expected.slice(0, 160))}, last observed ${observed}`;
  else if (image !== undefined) detail = `: ${selector} expected decoded image, last observed ${observed}`;
  if (scope) detail += `; scope ${scope}, last observed: ${observed}`;
  throw new Error(`wait timed out after ${timeoutMs}ms${detail}`);
}

let captureSequence = 0;
const capturesByTab = new Map();

const methods = {
  async ping() {
    return {
      version: VERSION, paused, browserSession, userAgent: navigator.userAgent,
      exactWait: true, waitAnyOf: true, scopedWait: true, scrollMetrics: true,
      extractAttributes: true, extractProperties: true, imageWait: true, screenshotMetadata: true,
      blur: true, saveImage: true, actionText: true, roleName: true, pointerOffsets: true, delayMs: connectedOwners !== null,
      spaDownload: true, snapshotPopovers: true,
      tabHandoff: sessions !== null,
    };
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

  async tabs({ action = "list", tabId, url, active = false, timeoutMs }, owner, source) {
    switch (action) {
      case "list": {
        const tabs = await browser.tabs.query({});
        return tabs.map((t) => ({
          id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, agent: agentTabs.get(t.id) === owner, discarded: t.discarded, pinned: !!t.pinned,
        }));
      }
      case "open": {
        const tab = await browser.tabs.create({ url: "about:blank", active: !!active });
        if (tab.id === undefined) throw new Error("Created tab has no id");
        if (port !== source) {
          removeTab(tab.id).catch(() => {});
          throw new Error("Host disconnected while opening tab");
        }
        agentTabs.set(tab.id, owner);
        await groupAgentTab(tab.id);
        broadcastState();
        if (url) return navigate({ tabId: tab.id, url, timeoutMs }, owner);
        return tabInfo(tab.id, owner);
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
        return tabInfo(tabId, owner);
      }
      case "info":
        return tabInfo(tabId, owner);
      default:
        throw new Error(`Unknown tabs action ${action}`);
    }
  },

  navigate,

  async extract({ tabId, ...opts }) {
    const result = await sendTab(tabId, "extract", opts);
    if (result !== null) return result;
    await browser.tabs.executeScript(tabId, { file: "/extract.js", frameId: 0 });
    const loaded = await sendTab(tabId, "extract", opts);
    if (loaded === null) throw new Error("Page navigated during extraction");
    return loaded;
  },

  async snapshot({ tabId, ...opts }) {
    return sendTab(tabId, "snapshot", opts);
  },

  async act(params, owner) {
    checkKeys(params, ["tabId", "steps", "timeoutMs"], "act");
    const { tabId, steps, timeoutMs = 15000 } = params;
    if (!Number.isInteger(tabId)) throw new Error("act needs a tabId");
    validateSteps(steps, timeoutMs, document.createElement("div"));
    try {
      for (const step of steps) {
        if (step.delayMs !== undefined && !connectedOwners) throw new Error("Update the native host to use delayMs");
        if (step.action === "upload" && step.files.some(id => !staged.has(id))) {
          throw new Error("Staged upload expired or missing; retry the step");
        }
      }
      return await runActSteps(tabId, steps, timeoutMs, owner);
    } finally {
      // Staged uploads are single-use; drop them even when an earlier step failed.
      for (const step of steps) if (step.action === "upload") for (const id of step.files || []) staged.delete(id);
    }
  },

  async download({ tabId, ref, selector, frameSelector, expectedUrl, timeoutMs = 30000 }) {
    if (!Number.isInteger(tabId) || (ref === undefined && !selector)) throw new Error("download needs a tabId and a ref or selector");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
      throw new Error("download timeoutMs must be between 1000 and 300000");
    }
    const requestId = `${browserSession}:dl:${++downloadSequence}`;
    let resolveCaptured;
    let rejectCaptured;
    const capturedPromise = new Promise((resolve, reject) => {
      resolveCaptured = resolve;
      rejectCaptured = reject;
    });
    // Avoid unhandled rejection if download finishes via onCreated before/after an async capture error.
    capturedPromise.catch(() => {});
    let abortFn;
    const abortPromise = new Promise((_, reject) => { abortFn = reject; });
    abortPromise.catch(() => {});
    const opState = { requestId, tabId, resolveCaptured, rejectCaptured, abort: abortFn, armed: false };
    activeDownload = opState;
    try {
      return await confirmClickDownload(
        browser.downloads,
        timeoutMs,
        async (deadlineAt) => {
          const { incognito, cookieStoreId } = await browser.tabs.get(tabId);
          if (paused) throw new Error(PAUSE_ERROR);
          const target = await sendTab(
            tabId,
            "clickDownload",
            { ref, selector, frameSelector, expectedUrl, requestId, deadlineAt },
            timeoutMs,
          );
          if (target.expectedUrl === null && !target.captured) opState.armed = true;
          return { ...target, incognito, cookieStoreId };
        },
        { abortPromise, capturedPromise },
      );
    } finally {
      if (activeDownload === opState) activeDownload = null;
      if (opState.armed) {
        opState.armed = false;
        Promise.resolve(
          browser.tabs.sendMessage(tabId, { op: "abortDownload", args: { requestId, reason: "Download finished" } }, { frameId: 0 }),
        ).catch(() => {});
      }
    }
  },

  async saveImage(params) {
    checkKeys(params, ["tabId", "ref", "selector", "frameSelector", "timeoutMs"], "saveImage");
    const { tabId, ref, selector, frameSelector, timeoutMs = 30000 } = params;
    if (!Number.isInteger(tabId)) throw new Error("saveImage needs a tabId");
    if ((ref === undefined) === !selector) throw new Error("saveImage needs either ref or selector");
    if (ref !== undefined && (!Number.isSafeInteger(ref) || ref < 1)) throw new Error("saveImage: invalid ref");
    if (selector !== undefined && (typeof selector !== "string" || !selector.trim())) throw new Error("saveImage: invalid selector");
    if (frameSelector !== undefined) {
      if (ref !== undefined) throw new Error("saveImage: use frameSelector with selector, not ref");
      if (typeof frameSelector !== "string" || !frameSelector.trim()) throw new Error("saveImage: invalid frameSelector");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
      throw new Error("saveImage timeoutMs must be between 1000 and 300000");
    }
    if (paused) throw new Error(PAUSE_ERROR);
    if (activeSaveImage) throw new Error("Another save-image operation is already in progress");

    const requestId = `${browserSession}:img:${++saveImageSequence}`;
    const opState = { requestId, tabId, cancelled: false, cancelReason: null };
    activeSaveImage = opState;
    const deadlineAt = Date.now() + timeoutMs;
    let completed = false;
    try {
      const res = await sendTab(
        tabId,
        "saveImage",
        { ref, selector, frameSelector, requestId, deadlineAt },
        timeoutMs + 2000,
        () => (opState.cancelled ? (opState.cancelReason || PAUSE_ERROR) : null),
      );
      if (opState.cancelled) throw new Error(opState.cancelReason || PAUSE_ERROR);
      if (paused) throw new Error(PAUSE_ERROR);
      if (!res || typeof res.data !== "string" || typeof res.size !== "number" || res.size > SAVE_IMAGE_MAX_BYTES || res.data.length > SAVE_IMAGE_MAX_BASE64) {
        throw new Error("Image exceeds the 16 MiB size limit");
      }
      completed = true;
      return res;
    } finally {
      if (!completed && !opState.cancelled) {
        Promise.resolve(
          browser.tabs.sendMessage(tabId, { op: "abortSaveImage", args: { requestId, reason: "save-image aborted" } }, { frameId: 0 }),
        ).catch(() => {});
      }
      if (activeSaveImage === opState) activeSaveImage = null;
    }
  },

  async eval({ tabId, code, args = [], frameSelector, timeoutMs = 15000 }) {
    if (!allowEval) {
      throw new Error('firefox_eval is disabled. Ask the user to turn on "Allow page JavaScript" in the OMP Browser Bridge popup in Firefox.');
    }
    return executeEval(tabId, code, args, frameSelector, timeoutMs);
  },

  async screenshot(params) {
    // A crop changes shared scroll positions until restoreCrop. Queue all captures of this tab only.
    const { tabId } = params;
    const run = () => captureScreenshot(params);
    const previous = capturesByTab.get(tabId);
    const pending = previous ? previous.then(run, run) : run();
    capturesByTab.set(tabId, pending);
    try {
      return await pending;
    } finally {
      if (capturesByTab.get(tabId) === pending) capturesByTab.delete(tabId);
    }
  },
};

async function captureScreenshot({ tabId, fullPage, ref, selector, frameSelector, format = "png", quality = 80, scale = 1 }) {
  if (paused) throw new Error(PAUSE_ERROR);
  const crop = ref !== undefined || selector ? await sendTab(tabId, "prepareCrop", { ref, selector, frameSelector }) : null;
  const rect = crop?.rect ?? (fullPage ? await sendTab(tabId, "pageRect") : null);
  // Don't inject a content script for a viewport capture on a restricted page.
  const id = ++captureSequence;
  const capture = async (start) => {
    try {
      const res = await browser.tabs.sendMessage(tabId, { op: "cursorCapture", args: { id, start } }, { frameId: 0 });
      if (res && !res.ok) throw new Error(res.e);
      return res?.v;
    } catch (error) {
      if (!isNavigationError(error)) throw error;
    }
  };
  let suspended;
  try {
    suspended = await capture(true);
    if (paused) throw new Error(PAUSE_ERROR);
    const opts = { format, scale };
    if (format === "jpeg") opts.quality = quality;
    if (rect) opts.rect = rect;
    let dataUrl = await browser.tabs.captureTab(tabId, opts);
    if (dataUrl.length > 900_000) {
      opts.format = "jpeg";
      opts.quality = Math.min(quality, 70);
      dataUrl = await browser.tabs.captureTab(tabId, opts);
      if (dataUrl.length > 900_000) {
        opts.scale = Math.min(scale, 0.5);
        dataUrl = await browser.tabs.captureTab(tabId, opts);
      }
    }
    const actualFormat = dataUrl.startsWith("data:image/jpeg;") ? "jpeg"
      : dataUrl.startsWith("data:image/png;") ? "png"
      : opts.format;
    const result = { dataUrl, rect, format: actualFormat, scale: opts.scale };
    if (actualFormat === "jpeg" && opts.quality !== undefined) result.quality = opts.quality;
    if (crop) {
      if (crop.elementRect) result.elementRect = crop.elementRect;
      if (typeof crop.clipped === "boolean") result.clipped = crop.clipped;
    }
    return result;
  } finally {
    try {
      if (crop?.token) await sendTab(tabId, "restoreCrop", { token: crop.token });
    } finally {
      if (suspended) await capture(false);
    }
  }
}

connect();
