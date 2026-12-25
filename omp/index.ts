import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { actions, extractProperties, validateSteps } from "../firefox/steps.js";
import { FirefoxBridge, getSocketDir, TabClosedError, ZEN_ADDON_INSTALL } from "./client.ts";
import { checkActSupport, checkAttributeSupport, checkSaveImageSupport, checkSnapshotSupport, checkTableResult } from "./arguments.mjs";
import { writeSavedImage } from "./image-file.mjs";
import { SnapshotHistory } from "./snapshot-diff.mjs";
import { findMatchingTab, TabSelection } from "./tab-target.mjs";
import { checkHostStatus, installHost, uninstallHost } from "../scripts/install-host.mjs";

interface TabInfo {
  id: number;
  windowId: number;
  active: boolean;
  title: string;
  url: string;
  status?: string;
  agent: boolean;
  discarded?: boolean;
  pinned?: boolean;
  loaded?: boolean;
}

interface PingResult {
  version: string;
  paused: boolean;
  tabHandoff?: boolean;
  exactWait?: boolean;
  waitAnyOf?: boolean;
  scopedWait?: boolean;
  scrollMetrics?: boolean;
  extractAttributes?: boolean;
  extractProperties?: boolean;
  imageWait?: boolean;
  screenshotMetadata?: boolean;
  blur?: boolean;
  saveImage?: boolean;
  actionText?: boolean;
  roleName?: boolean;
  pointerOffsets?: boolean;
  delayMs?: boolean;
  spaDownload?: boolean;
  snapshotPopovers?: boolean;
  userAgent?: string;
}

interface Snapshot {
  title: string;
  url: string;
  documentId?: string;
  text: string;
  offset: number;
  total: number;
  nextOffset: number | null;
  refs: number;
  visibilityState?: string;
  readyState?: string;
  scroll: { y: number; height: number; viewport: number };
}

export interface ActResult {
  steps: string[];
  code?: "TAB_CLOSED";
  matched?: string;
  error?: string;
  failedStep?: number;
  scrolls?: { step: number; ref: number; scrollY: number; maxScrollY: number; atEnd: boolean; settled: boolean }[];
  tab?: TabInfo;
  tabError?: string;
}

interface Rect {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

interface Screenshot {
  dataUrl: string;
  rect: Rect | null;
  elementRect?: Rect;
  clipped?: boolean;
  format?: "png" | "jpeg";
  quality?: number;
  scale?: number;
}

const TOOL_NAMES = ["firefox_tabs", "firefox_navigate", "firefox_snapshot", "firefox_act", "firefox_eval", "firefox_screenshot", "firefox_download", "firefox_save_image", "firefox_extract"];
const MAX_OUTPUT = 40_000;
const STATUS_KEY = "firefox";
// Firefox caps host→extension messages at 1 MB, so uploads travel in chunks. A multiple of 3 bytes keeps base64 chunks concatenable.
const UPLOAD_CHUNK_BYTES = 510_000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Stream files to Firefox once, for the next upload step on the same connection. */
export async function stageFiles(
  files: string[] | undefined,
  cwd: string,
  send: (chunk: { id: string; name: string; type: string; data: string }) => Promise<unknown>,
): Promise<string[]> {
  if (!Array.isArray(files) || !files.length) throw new Error("upload needs files: [paths]");
  const resolved = await Promise.all(
    files.map(async (file) => {
      const full = path.resolve(cwd, file);
      const stat = await fs.stat(full);
      if (!stat.isFile()) throw new Error(`upload: ${file} is not a regular file`);
      return { full, size: stat.size };
    }),
  );
  const total = resolved.reduce((sum, f) => sum + f.size, 0);
  if (total > MAX_UPLOAD_BYTES) throw new Error(`upload: ${(total / 1048576).toFixed(1)} MB exceeds the ${MAX_UPLOAD_BYTES / 1048576} MB limit per step`);
  const ids: string[] = [];
  for (const { full } of resolved) {
    const data = await fs.readFile(full);
    const id = crypto.randomUUID();
    const name = path.basename(full);
    const type = MIME_TYPES[path.extname(full).toLowerCase()] ?? "application/octet-stream";
    let offset = 0;
    do {
      const chunk = data.subarray(offset, offset + UPLOAD_CHUNK_BYTES).toString("base64");
      await send({ id, name, type, data: chunk });
      offset += UPLOAD_CHUNK_BYTES;
    } while (offset < data.length);
    ids.push(id);
  }
  return ids;
}

// H5: Sanitize tab titles and URLs (remove newlines and control characters)
function sanitizeText(str: string): string {
  // Replace newlines and ASCII control characters (0x00-0x1F, 0x7F) with space
  return str.replace(/[\r\n\x00-\x1f\x7f]/g, " ").trim();
}

export default function firefoxExtension(pi: ExtensionAPI) {
  const z = pi.zod;
  const history = new SnapshotHistory();
  let bridge: FirefoxBridge | null = null;
  let session: { ctx: ExtensionContext; ready: boolean } | undefined;
  let connecting: Promise<FirefoxBridge> | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  const selection = new TabSelection();
  let browserInfo: PingResult | undefined;
  // Numeric IDs are only valid after discovery on this connection; another profile may reuse them.
  const knownTabs = new Map<number, boolean>();
  function noteTab(b: FirefoxBridge, t: TabInfo): TabInfo {
    assertConnection(b);
    knownTabs.set(t.id, t.agent);
    return t;
  }
  function readIfAgentTab(id: number | undefined): "read" | "exec" {
    return bridge && !bridge.closed && id !== undefined && knownTabs.get(id) === true ? "read" : "exec";
  }

  function clearSelection() {
    selection.replace(undefined);
    browserInfo = undefined;
    knownTabs.clear();
    history.clear();
  }

  function disconnect() {
    session = undefined;
    connecting = undefined;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const old = bridge;
    bridge = null;
    old?.close();
    clearSelection();
  }

  function scheduleReconnect(active: NonNullable<typeof session>) {
    if (session !== active || !active.ready || reconnectTimer) return;
    active.ctx.ui.setStatus(STATUS_KEY, "firefox: reconnecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (session === active) getBridge().catch(() => scheduleReconnect(active));
    }, 2000);
    reconnectTimer.unref?.();
  }

