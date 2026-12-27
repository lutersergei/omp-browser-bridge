#!/usr/bin/env bun
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FirefoxBridge, TabClosedError } from "./client.ts";
import { actions } from "../firefox/steps.js";
import { checkActSupport, checkAttributeSupport, checkSaveImageSupport, checkSnapshotSupport, checkTableResult, validateOptions } from "./arguments.mjs";
import { buildFilteredSnapshotResponse, filterSnapshotText, formatActFailure, hintForUnknownCommand, parseCliArgs, parseCommandPayload, prepareSnapshotParams } from "./cli-input.mjs";
import { writeSavedImage } from "./image-file.mjs";
import { type ActResult, stageFiles } from "./index.ts";
import { createActDiff } from "./snapshot-diff.mjs";
import { findMatchingTabs } from "./tab-target.mjs";

const extractHelp = `zen-bridge extract HANDLE JSON | -
  {"kind":"table","selector":"article.markdown-body table","tableIndex":1}
    tableIndex is zero-based (default 0); matchedTables counts matching HTML tables
    in DOM order, including tables in separate wrappers. total counts rows in
    the selected table. Keep tableIndex unchanged when paging through its rows.
  {"kind":"items","selector":".card","fields":{"title":"h2","id":{"attr":"data-id"},"url":{"selector":"a","attr":"href"},"nw":{"selector":"img","prop":"naturalWidth"}}}
    fields: 1-16 names. A CSS string reads text; ":scope" or "" reads the item.
    {attr,selector?} reads a raw HTML attribute on the first matching child or,
    without selector, on the item. Relative URLs stay relative. Missing: null;
    present but empty: "". Attributes are never clipped; narrow oversized records.
    {prop,selector?} (status.extractProperties) reads one of: naturalWidth,
    naturalHeight, complete, currentSrc, rectWidth, rectHeight (typed JSON;
    img-only metrics return null on other elements; currentSrc follows the page
    budget and is not clipped). Do not combine attr and prop in one field.
  Both: selector (CSS), optional frameSelector (same-origin iframe), offset
  (zero-based row/item, default 0), limit (1-100, default 25), maxTextChars
  (1-256 per cell/text field, default 160). Check truncated and follow nextOffset.`;

