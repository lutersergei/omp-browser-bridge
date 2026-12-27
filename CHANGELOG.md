# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [Unreleased]

## [0.3.11] - 2026-12-27

### Added
- CLI ergonomics in `omp/cli-input.mjs` and `omp/zen-bridge.ts`:
  - `navigate` and `open` accept bare HTTP(S) URLs, `back`/`forward`/`reload` shorthand, and `--snapshot [JSON]` (or `{"snapshot": true | {...}}`) over a single IPC connection.
  - `snapshot` supports line-level regex filtering via `match` (case-insensitive, auto-scanning up to 180k chars, `contextLines` 0..10) with explicit `scanTruncated: true` when the scan limit is reached.
  - `extract` accepts CLI shorthands (inferring `kind`, root `attr`/`prop`, array `fields`, `"."` as `":scope"`, and `textContent`/`innerText` as text selectors) while keeping strict protocol validation in `omp/arguments.mjs`.
  - `act` accepts a bare step array `[...]` or single step object `{"action":...}` plus `press.key` / `select.label` aliases, and returns actionable hints for top-level step verbs (`click`/`fill`/`select`/`text`) and bare-string `eval`.
- Unit tests for CLI ergonomics (`tests/cli-input.test.mjs`) and `<select>`/`selector:"body"` snapshots (`tests/content-frame.test.mjs`).

### Changed
- Expand `<select>` option preview in `firefox/content.js` snapshots from `5 options / 20 chars` to `15 options / 48 chars` so standard form dropdowns are visible without truncation while keeping huge lists bounded.
- Format `zen-bridge act` failures with `error` and `failedStep` first and compact completed step summaries (stripping redundant `options:` lists) so single-line truncating runtimes never hide the failure reason.
- Update `agy/skills/zen-bridge/SKILL.md` with complete `extract`, `navigate --snapshot`, `snapshot match` (with filter-vs-absence caution), and heredoc `act` examples.

### Fixed
- Fix `snapshot({ selector: "body" })` failing with `No element matches selector body` both natively in `firefox/content.js` (`root.matches(selector)` + `ownerDocument` fallback) and as a CLI compatibility fallback for older add-ons.

## [0.3.10] - 2026-12-25

### Fixed
- Fix `spaDownload` failing with `NetworkError when attempting to fetch resource.` on sites with strict CSP `connect-src` without `blob:` (e.g. `portal.nousresearch.com`). After strictly verifying `parsed.protocol === "blob:"` and `blobOrigin === docOrigin` (rejecting opaque origins), read the in-memory same-origin `blob:` payload via content-script `fetch()` instead of page-compartment `content.fetch()` before synchronous `URL.revokeObjectURL()` runs. HTTP(S) requests are never made from extension scope, and `save-image` remains strictly on `content.fetch()`.
- Clarify in `zen-bridge --help` and `act --help` that `wait.text` matches visible `textContent` only and `role` + `name`/`exactName` should be used for `aria-label` icon buttons.

### Changed
- Update human-facing copy in `firefox/manifest.json`, popup UI, `background.js` messages, `package.json`, `README.md`, and `SKILL.md` to reflect multi-agent usage (`Zen Bridge` / AI coding agents via `zen-bridge` CLI, OMP, Claude, Codex, AGY) while keeping all technical identifiers stable (`omp-zen-bridge@lutersergei`, `omp_firefox`, `~/.omp/firefox`).
- Use `ZEN_BRIDGE_AGENT` (default `CLI`) instead of a hardcoded `AGY:` prefix for `zen-bridge receive` session labels.

## [0.3.9] - 2026-12-25