  async function getBridge(): Promise<FirefoxBridge> {
    const active = session;
    if (!active) throw new Error("Firefox control is off; the user enables it with /firefox on");
    if (connecting) return connecting;
    if (bridge && !bridge.closed) return bridge;
    const next = FirefoxBridge.connect({
      onTabHandoff(b, id, title) {
        if (bridge !== b || session !== active) return false;
        if (!knownTabs.has(id)) knownTabs.set(id, false);
        selection.replace(id);
        active.ctx.ui.notify(`Current Firefox tab: ${sanitizeText(title).slice(0, 100) || "Untitled"} (tab ${id}).`, "info");
        return true;
      },
      onClose(b) {
        if (bridge !== b) return;
        bridge = null;
        clearSelection();
        scheduleReconnect(active);
      },
    }).then(async (b) => {
      if (session !== active) {
        b.close();
        throw new Error("Firefox control was turned off");
      }
      bridge = b;
      try {
        const info = await b.call<PingResult>("ping", {}, { timeoutMs: 3000 });
        if (info.tabHandoff) {
          const project = path.basename(active.ctx.cwd) || active.ctx.cwd;
          const manager = active.ctx.sessionManager as { getSessionName?(): string | undefined } | undefined;
          const name = Array.from(sanitizeText(manager?.getSessionName?.() || "")).slice(0, 100).join("");
          const projectName = Array.from(sanitizeText(project)).slice(0, 40).join("");
          const label = `${name ? `${name} — ` : ""}${projectName} (PID ${process.pid})`;
          await b.call("registerSession", { label }, { timeoutMs: 3000 });
        }
        if (bridge !== b || b.closed) throw new Error("Firefox bridge disconnected while connecting");
        browserInfo = info;
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        active.ctx.ui.setStatus(STATUS_KEY, info.paused ? "firefox: paused" : "firefox: on");
        return b;
      } catch (e) {
        b.close();
        throw e;
      }
    }).finally(() => {
      if (connecting === next) connecting = undefined;
    });
    connecting = next;
    return next;
  }

  function assertConnection(b: FirefoxBridge) {
    if (bridge !== b || b.closed) throw new Error("Firefox disconnected during the request. List tabs again before retrying.");
  }

  function requireTabBridge(id: number): FirefoxBridge {
    if (!bridge || bridge.closed || !knownTabs.has(id)) {
      throw new Error(`Unknown tab ID ${id} on this connection. List or open tabs again, or send a tab from the browser popup.`);
    }
    return bridge;
  }

  async function tabCapabilities(b: FirefoxBridge): Promise<PingResult> {
    // A handoff can arrive while session registration is finishing.
    if (connecting) await connecting;
    assertConnection(b);
    if (!browserInfo) throw new Error("Firefox did not report its capabilities");
    return browserInfo;
  }

  function forgetTab(id: number) {
    knownTabs.delete(id);
    if (id === selection.current) selection.replace(undefined);
  }

  async function rpc<T>(b: FirefoxBridge, method: string, params: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    assertConnection(b);
    try {
      const result = await b.call<T>(method, params, { signal, timeoutMs });
      assertConnection(b);
      return result;
    } catch (e) {
      const id = params.tabId;
      if (bridge === b && typeof id === "number" && e instanceof TabClosedError) {
        forgetTab(id);
      }
      throw e;
    }
  }

  function requireTab(tabId: number | undefined) {
    const id = tabId ?? selection.current;
    if (id === undefined) {
      throw new Error('No current tab. Send it from the browser popup, use firefox_tabs {action:"list"}, or use firefox_navigate with a URL to open an agent tab.');
    }
    return { id, b: requireTabBridge(id) };
  }

  function text(body: string, details: Record<string, unknown> = {}) {
    const clipped = body.length > MAX_OUTPUT ? `${body.slice(0, MAX_OUTPUT)}\n… [${body.length - MAX_OUTPUT} chars truncated]` : body;
    return { content: [{ type: "text" as const, text: clipped }], details };
  }

  function tabLine(t: TabInfo): string {
    const marks = [
      t.id === selection.current ? "*" : " ",
      t.agent ? "agent" : "",
      t.active ? "visible" : "",
      t.pinned ? "pinned" : "",
      t.discarded ? "discarded" : "",
    ].filter(Boolean).join(" ");
    const cleanTitle = sanitizeText(t.title || "");
    const cleanUrl = sanitizeText(t.url || "");
    return `${marks} tab ${t.id} (win ${t.windowId}) ${JSON.stringify(cleanTitle)} ${cleanUrl}`;
  }

  async function findTargetTab(b: FirefoxBridge, target: string, signal?: AbortSignal) {
    const tabs = await rpc<TabInfo[]>(b, "tabs", { action: "list" }, signal);
    // Ambiguous results expose these candidates so the next call can choose one by ID.
    return findMatchingTab(tabs, target, t => tabLine(noteTab(b, t)));
  }

