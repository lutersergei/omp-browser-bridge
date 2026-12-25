// OMP Browser Bridge - Popup Script

const statusCard = document.getElementById("status-card");
const statusTitle = document.getElementById("status-title");
const statusDesc = document.getElementById("status-desc");
const setupHint = document.getElementById("setup-hint");
const versionBadge = document.getElementById("version");

const handoffSection = document.getElementById("handoff-section");
const handoffDestination = document.getElementById("handoff-destination");
const handoffSession = document.getElementById("handoff-session");
const handoffHint = document.getElementById("handoff-hint");
const handoffSend = document.getElementById("handoff-send");
const handoffResult = document.getElementById("handoff-result");

const pauseToggle = document.getElementById("pause-toggle");
const pauseSubtext = document.getElementById("pause-toggle-subtext");
const evalToggle = document.getElementById("eval-toggle");
const groupToggle = document.getElementById("group-toggle");
const cursorToggle = document.getElementById("cursor-toggle");

const tabsCount = document.getElementById("tabs-count");
const tabList = document.getElementById("tab-list");
const tabsEmpty = document.getElementById("tabs-empty");
const closeTabsBtn = document.getElementById("close-tabs-btn");

const activityList = document.getElementById("activity-list");
const activityEmpty = document.getElementById("activity-empty");
const setupDocLink = document.getElementById("setup-doc-link");

let pollTimer = null;
let isUpdating = false;
let pendingRefresh = false;
let lastTabsKey = null;
let lastActivityKey = null;
let handoffState;
let handoffTab;
let lastSessionsKey;
let requireChoice = false;
let sending = false;
let deliveredSessionKey;

browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  handoffTab = tab ?? null;
  renderHandoff();
}, () => {
  handoffTab = null;
  renderHandoff();
});

function formatHost(rawUrl) {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    return u.protocol === "about:" ? rawUrl : u.host;
  } catch {
    return rawUrl;
  }
}

function formatTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8);
}

function renderStatus(state) {
  if (state.version && versionBadge) {
    versionBadge.textContent = `v${state.version}`;
  }

  statusCard.className = "card status-card";

  if (!state.hostConnected) {
    statusCard.classList.add("status-state-error");
    statusTitle.textContent = "Host not installed";
    statusDesc.textContent = state.lastDisconnectError || "Native host disconnected with error.";
    setupHint.hidden = false;
  } else if (state.paused) {
    statusCard.classList.add("status-state-paused");
    statusTitle.textContent = "Agent control paused";
    statusDesc.textContent = "Incoming actions from agents will be rejected.";
    setupHint.hidden = true;
  } else if (state.clients > 0) {
    statusCard.classList.add("status-state-connected");
    const count = state.clients;
    statusTitle.textContent = `Connected (${count} active session${count > 1 ? "s" : ""})`;
    statusDesc.textContent = "Active and receiving commands from agents.";
    setupHint.hidden = true;
  } else {
    statusCard.classList.add("status-state-idle");
    statusTitle.textContent = "Host running, no session";
    statusDesc.textContent = "Native host is running. Start an agent session or run zen-bridge to connect.";
    setupHint.hidden = true;
  }

  const isEnabled = !state.paused;
  pauseToggle.checked = isEnabled;
  pauseToggle.setAttribute("aria-checked", String(isEnabled));
  pauseSubtext.textContent = isEnabled
    ? "Active - agents can inspect and drive tabs"
    : "Paused - agent requests are blocked";

  if (evalToggle) {
    const isEvalAllowed = !!state.allowEval;
    evalToggle.checked = isEvalAllowed;
    evalToggle.setAttribute("aria-checked", String(isEvalAllowed));
  }

  cursorToggle.checked = state.showCursor;
  cursorToggle.setAttribute("aria-checked", String(state.showCursor));

  if (groupToggle) {
    const isGroupTabs = state.groupTabs !== false;
    groupToggle.checked = isGroupTabs;
    groupToggle.setAttribute("aria-checked", String(isGroupTabs));
  }
}