const actHelp = `zen-bridge act HANDLE JSON | -
  {"steps":[{"action":"click","ref":3},{"action":"wait","selector":"[role=status]","exactText":"Saved","timeoutMs":5000}],"diff":{"selector":"main"}}
  steps: nonempty array. Actions: ${actions.join(", ")}.
  Target: ref from snapshot, CSS selector (+ text/exactText for actions), or
    role + name/exactName (also wait, not anyOf). Optional frameSelector.
    Text = element text; name includes aria-label and labels. Case-sensitive
    substring or exact after normalizing whitespace. Actions require a unique
    visible match across shadow roots and visible same-origin frames.
  click/dblclick/hover: offsetX + offsetY fractions from top left (0..1).
  {"action":"wait","delayMs":400} pauses 0..5000 ms; no other fields.
  fill: replace text; type: append; select: option text/value. Supply value.
    To clear a field explicitly pass "value":"" with fill.
  blur: remove focus from the target element without scrolling or synthetic change.
  press: {"action":"press","value":"Enter"} (not "key"); also "Control+a".
    Defaults to the focused element. Synthetic key events do not perform native
    contenteditable edits: Backspace can succeed without deleting in ProseMirror or TipTap.
  scroll: value "up", "down", "top", "bottom" or pixels (default target: page).
    Fixed layouts try a visible nested list. Reuse scrolls[].ref for the next
    step. Each entry has step, scrollY, maxScrollY, atEnd and settled. Up/down
    overlap by 25%. atEnd is the current extent, not proof the server is done.
    If settled is false, check the rows again before advancing.
  upload: files is a list of local paths, up to 50 MB per step.
  wait: selector (any visible match; gone:true waits until all matches are absent),
    text (visible textContent substring only; does NOT match aria-label - use
    role + name/exactName for icon buttons), url (substring), frameSelector,
    timeoutMs (default 10000).
    For exact matches use selector and either exactText (trimmed visible text of
    any matching element) or exactValue (including ""); omit text and gone.
    Note: loaded:true on open/navigate means document complete, not SPA UI ready;
    follow with a targeted wait for the expected element or list.
    For images (status.imageWait): selector + image:"decoded" (requires
    timeoutMs > 0; checks visible HTML <img>, complete, naturalWidth > 0, and
    decode()). Target the specific image selector (not broad "img" when icons
    precede it); discover it first with extract on "img" using id/class/naturalWidth/rectWidth
    (omit currentSrc during discovery to stay within the 30 KB record budget).
    Optional non-empty previousSrc requires exact img.currentSrc to
    change before decoding; proves the chosen resource URL changed, not pixel
    identity. Works inside anyOf and scope (without changed).
  Final step only: {"action":"wait","timeoutMs":5000,"anyOf":[{"name":"error","selector":"[role=alert]"},{"name":"confirm","selector":"[role=dialog]"},{"name":"saved","selector":"#status","exactText":"Saved"}]}
    2-16 unique names; each condition uses the same wait fields. One shared
    timeoutMs outside anyOf. First matching entry in array order wins.
    Read result.matched before deciding what to do next.
  Scoped search (requires status.scopedWait):
  {"steps":[{"action":"fill","selector":"#search","value":"Bach"},{"action":"wait","scope":"#results","changed":true,"loadingSelector":".spinner","anyOf":[{"name":"empty","selector":".no-results"},{"name":"found","selector":".row","text":"Bach"}]}]}
    scope is a CSS region. All selectors and text stay inside it. Put scope,
    frameSelector and loadingSelector on the outer wait. Visible loading markers
    and aria-busy=true suppress matches. changed:true compares nonblank visible
    text with the region just before the preceding fill/type in this batch.
    Identical results time out. Use an explicit empty marker, never a blank list.
  Root options: diff (snapshot options for before/after comparison; missing
    diff.selector before/after is handled cleanly, returning a baseline when
    a region appears or an absence notice if it disappears), timeoutMs
  (navigation wait per action, default 15000). Stops on error; do not retry blindly.
  Step failure: exit 1, JSON on stderr with error, steps already completed and
  failedStep (1-based). A click is not proof of a save. Verify before retrying.
  wait timeoutMs:0 checks once. If only the final snapshot fails, act returns
  steps, matched (if applicable), diff:null and diffError. Do not repeat the action.`;