### Added
- SPA download support without `href` or `expectedUrl` (`status.spaDownload`): intercepts attached `blob:`/`data:` anchor clicks in capture phase, reads same-origin `blob:` payloads strictly via page-context `content.fetch()` (50 MiB streaming limit, `AbortController` cancellation on Pause/timeout), sanitizes filenames to a basename, and saves via `browser.downloads.download({ saveAs: false, conflictAction: "uniquify" })` to bypass `browser.download.useDownloadDir = false` Save File dialogs.
- Fallback `downloads.onCreated` matching for detached links and server downloads without `expectedUrl` (origin-matched for `blob:`, referrer-matched for `http(s):`, unique within 500 ms) with a helpful timeout hint when `useDownloadDir = false`.
- Optional `includePopovers: true` for `snapshot` and `act.diff` (`status.snapshotPopovers`) to append open portal `listbox`/`menu`/`dialog` elements rendered outside `selector` in `<body>`.
- `scripts/install-skills.mjs` (`npm run install-skills`) to idempotently symlink `agy/skills/zen-bridge` into `~/.agents/skills/zen-bridge` and existing agent provider skill directories (`--dry-run`, `--force`, `--all`, `--sync-omp`, `--with-cli`, `--uninstall`).

### Fixed
- Return `mimeType` on confirmed downloads and expose `spaDownload` / `snapshotPopovers` capability flags in `ping` / `status`.

## [0.3.8] - 2026-12-24

### Added
- Target actions and waits by `role` plus `name` or `exactName`, including icon buttons and labelled inputs.
- Aim `hover`, `click` and `dblclick` within an element using paired `offsetX` and `offsetY` fractions. Without offsets, ordinary HTML clicks still use native activation.
- Pause a batch with a standalone `wait` + `delayMs` (0-5000 ms). Pause or client disconnect cancels the delay. Requires the updated native host.
- Snapshots flag hidden or still-loading documents. A closed tab reports `TAB_CLOSED` without switching to another tab or losing completed steps.

### Fixed
- Scoped waits respect the requested URL and ignore hidden frames.

## [0.3.7] - 2026-12-15

### Added
- Text filtering (`text` / `exactText`) for non-wait selector-targeted actions in `act`, matching a unique visible element across shadow roots and visible same-origin frames with bounded ambiguity previews (`status.actionText` capability flag and preflight validation).
- Support for appearing and disappearing `act.diff` regions in `zen-bridge` CLI (`allowMissing` internal snapshot option with exact legacy fallback for unframed requests), returning `New snapshot baseline:` when a region appears and explicit absence messages when it disappears or stays absent.

### Fixed
- SVG and non-HTML click activation: fall back to a synthetic `PointerEvent("click")` (distinguishing mouse `detail: 1|2` vs keyboard `detail: 0, pointerId: -1, pointerType: ""`) when `typeof el.click !== "function"`, guard `Space` activation with `alive(el)`, and handle SVG `<a>` `SVGAnimatedString` `href` safely in `describe()`.
- Separate explicit content-script errors (`ContentOperationError`) from messaging/navigation transport errors in `firefox/background.js`, preventing errors whose selector or text contains `"navigat"` from being misclassified as page unload and continuing an `act` batch.
- Fix `snapshot()` with `frameSelector` so an inaccessible or missing `frame.contentDocument` throws explicitly instead of silently falling back to the top-level document, validate `act.diff.selector` / `act.diff.frameSelector` as nonblank strings, and restrict `waitConditions()` capability checks in `omp/arguments.mjs` to `wait` steps.
- Fix `wait` with `selector` (`exactText`, `exactValue`, visibility, and `gone: true`, including inside `anyOf` and `scope`) to inspect all visible matching elements instead of only the first match, reporting checked count and sample observed values on timeout.
- Clarify the `scriptError` message when a tab cannot be scripted so browser error pages (e.g. `about:neterror`) are not mislabeled solely as privileged Firefox/AMO pages.

## [0.3.6] - 2026-12-15