  function snapshotHeading(s: Snapshot, tabId: number, end = s.offset + s.text.length, nextOffset = s.nextOffset): string {
    const range = nextOffset === null && s.offset === 0 ? `${s.total} chars` : `chars ${s.offset}-${end} of ${s.total}`;
    const more = nextOffset === null ? "" : `; more with offset=${nextOffset}`;
    const scroll = `scrollY ${s.scroll.y}/${s.scroll.height}, viewport ${s.scroll.viewport}`;
    // A page-controlled heading must leave space for the actual snapshot.
    const cleanTitle = sanitizeText(s.title || "").slice(0, 1000);
    const cleanUrl = sanitizeText(s.url || "").slice(0, 4000);
    const state = [s.visibilityState, s.readyState].filter(Boolean).join(", ");
    return `# ${cleanTitle}\n${cleanUrl}\n(tab ${tabId}${state ? `; ${state}` : ""}; ${range}${more}; ${s.refs} refs; ${scroll})\n\n`;
  }

  async function setEnabled(on: boolean, ctx: ExtensionContext): Promise<string> {
    const active = await pi.getActiveTools();
    if (on) {
      const activeSession = session ??= { ctx, ready: false };
      try {
        await getBridge();
        await pi.setActiveTools([...new Set([...active, ...TOOL_NAMES])]);
        if (session !== activeSession || !browserInfo) throw new Error("Firefox disconnected while enabling control");
        activeSession.ready = true;
        return `Firefox control on (add-on ${browserInfo.version}${browserInfo.paused ? ", paused from toolbar" : ""}).`;
      } catch (e) {
        if (session === activeSession && !activeSession.ready) disconnect();
        throw e;
      }
    }
    disconnect();
    await pi.setActiveTools(active.filter((n) => !TOOL_NAMES.includes(n)));
    ctx.ui.setStatus(STATUS_KEY, undefined);
    return "Firefox control off.";
  }

  async function ensureHostInstalled(ctx: { ui: { notify(msg: string, type: "info" | "warning" | "error"): void } }): Promise<void> {
    const status = checkHostStatus();
    if (!status.installed || status.stale) {
      const res = await installHost({ silent: true });
      ctx.ui.notify(
        `Native host ${!status.installed ? "was not installed" : "was outdated"}; registered automatically at ${res.manifestPaths[0]}.`,
        "info",
      );
    }
  }

  pi.registerFlag("firefox", { description: "Enable Firefox browser control at startup", type: "boolean", default: false });