const help = `zen-bridge status | find 'title or URL fragment' | open URL [--snapshot [JSON]] | receive [label]
zen-bridge snapshot|extract|act|download|save-image|screenshot|navigate|eval HANDLE [JSON|-]
zen-bridge activate|close HANDLE

find returns one tab or {candidates:[...]} on success. No match exits 1.
active = selected in its window; discarded = unloaded to save memory.
Use the handle from find/open/receive, never a bare tab number. Pass one JSON
object or '-' for stdin (use heredoc - <<'JSON' for quotes/Cyrillic). Output is JSON.
Failed actions exit nonzero; do not retry clicks.
  snapshot   {"selector":"main","maxChars":5000}  (resume with offset=nextOffset)
             match: regex/text line filter (case-insensitive; scans up to 180k chars;
             optional contextLines 0..10, default 1) - great for long GitHub/doc pages.
             mode: "page" (default, text and refs) | "interactive" (refs only)
             scope: "page" (default) | "viewport" (visible area only)
             includePopovers: true (status.snapshotPopovers) appends open portal
             listbox/menu/dialog popovers mounted outside selector in <body>.
             Use selector in page mode to read full contenteditable blocks.
  extract    {"kind":"table","selector":"table","tableIndex":0}  (returns matchedTables)
             {"kind":"items","selector":".card","fields":{"text":":scope","url":{"selector":"a","attr":"href"},"w":{"selector":"img","prop":"naturalWidth"}}}
             Shorthand accepted in CLI: {"selector":"select option","attr":"value"}
  act        {"steps":[{"action":"click","ref":3},{"action":"wait","selector":"[role=status]","exactText":"Saved"}],"diff":{"selector":"main"}}
             CLI also accepts a bare step array [...] or single {"action":...} object.
             Actions: ${actions.join(", ")}.
             ref, selector (+text/exactText), or role + name/exactName; pointer offsets and wait.delayMs: see act --help.
             press: {"action":"press","value":"Backspace"} (CLI also accepts "key"); synthetic, no native contenteditable edits.
             wait: selector, frameSelector, text (visible text only), role+name (aria-label), url, gone, exactText, exactValue, image:"decoded" (+previousSrc), timeoutMs
             Final wait: anyOf with named conditions returns matched. See act --help.
  download   {"selector":"a[download]"}  or {"ref":44} for SPA buttons without href
             Supports HTTP(S) links (optional expectedUrl) and SPA blob:/data: buttons
             (status.spaDownload): intercepts attached blob:/data: clicks and saves via
             downloads.download({saveAs:false}) without a Save File dialog even when
             browser.download.useDownloadDir is false. Detached links/server buttons
             fall back to browser downloads (may still prompt if useDownloadDir=false).
  save-image {"selector":"#imgPage","timeoutMs":30000}  (status.saveImage; ref or selector, +frameSelector with selector)
             Saves a visible ready HTML <img> (JPEG/PNG/WebP, up to 16 MiB) to a private temp file without re-encoding.
             Supports data:, blob:, same-origin HTTP(S) and anonymous CORS HTTP(S) in page context (no <canvas>).
             Returns {"status":"complete","path":"...","size":...,"mimeType":"...","naturalWidth":...,"naturalHeight":...,"source":"http|blob|data"}.
  screenshot HANDLE                          current viewport; JSON optional (same as '{}')
  screenshot HANDLE '{"selector":"main"}'    capture the element in document coordinates (clipped to nested scrollports)
  screenshot HANDLE '{"fullPage":true}'      whole page, up to 16384 CSS px high
             Returns {"path":"...","rect":...,"format":...,"scale":...} (+elementRect, clipped for elements; quality for JPEG).
  navigate   'https://example.org/' [--snapshot [JSON]]  (or back|forward|reload, or {"url":"...","snapshot":true|{...}})
  eval       {"code":"return document.title"}  (requires browser opt-in)
receive waits up to 120 seconds for Send current tab (set ZEN_BRIDGE_AGENT to
customize the popup label prefix, default CLI). To compare a region before
and after an action, include diff:{} or diff:{selector:...} in act.
Details: zen-bridge act --help | zen-bridge extract --help`;

type Tab = { id: number; title: string; url: string; loaded?: boolean; active: boolean; discarded: boolean };
type Info = {
  version: string;
  browserSession: string;
  paused: boolean;
  tabHandoff: boolean;
  exactWait: boolean;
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
};
type Params = Record<string, unknown>;
type Step = { action: string; files?: string[]; timeoutMs?: number };
type SnapshotFilter = { pattern: string; regex: RegExp; contextLines: number };
type SnapshotConfig = { params: Params; filter: SnapshotFilter | null };
type SnapshotResponse = {
  title: string;
  url: string;
  documentId: string;
  text: string;
  offset: number;
  total: number;
  nextOffset: number | null;
  refs: number;
  visibilityState?: string;
  readyState?: string;
  scroll: { y: number; height: number; viewport: number };
};

const MATCH_CHUNK_CHARS = 30_000;
const MATCH_MAX_SCAN_CHARS = 180_000;

function webUrl(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Use an HTTP(S) URL");
  return url.href;
}

function parseSnapshotConfig(value: unknown, path: string): SnapshotConfig {
  const obj = value === true ? {} : typeof value === "string" ? JSON.parse(value) : value;
  const prepared = prepareSnapshotParams(obj, path);
  validateOptions("snapshot", prepared.params);
  return prepared as SnapshotConfig;
}