### Added
- `save-image` (`zen-bridge save-image` and `firefox_save_image`, `exec` approval): save the underlying JPEG, PNG, or WebP resource of a visible loaded HTML `<img>` (up to 16 MiB) to a private temporary file (`0600`) without re-encoding or loading image bytes into LLM context. Supports `data:` (base64), `blob:`, same-origin HTTP(S), and anonymous cross-origin CORS HTTP(S) strictly via page-context `content.fetch()` with `redirect: "error"`, `referrerPolicy: "no-referrer"`, streaming byte limits, binary signature verification, and real `AbortController` cancellation on Pause/disconnect.
- Standalone `blur` action in `act` (no scrolling or synthetic `change`), plus `blur` and `saveImage` capability flags in `ping` / `status` and `checkActSupport()` preflight checks.
- Symmetric 64 MiB inbound message caps in `host/host.mjs` and `omp/client.ts`.

### Fixed
- `press("Enter")` now dispatches `keypress` with per-event legacy `keyCode`/`which`/`charCode` values (`keydown`/`keyup`: `charCode: 0`; `keypress`: `13` for Enter and character code for printable keys), and both `press()` and `typeText()` honor `preventDefault()` on `keypress` so cancelled handlers do not trigger `requestSubmit()`, `click()`, or character insertion.
- Updated `SKILL.md`, `README.md`, `SECURITY.md`, and `amo/reviewer-notes.md` with image-selector discovery guidance and accurate permission/network notes.

## [0.3.5] - 2026-12-15

### Added
- Scoped waits (`scope`, `changed`, `loadingSelector`) and per-step `scrolls` metrics (`ref`, `scrollY`, `maxScrollY`, `atEnd`, `settled`) with `failedStep` preserved on partial batch failures.
- Decoded image waits (`image: "decoded"` and optional `previousSrc`) in `act` waits, `anyOf`, and `scope`, using non-blocking `HTMLImageElement.decode()` polling compatible with background tabs.
- Read-only element and image metrics in `extract` (`kind: "items"`) via `{ selector?, prop }`: `naturalWidth`, `naturalHeight`, `complete`, `currentSrc`, `rectWidth`, `rectHeight`.
- Transparent screenshot metadata (`rect`, `elementRect`, `clipped`, `format`, `quality`, `scale`) in both `zen-bridge` CLI and `firefox_screenshot`, with clipping/compression warnings surfaced in OMP text output.
- Capability flags in `ping` / `zen-bridge status`: `scopedWait`, `scrollMetrics`, `imageWait`, `extractProperties`, `screenshotMetadata`.

### Fixed
- Element screenshots now clip to enclosing scrollports, iframe viewports, and document bounds (without breaking below-the-fold captures), preserve the active scroll slice of oversized elements instead of resetting to top-left, avoid scrolling `overflow: clip`, and reject empty intersections cleanly.
- Use strict object schemas supported by OMP (`pi.zod.object(...).strict()`), check `anyOf` branches and `extract` properties against add-on capabilities before running actions, and fix inaccurate screenshot format/limit notes.

## [0.3.4] - 2026-12-13

### Fixed
- Choose a new recipient if a session disconnects. Refresh tab IDs after switching browsers and use an explicit `tabId` to resolve ambiguous `open` targets.
- Pause cancels clicks pending script injection. Invalid steps and timeouts fail before any action runs, including for direct native clients. Clear fields explicitly with `value: ""`.
- Waits distinguish redirects, removed frames and hidden text. Nested scrolling skips clipped lists.
- Concurrent screenshots preserve scroll positions. Large snapshot changes remain readable and frame navigation resets the comparison.
- Table metadata stays intact even with short text limits. Download links with an empty `href` resolve against the document base.
- The native host accepts the first request reliably and handles Unicode session names consistently. Setup points to the signed Zen build.

### Added

- Read item and child attributes in `extract` alongside plain text.
- End `act` with `wait.anyOf` to distinguish success, errors and dialogs in one request.
- Get individual item refs inside focusable menus. Ignore the agent cursor even in direct CSS matches.
- Scroll inside fixed-layout apps without guessing the list selector. The result reports the nested target and its offset.
- Keep action results when a comparison region disappears. A failed comparison now returns `diffError` instead of failing the action.
- Reject invalid CSS in disappearance checks. Zero-timeout waits check once; URL-only waits work on pages that block extensions.
- Report disconnected Firefox sessions separately from missing add-on features.