  pi.registerCommand("firefox", {
    description: "Control your Firefox browser: /firefox [on|off|status|setup|uninstall]",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      try {
        if (arg === "setup") {
          const res = await installHost();
          ctx.ui.notify(
            `Native messaging host registered successfully:\n` +
              `• Wrapper: ${res.wrapperPath}\n` +
              `• Manifest(s): ${res.manifestPaths.join(", ")}\n` +
              `• Runtime: ${res.runtime.type} (${res.runtime.path})\n\n` +
              `${ZEN_ADDON_INSTALL} Then run /firefox on.`,
            "info",
          );
          return;
        }

        if (arg === "uninstall") {
          if (session) await setEnabled(false, ctx);
          const res = await uninstallHost();
          ctx.ui.notify(
            `Native messaging host uninstalled:\n` +
              `• Removed manifests: ${res.removedManifests.join(", ") || "none"}\n` +
              `• Removed files: ${res.removedFiles.join(", ") || "none"}\n` +
              `• Host dir: ${res.stableHostDir} (${res.removedDir ? "removed" : "kept non-empty"})`,
            "info",
          );
          return;
        }

        if (arg === "status") {
          const status = checkHostStatus();
          const hostDesc = !status.installed
            ? "NOT installed (run /firefox setup)"
            : status.stale
              ? `installed but outdated (${status.reason})`
              : `ready (v${status.version})`;
          const tabDesc = selection.current !== undefined ? `, current tab ${selection.current}` : "";
          ctx.ui.notify(
            `Firefox control ${session ? "ON" : "OFF"}${tabDesc}.\nHost: ${hostDesc}.\nBridge dir: ${getSocketDir()}`,
            "info",
          );
          return;
        }

        if (arg === "on") {
          await ensureHostInstalled(ctx);
          ctx.ui.notify(await setEnabled(true, ctx), "info");
          return;
        }

        if (arg === "off") {
          ctx.ui.notify(await setEnabled(false, ctx), "info");
          return;
        }

        if (!arg) {
          const next = !session;
          if (next) await ensureHostInstalled(ctx);
          ctx.ui.notify(await setEnabled(next, ctx), "info");
          return;
        }

        ctx.ui.notify("Usage: /firefox [on|off|status|setup|uninstall]", "warning");
      } catch (e) {
        ctx.ui.notify(`Firefox: ${e instanceof Error ? e.message : e}`, "error");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (!pi.getFlag("firefox")) return;
    try {
      await ensureHostInstalled(ctx);
      ctx.ui.notify(await setEnabled(true, ctx), "info");
    } catch (e) {
      ctx.ui.notify(`Firefox: ${e instanceof Error ? e.message : e}`, "error");
    }
  });

  pi.on("session_shutdown", async () => {
    disconnect();
  });

  const tabId = z.number().int().optional().describe("Target tab id from this connection; defaults to the current tab, including one sent from the browser popup");

  pi.registerTool({
    name: "firefox_tabs",
    label: "Firefox Tabs",
    description:
      "List or manage tabs in the user's real Firefox (logged-in sessions). " +
      "list: all tabs (* = current, agent = opened by you). open: new background agent tab (grouped under 'omp'). " +
      "select/activate/open: match a unique existing tab by target URL or title substring. If multiple match, use an explicit tabId. " +
      "select: make tabId the current tab for other firefox_* tools without focusing it. activate: bring tab to front. close: close a tab. " +
      "Only select/act on the user's own tabs when they asked you to.",
    parameters: z.object({
      action: z.enum(["list", "open", "select", "activate", "close"]).default("list"),
      tabId: z.number().int().optional().describe("ID from this connection; for open, borrow this tab and require it to match target if given"),
      target: z.string().optional().describe("URL or title substring to match an existing tab (for select/activate/open)"),
      url: z.string().optional().describe("For open"),
      active: z.boolean().optional().describe("open: focus the new tab (default false)"),
    }).strict(),
    defaultInactive: true,
    approval: (args) => {
      const a = args as { action?: string; tabId?: number };
      return !a.action || a.action === "list" ? "read" : a.action === "select" ? readIfAgentTab(a.tabId) : "exec";
    },
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const action = params.action ?? "list";
      if (action === "list") {
        const b = await getBridge();
        const tabs = await rpc<TabInfo[]>(b, "tabs", { action }, signal);
        for (const t of tabs) noteTab(b, t);
        return text(tabs.map(tabLine).join("\n"), { count: tabs.length });
      }
      if (action === "select" || action === "activate") {
        let b: FirefoxBridge;
        let id: number;
        if (params.tabId === undefined && params.target) {
          b = await getBridge();
          const matched = await findTargetTab(b, params.target, signal);
          if (!matched) throw new Error(`No tab matches target ${JSON.stringify(params.target)}`);
          id = matched.id;
        } else {
          ({ b, id } = requireTab(params.tabId));
        }
        const t = noteTab(b, await rpc<TabInfo>(b, "tabs", { action: action === "select" ? "info" : action, tabId: id }, signal));
        const selected = selection.setFromTool(id, revision);
        return text(action === "select" ? `${selected ? "Current" : "Matched"} tab:\n${tabLine(t)}` : tabLine(t));
      }
      if (action === "close") {
        const { b, id } = requireTab(params.tabId);
        await rpc(b, "tabs", { action, tabId: id }, signal);
        assertConnection(b);
        knownTabs.delete(id);
        if (id === selection.current) selection.replace(undefined);
        return text(`Closed tab ${id}`);
      }

      const id = params.tabId;
      const b = id === undefined ? await getBridge() : requireTabBridge(id);
      let matched: TabInfo | undefined;
      if (id !== undefined) {
        matched = await rpc<TabInfo>(b, "tabs", { action: "info", tabId: id }, signal);
        if (params.target && !findMatchingTab([matched], params.target, tabLine)) {
          throw new Error(`Tab ${id} does not match target ${JSON.stringify(params.target)}`);
        }
      } else if (params.target) {
        matched = await findTargetTab(b, params.target, signal);
      }
      if (matched) {
        noteTab(b, matched);
        const selected = selection.setFromTool(matched.id, revision);
        const target = params.target ? ` matching ${JSON.stringify(params.target)}` : "";
        return text(`${selected ? "Borrowed" : "Matched"} existing tab${target}:\n${tabLine(matched)}`);
      }
      const t = noteTab(b, await rpc<TabInfo>(b, "tabs", { action, url: params.url, active: params.active }, signal));
      selection.setFromTool(t.id, revision);
      return text(tabLine(t));
    },
  });

  pi.registerTool({
    name: "firefox_navigate",
    label: "Firefox Navigate",
    description:
      "Navigate in the user's Firefox and (by default) return a page snapshot. With no current tab, or newTab:true, opens a background agent tab. " +
      "Pass target to borrow a unique existing tab by URL/title substring or use tabId to disambiguate. Never navigate a tab the user is reading unless they asked.",
    parameters: z.object({
      url: z.string().optional().describe("URL to load"),
      action: z.enum(["back", "forward", "reload"]).optional().describe("Instead of url"),
      target: z.string().optional().describe("Borrow an existing tab matching this URL or title substring; opens a new tab if no match"),
      tabId,
      newTab: z.boolean().optional().describe("Open url in a new agent tab"),
      snapshot: z.boolean().optional().describe("Return a page snapshot afterwards (default true)"),
      maxChars: z.number().int().optional().describe("Snapshot size cap (default 10000)"),
      timeoutMs: z.number().int().optional().describe("Load timeout (default 20000)"),
    }).strict(),
    defaultInactive: true,
    approval: "exec",
    async execute(_id, params, signal) {
      const revision = selection.revision;
      if (!params.url && !params.action && !params.target) throw new Error("Pass url, action, or target");
      const timeoutMs = params.timeoutMs ?? 20_000;
      const id = params.tabId ?? (params.target || (params.newTab && params.url) ? undefined : selection.current);
      const b = id === undefined ? await getBridge() : requireTabBridge(id);
      let tab: TabInfo;
      if (params.target && params.tabId === undefined) {
        const matched = await findTargetTab(b, params.target, signal);
        if (matched) {
          if (params.url || params.action) {
            tab = await rpc<TabInfo>(b, "navigate", { tabId: matched.id, url: params.url, action: params.action, timeoutMs }, signal, timeoutMs + 5000);
          } else {
            tab = matched;
          }
        } else if (params.url) {
          tab = await rpc<TabInfo>(b, "tabs", { action: "open", url: params.url, timeoutMs }, signal, timeoutMs + 5000);
        } else {
          throw new Error(`No tab matches target ${JSON.stringify(params.target)}`);
        }
      } else if (params.url && (params.newTab || id === undefined)) {
        tab = await rpc<TabInfo>(b, "tabs", { action: "open", url: params.url, timeoutMs }, signal, timeoutMs + 5000);
      } else {
        if (id === undefined) throw new Error("No current tab. List tabs and pass tabId, or send a tab from the browser popup.");
        tab = await rpc<TabInfo>(b, "navigate", { tabId: id, url: params.url, action: params.action, timeoutMs }, signal, timeoutMs + 5000);
      }
      noteTab(b, tab);
      selection.setFromTool(tab.id, revision);
      const head = tab.loaded === false ? `(load not complete after ${timeoutMs}ms)\n` : "";
      if (params.snapshot === false) return text(`${head}${tabLine(tab)}`, { tabId: tab.id });
      const snap = await rpc<Snapshot>(b, "snapshot", { tabId: tab.id, maxChars: params.maxChars ?? 10_000 }, signal);
      return text(head + snapshotHeading(snap, tab.id) + snap.text, { tabId: tab.id, url: snap.url });
    },
  });