function renderHandoff() {
  if (!handoffState) return;
  const { hostConnected, paused, clients, sessions = [] } = handoffState;
  handoffSection.hidden = !hostConnected;
  const sessionsKey = JSON.stringify(sessions);
  if (sessionsKey !== lastSessionsKey) {
    lastSessionsKey = sessionsKey;
    // Auto-select only while the original sole recipient is still connected.
    const selected = handoffSession.value;
    const lost = selected && !sessions.some(({ key }) => key === selected);
    const keepSelection = requireChoice && selected && !lost;
    if (lost || sessions.length > 1) requireChoice = true;
    if (lost && !sending && selected !== deliveredSessionKey) {
      showHandoffResult("Session disconnected. Choose a session again.", true);
    }
    const labels = new Map();
    for (const { label } of sessions) labels.set(label, (labels.get(label) ?? 0) + 1);
    handoffSession.replaceChildren(
      new Option("Choose a session", ""),
      ...sessions.map(({ key, label, id }) => new Option(labels.get(label) > 1 ? `${label} #${id}` : label, key)),
    );
    if (!requireChoice && sessions.length === 1) handoffSession.value = sessions[0].key;
    else if (keepSelection) handoffSession.value = selected;
  }
  handoffDestination.hidden = !requireChoice || !sessions.length;
  const tabReady = Number.isInteger(handoffTab?.id) && !handoffTab.url?.startsWith("moz-extension://");
  const hint = paused ? "Resume agent control to send this tab."
    : !sessions.length ? clients ? "No session can receive this tab. Update your client and reconnect." : "Run zen-bridge receive or /firefox on in OMP to connect a session."
    : handoffTab === undefined ? "Finding the current tab…"
    : !tabReady ? "Open this popup on the tab you want to send."
    : !requireChoice ? `Session: ${sessions[0].label}`
    : "";
  if (handoffHint.textContent !== hint) handoffHint.textContent = hint;
  handoffSession.disabled = sending || paused;
  handoffSend.disabled = !tabReady || paused || sending || !handoffSession.value;
  handoffSend.textContent = sending ? "Sending…" : "Send current tab";
}

function showHandoffResult(message, error = false, deliveredTo) {
  deliveredSessionKey = deliveredTo;
  handoffResult.toggleAttribute("data-error", error);
  handoffResult.textContent = message;
}

handoffSession.addEventListener("change", () => {
  showHandoffResult("");
  renderHandoff();
});

handoffSend.addEventListener("click", async () => {
  const { sessions } = handoffState;
  const destination = sessions.find(({ key }) => key === handoffSession.value);
  if (!destination || handoffSend.disabled) return;
  sending = true;
  showHandoffResult("");
  renderHandoff();
  try {
    const result = await browser.runtime.sendMessage({ type: "handoffCurrentTab", sessionKey: destination.key, tabId: handoffTab.id });
    if (!result?.ok) throw new Error(result?.error || "Could not send this tab. Reopen the popup and try again.");
    showHandoffResult(`Tab sent to ${destination.label}.`, false, destination.key);
  } catch (e) {
    showHandoffResult(String(e?.message || e), true);
  } finally {
    sending = false;
    renderHandoff();
  }
});

function renderTabs(tabs = []) {
  tabs = tabs.filter((t) => !t.url || !t.url.startsWith("moz-extension://"));
  tabsCount.textContent = String(tabs.length);
  closeTabsBtn.disabled = tabs.length === 0;

  const key = JSON.stringify(tabs);
  if (key === lastTabsKey) return;
  lastTabsKey = key;

  while (tabList.firstChild) {
    tabList.removeChild(tabList.firstChild);
  }

  if (tabs.length === 0) {
    tabsEmpty.hidden = false;
    tabList.hidden = true;
    return;
  }

  tabsEmpty.hidden = true;
  tabList.hidden = false;

  for (const tab of tabs) {
    const li = document.createElement("li");
    li.className = "tab-item";
    li.setAttribute("role", "button");
    li.setAttribute("tabindex", "0");
    li.setAttribute("aria-label", `Focus tab: ${tab.title || "Untitled"}`);

    const info = document.createElement("div");
    info.className = "tab-info";

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tab.title || "Untitled";

    const host = document.createElement("span");
    host.className = "tab-host";
    host.textContent = formatHost(tab.url);

    info.append(title, host);
    li.append(info);

    if (tab.active) {
      const activePill = document.createElement("span");
      activePill.className = "tab-active-pill";
      activePill.textContent = "active";
      li.append(activePill);
    }

    const focusHandler = () => {
      browser.runtime.sendMessage({ type: "focusTab", tabId: tab.id }).catch(() => {});
      window.close();
    };

    li.addEventListener("click", focusHandler);
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        focusHandler();
      }
    });

    tabList.append(li);
  }
}