## [0.3.2] - 2026-12-12

### Added
- **Show agent cursor**: see clicks and input targets on the page. Turn it off in the popup. The cursor stays out of snapshots, extracts and bridge screenshots.
- **Scoped editor reads**: select a rich-text editor or its container to read headings, paragraphs and tables with normal snapshot pagination.
- **Extraction**: select a table by zero-based `tableIndex` and check `matchedTables`. Use `:scope` or an empty field selector to read an item's own text.

### Fixed
- Unknown argument names now fail before a batch runs. `zen-bridge act --help` and `zen-bridge extract --help` describe supported fields.
- Element screenshots preserve the page position and restore nested scroll positions after capture.
- Clicking an editable paragraph focuses its editor instead of leaving subsequent keystrokes in a previous input.

## [0.3.1] - 2026-11-01
### Fixed
- **Snapshot after iframe reload**: pruning stale element refs no longer throws `can't access dead object` when an iframe's document was destroyed; dead refs are dropped, and `resolve` reports them as stale.
- **Select2 / custom dropdown options**: snapshots now list `role=option` entries nested inside a `role=listbox`, so open custom dropdown options get refs.
- **Synthetic key events**: `press` now sets legacy `keyCode`/`which` (Enter=13, ArrowDown=40, letters, digits, etc.), so libraries that only read them (Select2, jQuery UI, Bootstrap) respond.
- **`firefox_eval` temporal-dead-zone error**: `executeEval` shadowed `window`/`document` in the same scope that read them (regression from ddf2f84), failing every eval with `Cannot access 'window' before initialization`. User code now runs in an inner function taking `window`/`document` as parameters; `ref()` resolves through the top-level bridge with the frame selector.

## [0.3.0] - 2026-11-01

### Added
- **Tab substring targeting (`target` parameter)**: `firefox_tabs` (`select`, `activate`, `open`) and `firefox_navigate` now accept a `target` substring parameter, matching against URL and page title (case-insensitive) to borrow existing tabs without manual ID lookups.
- **Tab group hygiene & dissolution**:
  - Pinned tab protection: `groupAgentTab` skips pinned tabs (`tab.pinned`), preventing Chrome/Firefox from silently unpinning user tabs.
  - Automatic group dissolution: dissolves and ungroups "omp" tab groups when the native host disconnects or all omp client sessions exit (`restoreGroups()`).
  - Duplicate group reconciliation: heals and merges duplicate same-title "omp" groups in the same window.
  - Retried tab removal (`removeTab`): retries tab closes up to 3 times with 500ms backoff when browser tab dragging or unload is in progress.
  - In-flight orphan tab cleanup: closes created tabs if the host drops connection during tab creation.
  - Grouping toggle: added "Group agent tabs" toggle switch to toolbar popup and `setGroupTabs` message with `storage.local` persistence.
- **Browser session tracking**: generates a run-level `browserSession` UUID on extension startup and reports it in `hello` and `ping`, preventing stale tab reference collisions across browser restarts.
- **Tab status indicators**: tab listings and snapshot headers now display `pinned` and `discarded` indicators.
- **Standalone Rust Native Messaging Host (`omp-firefox-host`)**:
  - Implemented single-binary native messaging host in Rust (`crates/omp-firefox-host`) eliminating the Node.js runtime prerequisite on user machines.
  - Self-registering CLI commands: `omp-firefox-host install`, `uninstall`, `doctor`, and `version`.
  - Memory footprint drops from ~28 MB (Node.js runtime) to ~1.5 MB resident memory; instantaneous binary startup (<8 ms).
  - High-performance unparsed envelope routing using `RawValue`, avoiding surrogate UTF-8 validation errors on arbitrary DOM text and eliminating serialization overhead.
  - Cross-platform IPC: Unix domain sockets with UID validation and Windows named pipes with `first_pipe_instance(true)`.
  - Automatic fallback support in `scripts/install-host.mjs`, detecting and preferring the compiled binary over Node.js.