async function parameters(cmd: string, raw: string | undefined, snapshotFlag?: string | boolean) {
  if (raw === "-") {
    raw = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) raw += chunk;
  }
  const parsed = parseCommandPayload(cmd, raw);
  let snapshotConfig: SnapshotConfig | undefined;
  let p = parsed as Params;

  if (cmd === "snapshot") {
    const prepared = prepareSnapshotParams(parsed, "snapshot");
    p = prepared.params as Params;
    snapshotConfig = prepared as SnapshotConfig;
  } else if (cmd === "navigate" && p && typeof p === "object" && !Array.isArray(p)) {
    const navSnapshot = p.snapshot;
    if (navSnapshot !== undefined) {
      if (navSnapshot !== false) {
        snapshotConfig = parseSnapshotConfig(navSnapshot, "navigate.snapshot");
      }
      p = { ...p };
      delete p.snapshot;
    }
    if (snapshotFlag !== undefined) {
      snapshotConfig = parseSnapshotConfig(snapshotFlag, "navigate --snapshot");
    }
  }

  return { p, actBudget: validateOptions(cmd, p), snapshotConfig };
}

async function readSnapshot(bridge: FirefoxBridge, info: Info, tabId: number, config: SnapshotConfig) {
  checkSnapshotSupport(info, config.params);
  if (!config.filter) {
    return bridge.call<SnapshotResponse>("snapshot", { ...config.params, tabId });
  }
  const outMaxChars = typeof config.params.maxChars === "number" && config.params.maxChars > 0
    ? config.params.maxChars : 10_000;
  const explicitOffset = typeof config.params.offset === "number" ? config.params.offset : undefined;
  if (explicitOffset !== undefined) {
    const page = await bridge.call<SnapshotResponse>("snapshot", { ...config.params, tabId });
    const filtered = filterSnapshotText(page.text, config.filter, outMaxChars);
    return buildFilteredSnapshotResponse(page, filtered, page.text.length, page.nextOffset, explicitOffset);
  }
  let offset = 0;
  let fullText = "";
  let first: SnapshotResponse | undefined;
  let nextOffset: number | null = null;
  while (fullText.length < MATCH_MAX_SCAN_CHARS) {
    const page = await bridge.call<SnapshotResponse>("snapshot", {
      ...config.params, tabId, offset, maxChars: MATCH_CHUNK_CHARS,
    });
    if (!first) first = page;
    fullText += page.text;
    nextOffset = page.nextOffset;
    if (nextOffset === null || !page.text.length) break;
    offset = nextOffset;
  }
  const filtered = filterSnapshotText(fullText, config.filter, outMaxChars);
  return buildFilteredSnapshotResponse(first!, filtered, fullText.length, nextOffset, undefined);
}

async function receive(label: string) {
  const tab = Promise.withResolvers<number | undefined>();
  let received = false;
  const bridge = await FirefoxBridge.connect({
    onTabHandoff(_, id) {
      if (received) return false;
      received = true;
      tab.resolve(id);
      return true;
    },
    onClose() { tab.resolve(undefined); },
  });
  const timeout = setTimeout(() => tab.reject(new Error("No tab received in 120 seconds")), 120_000);
  try {
    const info = await bridge.call<Info>("ping", {});
    if (!info.tabHandoff || info.paused) throw new Error("Enable handoff and resume agent control in Zen");
    const agentPrefix = Array.from((process.env.ZEN_BRIDGE_AGENT || "CLI").replace(/[\x00-\x1f]/g, " ").trim()).slice(0, 24).join("") || "CLI";
    const name = `${agentPrefix}: ${Array.from(label.replace(/[\x00-\x1f]/g, " ")).slice(0, 80).join("")} (PID ${process.pid})`;
    await bridge.call("registerSession", { label: name });
    console.error(`Zen: select ${name} and click Send current tab`);
    const id = await tab.promise;
    if (id === undefined) throw new Error("Firefox disconnected while waiting for a tab");
    // The info request follows the handoff acknowledgment on the same connection.
    return describe(info, await bridge.call<Tab>("tabs", { action: "info", tabId: id }));
  } finally {
    clearTimeout(timeout);
    bridge.close();
  }
}

