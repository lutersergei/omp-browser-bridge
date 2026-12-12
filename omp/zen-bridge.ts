#!/usr/bin/env bun
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FirefoxBridge } from "./client.ts";
import { stageFiles } from "./index.ts";
import { SnapshotHistory } from "./snapshot-diff.mjs";
import { findMatchingTabs } from "./tab-target.mjs";

const help = `zen-bridge status | find 'title or URL fragment' | open URL | receive [label]
zen-bridge snapshot|extract|act|download|screenshot|navigate|eval HANDLE [JSON|-]
zen-bridge activate|close HANDLE

find returns one tab or {candidates:[...]} on success. No match exits 1.
active = selected in its window; discarded = unloaded to save memory.
Use the handle from find/open/receive, never a bare tab number. Pass one JSON
object or '-' for stdin. Output is JSON. Failed actions exit nonzero; do not retry clicks.
  snapshot   {"selector":"main","maxChars":5000}  (resume with offset=nextOffset)
             mode: "page" (default, text and refs) | "interactive" (refs only)
             scope: "page" (default) | "viewport" (visible area only)
  extract    {"kind":"table","selector":"table"}  (also offset, limit)
  extract    {"kind":"items","selector":".card","fields":{"title":"h2"}}
  act        {"steps":[{"action":"click","ref":3},{"action":"wait","selector":"[role=status]","exactText":"Saved"}],"diff":{"selector":"main"}}
  act        {"steps":[{"action":"fill","selector":"#query","value":"example"},{"action":"wait","selector":"#query","exactValue":"example"}]}
  download   {"selector":"a[download]"}  (expectedUrl for buttons)
  screenshot HANDLE                          current viewport; JSON optional (same as '{}')
  screenshot HANDLE '{"selector":"main"}'    scroll to the element and capture it
  screenshot HANDLE '{"fullPage":true}'      whole page, up to 16384 CSS px high
             Returns the temporary image path as {"path":"..."}.
  navigate   {"url":"https://example.org/"}  (or action: back, forward, reload)
  eval       {"code":"return document.title"}  (requires browser opt-in)
receive waits up to 120 seconds for Send current tab. To compare a region before
and after an action, include diff:{} or diff:{selector:...} in act.`;

type Tab = { id: number; title: string; url: string; loaded?: boolean; active: boolean; discarded: boolean };
type Info = { version: string; browserSession: string; paused: boolean; tabHandoff: boolean; exactWait: boolean };
type Params = Record<string, unknown>;
type Step = { action: string; files?: string[]; timeoutMs?: number };

function webUrl(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Use an HTTP(S) URL");
  return url.href;
}

async function parameters(raw: string | undefined): Promise<Params> {
  if (raw === undefined) return {};
  if (raw === "-") {
    raw = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) raw += chunk;
  }
  const p = JSON.parse(raw);
  if (!p || typeof p !== "object" || Array.isArray(p) || "tabId" in p) throw new Error("Expected a JSON object; pass the tab as HANDLE only");
  return p;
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
    const name = `AGY: ${label.replace(/[\x00-\x1f]/g, " ").slice(0, 80)} (PID ${process.pid})`;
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

async function execute(bridge: FirefoxBridge, cmd: string, arg: string, p: Params) {
  const info = await bridge.call<Info>("ping", {});
  if (cmd === "status") return { version: info.version, paused: info.paused, handoff: info.tabHandoff, exactWait: info.exactWait };
  if (cmd === "open") return describe(info, await bridge.call<Tab>("tabs", { action: "open", url: webUrl(arg) }));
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
    if (!Array.isArray(steps) || !steps.length) throw new Error("act requires a nonempty steps array");
    if (!info.exactWait && steps.some(s => "exactText" in s || "exactValue" in s)) throw new Error("Update the add-on for exact waits");
    const history = new SnapshotHistory();
    const observe = async (diff: boolean) => {
      const snap = await bridge.call<{ url: string; documentId: string; text: string }>("snapshot", { ...p.diff as Params, tabId });
      return history.observe("region", snap, diff);
    };
    if (p.diff) await observe(false);
    let timeoutMs = 10_000;
    for (const step of steps) {
      if (step.action === "upload") step.files = await stageFiles(step.files, process.cwd(), chunk => bridge.call("stageFile", chunk));
      timeoutMs += (step.timeoutMs ?? 10_000) + 15_000;
    }
    const result = await bridge.call<{ error?: string; steps: string[] }>("act", { tabId, steps }, { timeoutMs });
    if (result.error) throw new Error(result.error);
    if (!p.diff) return result;
    try { return { ...result, diff: await observe(true) }; }
    catch (e) { throw new Error(`Action ran, but comparison failed: ${e}. Do not repeat the action.`); }
  }
  if (cmd === "screenshot") {
    const { dataUrl } = await bridge.call<{ dataUrl: string }>(cmd, { ...p, tabId });
    const file = join(await mkdtemp(join(tmpdir(), "zen-shot-")), dataUrl.startsWith("data:image/png;") ? "page.png" : "page.jpg");
    await writeFile(file, dataUrl.slice(dataUrl.indexOf(",") + 1), { encoding: "base64", mode: 0o600 });
    return { path: file };
  }
  if (cmd === "navigate" && p.url !== undefined) p.url = webUrl(String(p.url));
  if (!["snapshot", "extract", "download", "navigate", "eval"].includes(cmd)) throw new Error("Unknown operation; see zen-bridge --help");
  const timeoutMs = Number(p.timeoutMs ?? 30_000) + 5000;
  const result = await bridge.call<{ status?: string }>(cmd, { ...p, tabId }, { timeoutMs });
  if (cmd === "download" && result.status !== "complete") process.exitCode = 1;
  return result;
}

async function main() {
  const [cmd, arg, raw, extra] = process.argv.slice(2);
  if (!cmd || cmd === "--help") return console.log(help);
  if (extra !== undefined || (cmd === "status" && arg !== undefined) || (raw !== undefined && ["find", "open", "receive", "activate", "close"].includes(cmd))) {
    throw new Error("Unexpected argument. Quote the title, URL or JSON as one argument.");
  }
  if (cmd === "receive") return console.log(JSON.stringify(await receive(arg || basename(process.cwd()))));
  const p = await parameters(raw);
  const bridge = await FirefoxBridge.connect();
  try { console.log(JSON.stringify(await execute(bridge, cmd, arg, p))); }
  finally { bridge.close(); }
}

main().catch(e => {
  console.error(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
  process.exitCode = 1;
});