### Performance & Token Efficiency
- **Input speed & latency optimizations**:
  - Eliminated artificial 200ms sleeps on non-navigating actions (`fill`, `type`, `focus`, `select`, `check`, `scroll`); form filling batches now run without unnecessary idle delays.
  - Optimistic IPC messaging in `sendTab`: attempts direct `tabs.sendMessage` first, avoiding redundant `executeScript` file reading and evaluation when `content.js` is already running.
  - Fast SPA navigation settling: reduced same-document `settleIfIdle` from 1500ms to 350ms, saving over 1 second on client-side route transitions and pushState navigations.
  - Adaptive polling in `waitFor`: starts polling at 40ms with backoff up to 200ms, detecting dynamic UI changes up to 5x faster than fixed 250ms polling.
- **Token efficiency & snapshot compression**:
  - Select element compression: limited option preview lists to the first 5 options (max 20 chars each) plus total option count, slashing `<select>` token weight by ~65%.
  - Clean link descriptions: suppressed uninformative `→ #` / `→ javascript:*` destinations, and omitted redundant target paths when the link text already matches the destination.
  - Anonymous click target pruning: omitted empty `clickable` elements lacking accessible names, text, and visual children (e.g. trackers, layout spacers).
  - Deduplicated snapshot spacing: collapsed consecutive empty lines in snapshot output (`\n{3,}` to `\n\n`).
  - Omitted redundant `now: ...` title/URL echoing in `firefox_act` when a snapshot is appended.
## [0.2.3] - 2026-10-28

### Added
- First-class subframe & iframe support:
  - `firefox_snapshot`: traverses accessible same-origin iframes with distinct boundary headers (`--- [frame #id] ---`) and ref indexing. Added `frameSelector` parameter to snapshot a target iframe directly.
  - `firefox_act`: added `frameSelector` to act steps; `resolve()` automatically searches accessible subframes if an element is not found in the root document. Mouse and pointer events dispatch using the subframe's `window` context.
  - `firefox_eval`: added `frameSelector` to execute scripts directly within an iframe's scope without manual `contentWindow` drilling.
  - `action: "wait"`: `check()` validates selectors and text within subframes.
- High-resolution 512x512 brand icon asset (`brand/icon-512.png`).

### Fixed
- Fixed subtree truncation in `firefox_snapshot`: container elements (`div`, `section`, `article`, etc.) with `tabindex >= 0` are no longer treated as leaf interactive elements if they contain interactive descendants, preventing child elements and iframes from being dropped.
- Hardened `contenteditable` / rich-text input in `firefox_act`: automatically focuses element, sets DOM selection range, and dispatches synthetic `beforeinput` and `input` events (`inputType: 'insertText'`) for apps like Google Keep and Draft.js.
- Set `strict_min_version` to `142.0` in `firefox/manifest.json`, eliminating AMO validation warnings for `data_collection_permissions`.

## [0.2.2] - 2026-10-28

### Changed
- No add-on behaviour changes; maintenance release exercising the new release pipeline.
- CI: multi-OS (Linux, macOS, Windows) x Node 18/22/24 test matrix, TypeScript typecheck, and a native Node test suite.
- Release workflow: GitHub release is created before asynchronous AMO submission; fails early if AMO credentials are missing.
- `npm run bump <version>` keeps `package.json`, `package-lock.json`, and `firefox/manifest.json` in sync with strict version validation.

## [0.2.1] - 2026-10-28

### Added
- `firefox_act` `upload` step: attaches local files to a file input (or its label / a container holding one, so hidden inputs behind styled buttons work). Files stream to the extension in chunks under Firefox's 1 MB native-messaging limit, up to 50 MB per step. No page JavaScript required.