function renderActivity(activities = []) {
  const visible = activities.slice(0, 10);
  const key = JSON.stringify(visible);
  if (key === lastActivityKey) return;
  lastActivityKey = key;

  while (activityList.firstChild) {
    activityList.removeChild(activityList.firstChild);
  }

  if (visible.length === 0) {
    activityEmpty.hidden = false;
    activityList.hidden = true;
    return;
  }
  for (const item of visible) {
    const li = document.createElement("li");
    li.className = "activity-item";

    const time = document.createElement("span");
    time.className = "activity-time";
    time.textContent = formatTime(item.ts);

    const badge = document.createElement("span");
    badge.className = `activity-badge method-${item.method}`;
    badge.textContent = item.method;

    const summary = document.createElement("span");
    summary.className = "activity-summary";
    summary.textContent = item.summary || item.method;
    summary.title = item.summary || item.method;

    const status = document.createElement("span");
    if (item.ok) {
      status.className = "activity-status ok";
      status.textContent = "✓";
      status.setAttribute("aria-label", "Success");
    } else {
      status.className = "activity-status err";
      status.textContent = "✗";
      const errText = item.error ? `Failed: ${item.error}` : "Failed";
      status.title = errText;
      status.setAttribute("aria-label", errText);
    }

    li.append(time, badge, summary, status);
    activityList.append(li);
  }
}

async function refreshState() {
  if (isUpdating) {
    pendingRefresh = true;
    return;
  }
  isUpdating = true;
  try {
    const state = await browser.runtime.sendMessage({ type: "state" });
    if (state) {
      renderStatus(state);
      handoffState = state;
      renderHandoff();
      renderTabs(state.agentTabs);
      renderActivity(state.activity);
    }
  } catch (e) {
    console.warn("Failed to fetch state from background:", e);
  } finally {
    isUpdating = false;
    if (pendingRefresh) {
      pendingRefresh = false;
      refreshState();
    }
  }
}

// Event Listeners
pauseToggle.addEventListener("change", async () => {
  const willBePaused = !pauseToggle.checked;
  try {
    await browser.runtime.sendMessage({ type: "setPaused", paused: willBePaused });
    await refreshState();
  } catch (e) {
    console.error("Failed to toggle pause:", e);
  }
});

cursorToggle.addEventListener("change", async () => {
  try {
    await browser.runtime.sendMessage({ type: "setShowCursor", showCursor: cursorToggle.checked });
  } catch (e) {
    console.error("Failed to toggle agent cursor:", e);
  } finally {
    await refreshState();
  }
});

if (evalToggle) {
  evalToggle.addEventListener("change", async () => {
    const allowEval = evalToggle.checked;
    try {
      await browser.runtime.sendMessage({ type: "setAllowEval", allowEval });
      await refreshState();
    } catch (e) {
      console.error("Failed to toggle allowEval:", e);
    }
  });
}

if (groupToggle) {
  groupToggle.addEventListener("change", async () => {
    const groupTabs = groupToggle.checked;
    try {
      await browser.runtime.sendMessage({ type: "setGroupTabs", groupTabs });
      await refreshState();
    } catch (e) {
      console.error("Failed to toggle groupTabs:", e);
    }
  });
}

closeTabsBtn.addEventListener("click", async () => {
  closeTabsBtn.disabled = true;
  try {
    await browser.runtime.sendMessage({ type: "closeAgentTabs" });
    await refreshState();
  } catch (e) {
    console.error("Failed to close agent tabs:", e);
  }
});

if (setupDocLink) {
  setupDocLink.addEventListener("click", (e) => {
    e.preventDefault();
    browser.tabs.create({ url: setupDocLink.href }).catch(() => {});
    window.close();
  });
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "state_changed") {
    refreshState();
  }
});

window.addEventListener("pagehide", () => {
  clearInterval(pollTimer);
});

window.addEventListener("unload", () => {
  clearInterval(pollTimer);
});

// Initial load + interval polling
refreshState();
pollTimer = setInterval(refreshState, 1000);