  pi.registerTool({
    name: "firefox_snapshot",
    label: "Firefox Snapshot",
    description:
      "Read the current Firefox page as compact text. Interactive elements appear inline as `[N] role \"name\" …`; pass N as `ref` to firefox_act. " +
      "Refs stay valid until the page navigates. mode 'interactive' lists only refs (cheapest). scope 'viewport' limits to what is on screen. " +
      "Use selector to read part of the page, offset to page through long content.",
    parameters: z.object({
      tabId,
      mode: z.enum(["page", "interactive"]).optional().describe("page (default): text with inline refs; interactive: refs only"),
      scope: z.enum(["page", "viewport"]).optional(),
      selector: z.string().optional().describe("CSS selector of the subtree to read; in page mode expands contenteditable editors within it"),
      frameSelector: z.string().optional().describe("CSS selector of an iframe to read within (e.g. '#my-iframe')"),
      includePopovers: z.boolean().optional().describe("When selector is set, also append open portal listbox/menu/dialog elements rendered outside selector in <body>"),
      maxChars: z.number().int().optional().describe("Default 10000"),
      offset: z.number().int().optional().describe("Character offset for paging"),
      diff: z.boolean().optional().describe("Only changes since the last snapshot of the same tab, document, scope and character window; first call returns a baseline"),
    }).strict(),
    defaultInactive: true,
    approval: (args: unknown) => {
      const a = args as { tabId?: number } | undefined;
      // The popup can change an implicit target after approval.
      return readIfAgentTab(a?.tabId);
    },
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      checkSnapshotSupport(await tabCapabilities(b), params);
      const snap = await rpc<Snapshot>(
        b, "snapshot",
        {
          tabId: id,
          mode: params.mode,
          scope: params.scope,
          selector: params.selector,
          frameSelector: params.frameSelector,
          includePopovers: params.includePopovers,
          maxChars: params.maxChars ?? 10_000,
          offset: params.offset ?? 0,
        },
        signal,
      );
      selection.setFromTool(id, revision);
      const key = JSON.stringify([id, params.mode ?? "page", params.scope ?? "page", params.selector, params.frameSelector, params.includePopovers === true, snap.offset, params.maxChars ?? 10_000]);
      const heading = snapshotHeading(snap, id);
      const changes = history.observe(key, snap, params.diff === true, MAX_OUTPUT - heading.length);
      const details = { tabId: id, url: snap.url, nextOffset: snap.nextOffset };
      if (heading.length + changes.length <= MAX_OUTPUT) return text(heading + changes, details);

      const end = snap.offset + snap.text.length;
      let length = MAX_OUTPUT - snapshotHeading(snap, id, end, end).length;
      // Keep UTF-16 offsets but never leave a surrogate pair split across pages.
      const last = snap.text.charCodeAt(length - 1);
      const next = snap.text.charCodeAt(length);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) length--;
      const nextOffset = snap.offset + length;
      return text(snapshotHeading(snap, id, nextOffset, nextOffset) + snap.text.slice(0, length), { ...details, nextOffset });
    },
  });

  const waitCondition = {
    selector: z.string().optional(),
    frameSelector: z.string().optional().describe("CSS selector of an iframe containing the target selector"),
    text: z.string().optional().describe("wait: text substring in scope, otherwise in the document"),
    exactText: z.string().optional().describe("wait: exact visible element text (trimmed); requires selector"),
    exactValue: z.string().optional().describe("wait: exact element value, including empty string; requires selector"),
    image: z.enum(["decoded"]).optional().describe('wait: visible HTML <img> is complete, naturalWidth > 0, and decoded; requires selector and timeoutMs > 0'),
    previousSrc: z.string().min(1).optional().describe('wait: require img.currentSrc to differ from this exact string; requires image: "decoded"'),
    url: z.string().optional().describe("wait: URL substring"),
    gone: z.boolean().optional().describe("wait: until selector/text disappears"),
  };

  pi.registerTool({
    name: "firefox_act",
    label: "Firefox Act",
    description:
      "Run UI steps in order. Target by snapshot ref, CSS selector (+ text or exactText), or role + name or exactName. Text-filtered and role actions require one visible match. " +
      "Actions: click, dblclick, hover, focus, blur (no scroll or synthetic change), fill (replace text), type (append keystrokes), press (use value, not key: Enter, Tab, Escape, Control+a; defaults to focused element; synthetic Backspace does not natively edit contenteditable), " +
      "select (<select>; value = option text/value), check, uncheck, submit (enclosing form), scroll (up|down|top|bottom|pixels; reuse the returned ref for the same list; atEnd is the current physical end), " +
      "wait (selector/text, gone:true, url, or a final anyOf of named alternatives). For search, fill then wait with scope, changed:true and named results/empty markers. Check matched before continuing. " +
      "upload (files: local paths, relative to the working directory; target a file input, its label, or a container holding one — hidden inputs work, " +
      "e.g. selector 'input[type=file]'; no page JavaScript needed). Stops at the first failing step. " +
      "Events are synthetic (isTrusted=false). Confirm with the user before purchases, sends, posts, deletions, uploading private files, or other consequential submits.",
    parameters: z.object({
      tabId,
      steps: z
        .array(
          z.object({
            action: z.enum(actions),
            ref: z.number().int().optional(),
            ...waitCondition,
            role: z.string().optional().describe("Snapshot role, with name or exactName instead of ref/selector. Also for wait, not anyOf."),
            name: z.string().optional().describe("Case-sensitive substring of the role's name, including aria-label and labels"),
            exactName: z.string().optional().describe("Full name after collapsing whitespace"),
            offsetX: z.number().min(0).max(1).optional().describe("click/dblclick/hover: fraction from left, requires offsetY"),
            offsetY: z.number().min(0).max(1).optional().describe("Fraction from top, requires offsetX"),
            delayMs: z.number().int().min(0).max(5000).optional().describe("Standalone wait only, no other options"),
            text: z.string().optional().describe("wait: text substring in scope/document; other actions: require selector and match a unique visible element whose normalized text contains this substring"),
            exactText: z.string().optional().describe("wait: exact trimmed visible text; other actions: require selector and match a unique visible element whose normalized text equals this string"),
            scope: z.string().optional().describe("wait: CSS region for text, selectors and all anyOf branches. Put frameSelector on the outer wait."),
            changed: z.boolean().optional().describe("wait: require different nonblank rendered text in scope since the preceding fill/type in this batch"),
            loadingSelector: z.string().optional().describe("wait: visible loading marker in scope; aria-busy=true also blocks matching"),
            value: z.string().optional(),
            anyOf: z.array(z.object({ name: z.string().min(1).max(64), ...waitCondition }).strict()).min(2).max(16).optional()
              .describe("Last wait only: 2-16 uniquely named conditions sharing timeoutMs. First match in array order wins. Do not mix with other conditions."),
            files: z.array(z.string()).optional().describe("upload: local file paths"),
            timeoutMs: z.number().int().optional().describe("wait timeout (default 10000)"),
          }).strict(),
        )
        .min(1),
      snapshot: z.boolean().optional().describe("Return a fresh snapshot after the steps (default false)"),
      maxChars: z.number().int().optional(),
    }).strict(),
    defaultInactive: true,
    approval: "exec",
    async execute(_id, params, signal, _onUpdate, ctx) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      const waitBudget = validateSteps(params.steps);
      checkActSupport(await tabCapabilities(b), params.steps);
      const steps = [];
      for (const step of params.steps) {
        if (step.action === "upload") {
          const files = await stageFiles(step.files, ctx.cwd, chunk => rpc(b, "stageFile", chunk, signal));
          steps.push({ ...step, files });
        } else {
          steps.push(step);
        }
      }
      const res = await rpc<ActResult>(b, "act", { tabId: id, steps }, signal, waitBudget);
      if (res.code === "TAB_CLOSED") forgetTab(id);
      else selection.setFromTool(id, revision);
      const lines = res.steps.map((s, i) => `${i + 1}. ${s}`);
      const failedStep = res.failedStep ?? (res.error && !res.code ? res.steps.length + 1 : undefined);
      if (failedStep) lines.unshift(`failedStep: ${failedStep}. ${res.error}\nCheck the page before retrying. Completed steps:`);
      if (res.tabError) lines.push(`Tab unavailable: ${res.tabError}`);
      let body = lines.join("\n");
      if (params.snapshot && !res.tabError) {
        try {
          const snap = await rpc<Snapshot>(b, "snapshot", { tabId: id, maxChars: params.maxChars ?? 10_000 }, signal);
          body += `\n\n${snapshotHeading(snap, id)}${snap.text}`;
        } catch (e) {
          if (signal?.aborted) throw e;
          body += `\nSnapshot unavailable: ${e instanceof Error ? e.message : String(e)}`;
        }
      } else if (res.tab) {
        const cleanTitle = sanitizeText(res.tab.title || "");
        const cleanUrl = sanitizeText(res.tab.url || "");
        body += `\nnow: ${JSON.stringify(cleanTitle)} ${cleanUrl}`;
      }
      return text(body, { tabId: id, steps: res.steps, failedStep, code: res.code, error: res.error ?? null, matched: res.matched, scrolls: res.scrolls });
    },
  });

  pi.registerTool({
    name: "firefox_download",
    label: "Firefox Download",
    description:
      "Click a download link or SPA export button in Firefox and confirm the resulting browser download. Returns its local path, size, status and mimeType when available. " +
      "Supports HTTP(S) links (with optional expectedUrl) and SPA buttons without href (capturing attached blob:/data: downloads with saveAs:false to avoid the Save File dialog, or falling back to origin/referrer-matched browser downloads).",
    parameters: z.object({
      tabId,
      ref: z.number().int().optional().describe("Snapshot reference for the link or button"),
      selector: z.string().optional().describe("CSS selector for the link or button"),
      frameSelector: z.string().optional().describe("CSS selector of an iframe containing the target"),
      expectedUrl: z.string().optional().describe("Exact HTTP(S) download URL when known and different from href; omit for SPA blob:/data: export buttons"),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Maximum wait in milliseconds (default 30000)"),
    }).strict(),
    defaultInactive: true,
    approval: "exec",
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      const timeoutMs = params.timeoutMs ?? 30_000;
      const result = await rpc<{
        id: number;
        status: "complete" | "interrupted";
        path: string | null;
        size: number | null;
        bytesReceived: number;
        mimeType?: string;
        error: string | null;
      }>(b, "download", { ...params, tabId: id, timeoutMs }, signal, timeoutMs + 5000);
      selection.setFromTool(id, revision);
      const localPath = result.path === null ? "" : `: ${JSON.stringify(result.path)}`;
      const size = result.size === null ? `, ${result.bytesReceived} bytes received` : `, ${result.size} bytes`;
      const error = result.error === null ? "" : ` (${sanitizeText(result.error)})`;
      return text(`Download ${result.id} ${result.status}${localPath}${size}${error}`, { tabId: id, ...result });
    },
  });

  pi.registerTool({
    name: "firefox_save_image",
    label: "Firefox Save Image",
    description:
      "Save the underlying JPEG, PNG, or WebP resource of a visible, loaded HTML <img> (up to 16 MiB) to a private temporary file without re-encoding or sending image bytes into LLM context. " +
      "Supports data:, blob:, same-origin HTTP(S), and anonymous cross-origin CORS HTTP(S) in page context (no <canvas>; HTTP(S) may re-fetch in page context). " +
      "Provide either ref or selector (frameSelector requires selector). Returns local path, size, mimeType, naturalWidth, naturalHeight and source.",
    parameters: z.object({
      tabId,
      ref: z.number().int().min(1).optional().describe("Snapshot reference for the <img>"),
      selector: z.string().min(1).max(1000).optional().describe("CSS selector for the <img>"),
      frameSelector: z.string().min(1).max(1000).optional().describe("CSS selector of a same-origin iframe containing selector (not with ref)"),
      timeoutMs: z.number().int().min(1000).max(300000).optional().describe("Maximum wait in milliseconds (default 30000)"),
    }).strict(),
    defaultInactive: true,
    approval: "exec",
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      if ((params.ref === undefined) === !params.selector) throw new Error("save-image: provide either ref or selector");
      if (params.ref !== undefined && params.frameSelector !== undefined) throw new Error("save-image: use frameSelector with selector, not ref");
      checkSaveImageSupport(await tabCapabilities(b));
      const timeoutMs = params.timeoutMs ?? 30_000;
      const raw = await rpc<{
        data: string;
        size: number;
        mimeType: string;
        naturalWidth: number;
        naturalHeight: number;
        source: "http" | "blob" | "data";
      }>(b, "saveImage", { tabId: id, ref: params.ref, selector: params.selector, frameSelector: params.frameSelector, timeoutMs }, signal, timeoutMs + 5000);
      selection.setFromTool(id, revision);
      const saved = await writeSavedImage(raw);
      return text(
        `Saved ${saved.mimeType} (${saved.naturalWidth}x${saved.naturalHeight}, ${saved.size} bytes, ${saved.source}): ${JSON.stringify(saved.path)}`,
        { tabId: id, ...saved },
      );
    },
  });

  pi.registerTool({
    name: "firefox_eval",
    label: "Firefox Eval",
    description:
      "Run JavaScript in a Firefox page (extension content-script world: full DOM access, not blocked by page CSP). " +
      "Requires the user to enable 'Allow page JavaScript' in the OMP Browser Bridge popup in Firefox (disabled by default). " +
      "`code` is an async function body; `return` a JSON-able value. " +
      "In scope: `document`, `window`, `page` (= window.wrappedJSObject, the page's own JS globals), `args`, `ref(n)` (element for snapshot ref n). " +
      "DOM nodes in results are summarized.",
    parameters: z.object({
      code: z.string().describe("Async function body, e.g. `return [...document.querySelectorAll('h2')].map(h => h.textContent)`"),
      args: z.array(z.unknown()).optional(),
      frameSelector: z.string().optional().describe("CSS selector of an iframe to evaluate within"),
      tabId,
      timeoutMs: z.number().int().optional().describe("Default 15000"),
    }).strict(),
    defaultInactive: true,
    approval: "exec",
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      const timeoutMs = params.timeoutMs ?? 15_000;
      const value = await rpc<unknown>(b, "eval", { tabId: id, code: params.code, args: params.args ?? [], frameSelector: params.frameSelector, timeoutMs }, signal, timeoutMs + 5000);
      selection.setFromTool(id, revision);
      const out = typeof value === "string" ? value : JSON.stringify(value, null, 1);
      return text(out ?? "undefined", { tabId: id });
    },
  });

  pi.registerTool({
    name: "firefox_extract",
    label: "Firefox Extract",
    description:
      "Read structured data without page JavaScript. kind 'table' reports matchedTables and selects a zero-based tableIndex, preserving headers, empty cells, row groups and spans. " +
      "kind 'items': fields maps names to CSS selectors for text (':scope' or '' for self), {selector:'a',attr:'href'} for raw HTML attributes, or {selector:'img',prop:'naturalWidth'} for read-only metrics (naturalWidth, naturalHeight, complete, currentSrc, rectWidth, rectHeight). Omit selector to target the item. Missing fields or inapplicable img metrics are null; URLs can be relative. " +
      "Follow nextOffset for more rows or items. A truncated row or item has clipped text or omitted cells.",
    parameters: z.object({
      tabId,
      kind: z.enum(["table", "items"]),
      tableIndex: z.number().int().min(0).optional().describe("For table only: zero-based match in DOM order (default 0); independent of row offset"),
      selector: z.string().min(1).max(1000).describe("CSS selector for the table or for each repeated item"),
      fields: z.record(z.string().min(1).max(32), z.union([
        z.string().max(1000),
        z.object({ selector: z.string().max(1000).optional(), attr: z.string().min(1) }).strict(),
        z.object({ selector: z.string().max(1000).optional(), prop: z.enum(extractProperties) }).strict(),
      ])).optional().describe("For items: up to 16 text selectors, attribute descriptors, or property descriptors, e.g. {id:{attr:'data-id'},nw:{selector:'img',prop:'naturalWidth'}}"),
      frameSelector: z.string().min(1).max(1000).optional().describe("CSS selector of a same-origin iframe to read within"),
      offset: z.number().int().min(0).optional().describe("Zero-based row or item offset"),
      limit: z.number().int().min(1).max(100).optional().describe("Rows or items per page (default 25)"),
      maxTextChars: z.number().int().min(1).max(256).optional().describe("Character limit per cell or text field (default 160); attributes are not clipped"),
    }).strict(),
    defaultInactive: true,
    approval: (args: unknown) => {
      const a = args as { tabId?: number } | undefined;
      return readIfAgentTab(a?.tabId);
    },
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      if (params.kind !== "table" && params.tableIndex !== undefined) throw new Error("tableIndex requires kind table");
      checkAttributeSupport(await tabCapabilities(b), params.fields);
      const result = await rpc<{ nextOffset: number | null; tableIndex?: number }>(b, "extract", { ...params, tabId: id }, signal);
      checkTableResult(params, result);
      selection.setFromTool(id, revision);
      return text(JSON.stringify(result), { tabId: id, nextOffset: result.nextOffset });
    },
  });

  pi.registerTool({
    name: "firefox_screenshot",
    label: "Firefox Screenshot",
    description:
      "Capture a Firefox tab as an image (works for background tabs). Default: visible viewport. fullPage, or crop to an element by ref/selector. " +
      "Prefer firefox_snapshot for reading; use screenshots for layout/visual questions.",
    parameters: z.object({
      tabId,
      fullPage: z.boolean().optional(),
      ref: z.number().int().optional(),
      selector: z.string().optional(),
      frameSelector: z.string().optional().describe("CSS selector of an iframe containing the target selector"),
      format: z.enum(["png", "jpeg"]).optional().describe("Default png"),
    }).strict(),
    defaultInactive: true,
    approval: (args: unknown) => {
      const a = args as { tabId?: number } | undefined;
      return readIfAgentTab(a?.tabId);
    },
    async execute(_id, params, signal) {
      const revision = selection.revision;
      const { b, id } = requireTab(params.tabId);
      const format = params.format ?? "png";
      const shot = await rpc<Screenshot>(b, "screenshot", { tabId: id, fullPage: params.fullPage, ref: params.ref, selector: params.selector, frameSelector: params.frameSelector, format }, signal);
      selection.setFromTool(id, revision);
      const comma = shot.dataUrl.indexOf(",");
      const mimeType = shot.dataUrl.slice(5, shot.dataUrl.indexOf(";"));
      const actualFormat = shot.format ?? (mimeType === "image/png" ? "png" : "jpeg");
      const size = shot.rect ? `, ${Math.round(shot.rect.width)}x${Math.round(shot.rect.height)} CSS px` : " viewport";
      const notes: string[] = [];
      if (shot.clipped && shot.elementRect) {
        notes.push(`Clipped from ${Math.round(shot.elementRect.width)}x${Math.round(shot.elementRect.height)}`);
      } else if (shot.clipped) {
        notes.push("Clipped by enclosing container");
      }
      const encoding: string[] = [];
      if (actualFormat !== format || (shot.scale !== undefined && shot.scale !== 1)) {
        encoding.push(actualFormat === "jpeg" && shot.quality !== undefined ? `JPEG quality ${shot.quality}` : actualFormat.toUpperCase());
        if (shot.scale !== undefined && shot.scale !== 1) encoding.push(`scale ${shot.scale}`);
      }
      if (encoding.length) notes.push(encoding.join(", "));
      const summary = `Screenshot of tab ${id}${size}${notes.length ? `. ${notes.join(". ")}.` : ""}`;
      const details: Record<string, unknown> = { tabId: id, format: actualFormat };
      if (shot.rect !== undefined) details.rect = shot.rect;
      if (shot.elementRect !== undefined) details.elementRect = shot.elementRect;
      if (typeof shot.clipped === "boolean") details.clipped = shot.clipped;
      if (actualFormat === "jpeg" && shot.quality !== undefined) details.quality = shot.quality;
      if (shot.scale !== undefined) details.scale = shot.scale;
      return {
        content: [
          { type: "text" as const, text: summary },
          { type: "image" as const, data: shot.dataUrl.slice(comma + 1), mimeType },
        ],
        details,
      };
    },
  });
}