## [0.2.0] - 2026-10-27

### Added
- Rich toolbar popup interface displaying connection status, agent control switch, active agent tabs list, and recent activity log.
- Brand identity assets: custom icon, wordmark, and social preview.
- Cross-platform native messaging host installer supporting macOS, Linux, and Windows.
- Automatic runtime detection with support for Node.js (>= 18) and fallback to embedded `omp` binary runtime (`BUN_BE_BUN=1`).
- Copying host files to a stable per-user location (`~/.omp/firefox/host/`) ensuring reliability across extension updates.
- Hardened Windows named pipe IPC using cryptographically random UUIDs (`\\.\pipe\omp-firefox-<uuid>`) discovered via per-user metadata (`0600`).
- Shell-free installer implementation on Windows and POSIX, eliminating relative PATH hijacking risks.
- `/firefox setup` and `/firefox uninstall` subcommands.
- Auto-setup check on `/firefox on` and session startup if host registration is missing or outdated.
- Configurable keyboard shortcut (`Alt+Shift+O`) to quickly toggle agent pause state.
- In-memory ring buffer tracking the last 50 browser actions and evaluation requests.

### Security & Hardening
- **Opt-in `firefox_eval`**: Disabled by default; requires explicit user opt-in via "Allow page JavaScript" switch in the toolbar popup (persisted in `storage.local`).
- **No dynamic code execution in content scripts**: `snapshot`, `act`, and measurement calls inject bundled `/content.js` and communicate via typed extension messages; only `eval` (when explicitly enabled by the user) executes dynamic code.
- **Popup sender verification**: State changes (`setPaused`, `closeAgentTabs`, `focusTab`, `setAllowEval`) are strictly restricted to the extension popup context; web content and content scripts cannot un-pause or modify extension state.
- **Immediate pause abort**: Pausing agent control immediately aborts in-flight action batches and active wait polling loops.
- **Approval tiers**: Sensitive inspection operations (`firefox_snapshot`, `firefox_screenshot`, `firefox_tabs select`) operate under `read` approval on agent-created tabs, but require `exec` approval when targeting the user's personal tabs.
- **Snapshot ref escaping**: Page text matching `[digits]` is automatically escaped as `\[digits]`, preventing malicious web pages from spoofing numbered action references. Newlines in page titles are sanitized to preserve snapshot header integrity.
- **Native messaging size limits & buffering**: Host enforces a 1 MB limit on requests to prevent native messaging host termination and caps socket line buffers at 64 MB.
- **Bridge directory validation**: Host and client verify that `~/.omp/firefox` is a real directory owned by the user with restricted permissions (`0700`), rejecting symlinks or non-compliant paths.
- **Predictable, safe uninstallation**: `uninstallHost` removes only files written by the installer and prunes the directory only if empty.

### Changed
- Refactored tab management with purple "omp" tab grouping for background agent tabs.
- Multi-instance support: `omp` automatically connects to the most recently started live Firefox instance.

## [0.1.0] - 2026-10-20

### Added
- Initial release of OMP Browser Bridge.
- Core WebExtension MV2 implementation for Firefox.
- Native messaging bridge communicating with `omp` coding agent over Unix domain sockets.
- omp extension providing browser interaction tools:
  - `firefox_tabs` (list, open, select, activate, close)
  - `firefox_navigate` (back, forward, reload, URL load with automatic snapshot)
  - `firefox_snapshot` (accessibility/DOM text snapshot with numbered element references)
  - `firefox_act` (batched interaction: click, dblclick, hover, focus, fill, type, press, select, check, uncheck, submit, scroll, wait)
  - `firefox_eval` (isolated async JavaScript evaluation in content script scope)
  - `firefox_screenshot` (viewport, full page, or element capture)
- Pause and resume enforcement mechanism.
- Automatic tab group association under the "omp" label.