function describe(info: Info, t: Tab) {
  return { handle: `${info.browserSession}:${t.id}`, title: t.title, url: t.url, active: t.active, discarded: t.discarded, loaded: t.loaded };
}

async function execute(bridge: FirefoxBridge, cmd: string, arg: string, p: Params, actBudget?: number, snapshotConfig?: SnapshotConfig) {
  const info = await bridge.call<Info>("ping", {});
  if (cmd === "status") return {
    version: info.version, paused: info.paused, handoff: info.tabHandoff, exactWait: info.exactWait,
    waitAnyOf: !!info.waitAnyOf, scopedWait: !!info.scopedWait, scrollMetrics: !!info.scrollMetrics,
    extractAttributes: !!info.extractAttributes, extractProperties: !!info.extractProperties,
    imageWait: !!info.imageWait, screenshotMetadata: !!info.screenshotMetadata,
    blur: !!info.blur, saveImage: !!info.saveImage, actionText: !!info.actionText,
    roleName: !!info.roleName, pointerOffsets: !!info.pointerOffsets, delayMs: !!info.delayMs,
    spaDownload: !!info.spaDownload, snapshotPopovers: !!info.snapshotPopovers,
  };
  if (cmd === "open") {
    const tab = await bridge.call<Tab>("tabs", { action: "open", url: webUrl(arg) });
    const out = describe(info, tab);
    if (!snapshotConfig) return out;
    try { return { ...out, snapshot: await readSnapshot(bridge, info, tab.id, snapshotConfig) }; }
    catch (e) { return { ...out, snapshot: null, snapshotError: e instanceof Error ? e.message : String(e) }; }
  }
  if (cmd === "find") {
    if (!arg?.trim()) throw new Error("Supply part of the title or URL");
    const tabs = await bridge.call<Tab[]>("tabs", { action: "list" });
    const matches = findMatchingTabs(tabs, arg);
    if (!matches.length) throw new Error("No matching tab");
    if (matches.length === 1) return describe(info, matches[0]);
    return { candidates: matches.map(t => describe(info, t)) };
  }
  const [session, number, ...more] = (arg ?? "").split(":");
  if (session !== info.browserSession || !/^\d+$/.test(number) || more.length || !Number.isSafeInteger(Number(number))) {
    throw new Error("Missing or stale tab handle. Find or receive the tab again.");
  }
  const tabId = Number(number);
  if (cmd === "close" || cmd === "activate") return bridge.call("tabs", { action: cmd, tabId });
  if (cmd === "act") {
    const steps = p.steps as Step[];
    checkActSupport(info, steps);
    if (p.diff && typeof p.diff === "object") checkSnapshotSupport(info, p.diff);
    const actDiff = p.diff
      ? createActDiff(
          (params: Params) => bridge.call<{ url: string; documentId: string; text: string; missing?: boolean }>("snapshot", { ...params, tabId }),
          p.diff,
        )
      : null;
    if (actDiff) await actDiff.before();
    for (const step of steps) {
      if (step.action === "upload") step.files = await stageFiles(step.files, process.cwd(), chunk => bridge.call("stageFile", chunk));
    }
    const result = await bridge.call<ActResult>("act", { tabId, steps, timeoutMs: p.timeoutMs }, { timeoutMs: actBudget });
    if (result.error) {
      // Older add-ons return the completed prefix without a separate step number.
      if (!result.code) result.failedStep ??= result.steps.length + 1;
      return result;
    }
    if (!actDiff) return result;
    try { return { ...result, diff: await actDiff.after() }; }
    catch (e) { return { ...result, diff: null, diffError: e instanceof Error ? e.message : String(e) }; }
  }
  if (cmd === "save-image") {
    checkSaveImageSupport(info);
    const timeoutMs = Number(p.timeoutMs ?? 30_000) + 5000;
    const raw = await bridge.call<{
      data: string;
      size: number;
      mimeType: string;
      naturalWidth: number;
      naturalHeight: number;
      source: string;
    }>("saveImage", { ...p, tabId }, { timeoutMs });
    return writeSavedImage(raw);
  }
  if (cmd === "screenshot") {
    type ShotRect = { x?: number; y?: number; width: number; height: number };
    type Shot = {
      dataUrl: string;
      rect?: ShotRect | null;
      elementRect?: ShotRect;
      clipped?: boolean;
      format?: "png" | "jpeg";
      quality?: number;
      scale?: number;
    };
    const shot = await bridge.call<Shot>(cmd, { ...p, tabId });
    const format = shot.format ?? (shot.dataUrl.startsWith("data:image/png;") ? "png" : "jpeg");
    const file = join(await mkdtemp(join(tmpdir(), "zen-shot-")), format === "png" ? "page.png" : "page.jpg");
    await writeFile(file, shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1), { encoding: "base64", mode: 0o600 });
    const out: Record<string, unknown> = { path: file };
    if (shot.rect !== undefined) out.rect = shot.rect;
    if (shot.elementRect !== undefined) out.elementRect = shot.elementRect;
    if (typeof shot.clipped === "boolean") out.clipped = shot.clipped;
    out.format = format;
    if (format === "jpeg" && shot.quality !== undefined) out.quality = shot.quality;
    if (shot.scale !== undefined) out.scale = shot.scale;
    return out;
  }
  if (cmd === "snapshot") return readSnapshot(bridge, info, tabId, snapshotConfig ?? { params: p, filter: null });
  if (cmd === "extract") checkAttributeSupport(info, p.fields);
  if (cmd === "navigate" && p.url !== undefined) p.url = webUrl(String(p.url));
  const timeoutMs = Number(p.timeoutMs ?? 30_000) + 5000;
  const result = await bridge.call<{ status?: string }>(cmd, { ...p, tabId }, { timeoutMs });
  if (cmd === "navigate" && snapshotConfig) {
    try { return { ...result, snapshot: await readSnapshot(bridge, info, tabId, snapshotConfig) }; }
    catch (e) { return { ...result, snapshot: null, snapshotError: e instanceof Error ? e.message : String(e) }; }
  }
  if (cmd === "extract") checkTableResult(p, result);
  if (cmd === "download" && result.status !== "complete") process.exitCode = 1;
  return result;
}

async function main() {
  const argv = process.argv.slice(2);
  const [firstCmd, firstArg, firstRaw] = argv;
  if (!firstCmd || firstCmd === "--help") return console.log(help);
  if (firstArg === "--help" && firstRaw === undefined) return console.log(firstCmd === "act" ? actHelp : firstCmd === "extract" ? extractHelp : help);
  const hint = hintForUnknownCommand(firstCmd);
  if (hint) throw new Error(hint);
  const { cmd, arg, raw, snapshotFlag } = parseCliArgs(argv);
  if (cmd === "receive") return console.log(JSON.stringify(await receive(arg || basename(process.cwd()))));
  let p: Params = {};
  let actBudget: number | undefined;
  let snapshotConfig: SnapshotConfig | undefined;
  if (cmd === "open") {
    if (snapshotFlag !== undefined) snapshotConfig = parseSnapshotConfig(snapshotFlag, "open --snapshot");
  } else if (!["status", "find", "activate", "close"].includes(cmd)) {
    ({ p, actBudget, snapshotConfig } = await parameters(cmd, raw, snapshotFlag));
  }
  const bridge = await FirefoxBridge.connect();
  try {
    const result = await execute(bridge, cmd, arg, p, actBudget, snapshotConfig);
    if (cmd === "act" && (result as ActResult).error) {
      console.error(JSON.stringify(formatActFailure(result as ActResult)));
      process.exitCode = 1;
    } else console.log(JSON.stringify(result));
  } finally { bridge.close(); }
}

main().catch(e => {
  const error = e instanceof Error ? e.message : String(e);
  console.error(JSON.stringify({ error, code: e instanceof TabClosedError ? e.code : undefined }));
  process.exitCode = 1;
});
