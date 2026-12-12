# Contributing to OMP Browser Bridge

Thank you for your interest in improving OMP Browser Bridge! This guide covers development workflow, local testing against isolated Firefox profiles, code quality checks, and release procedures.

## Architecture Overview

OMP Browser Bridge consists of three coordinated pieces:
1. **Firefox Add-on (`firefox/`)**: Manifest V2 WebExtension handling tab management, DOM inspection, accessibility snapshots, synthetic action dispatch, and toolbar popup UI.
2. **Native Messaging Host (`host/host.mjs`)**: Node.js/Bun executable launched by Firefox over standard I/O (`stdio`), bridging to local domain sockets / named pipes.
3. **omp Extension (`omp/index.ts`, `omp/client.ts`)**: Integrates with the `omp` coding agent CLI, registering `/firefox` commands and tool definitions (`firefox_tabs`, `firefox_navigate`, `firefox_snapshot`, `firefox_act`, `firefox_eval`, `firefox_screenshot`).

### Security & Content Isolation Architecture
- Communication between the native messaging host and content scripts avoids dynamic code strings. Operations such as `snapshot`, `act`, and bounds queries inject the bundled `firefox/content.js` file and dispatch typed messages via `browser.tabs.sendMessage`.
- Dynamic JavaScript evaluation (`firefox_eval`) is strictly opt-in and disabled by default. It requires the user to enable "Allow page JavaScript" in the extension popup.
- Popup commands (`setPaused`, `setAllowEval`, `closeAgentTabs`, `focusTab`) are restricted to messages originating from the extension's popup context.
- Native bridge socket directories (`~/.omp/firefox`) are verified for user ownership and strict permissions (`0700` directory, `0600` sockets/descriptors).

## Development Setup

### Prerequisites
- Node.js >= 18.0.0
- npm
- Firefox (Firefox Developer Edition or standard desktop release)
- [omp CLI](https://github.com/can1357/oh-my-pi)

### Setup Steps

1. Clone the repository:
   ```bash
   git clone --branch feat/zen-workflows https://github.com/lutersergei/omp-browser-bridge.git
   cd omp-browser-bridge
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Link the extension to your local `omp` installation:
   ```bash
   omp plugin link .
   ```

4. Register the native messaging host:
   ```bash
   npm run install-host
   ```
   Or inside omp:
   ```
   /firefox setup
   ```

## Development Workflow & Testing

### Running in a Development Firefox Profile
Run the extension in an isolated, temporary Firefox profile that auto-reloads when you make changes to extension files:

```bash
npm run dev
```

> **Note on macOS**: `npm run dev` points to `/Applications/Firefox.app/Contents/MacOS/firefox`. If your binary is in a custom path or on Linux/Windows, run:
> ```bash
> npx web-ext run --source-dir firefox --firefox <path-to-firefox> --start-url about:blank
> ```

### Testing and Code Quality

Run the full verification suite (lint, syntax check, TypeScript typecheck, unit tests):
```bash
npm run check
```

Run the automated unit and integration tests:
```bash
npm test
```

Run TypeScript type checking across the extension code:
```bash
npm run typecheck
```

Run WebExtension and JavaScript syntax linting:
```bash
npm run lint
```

Build the production WebExtension zip artifact:
```bash
npm run build
```
## Releasing the Zen fork

Use a fresh version for each submission. Mozilla does not allow reusing even a submitted version number.

1. Update `crates/omp-firefox-host/Cargo.toml` and `Cargo.lock`, run `npm run bump <version>`, and update `CHANGELOG.md`.
2. Run `cargo build --locked -p omp-firefox-host`, `npm run check` and `npm run build:addon`. Test the ZIP in an isolated Zen profile.
3. Commit on `feat/zen-workflows`. Submit the ZIP to **OMP Bridge for Zen (lutersergei)** in Mozilla Developer Hub with distribution **On your own** (unlisted).
4. Verify the signed XPI matches the submitted build. Push the branch and `zen-v<version>` tag to the fork, then attach the signed XPI to the GitHub release. Do not use a `v*` tag for this fork: the upstream workflow targets the public store.

## Upstream only: listed AMO & GitHub release

When preparing a new release:
1. **Bump versions synchronously**:
   Run the bump helper to update `package.json`, `firefox/manifest.json`, and `package-lock.json` together:
   ```bash
   npm run bump <new-version>
   ```
   *(e.g., `npm run bump 0.2.2`)*
2. **Update CHANGELOG.md**:
   Add a new entry following [Keep a Changelog](https://keepachangelog.com) conventions with the release date.
3. **Commit and Tag**:
   ```bash
   git commit -am "chore: release v0.2.2"
   git tag v0.2.2
   git push origin main --tags
   ```
4. **Automated CI/CD**:
   The GitHub Actions release workflow triggers on tags matching `v*` (or via manual `workflow_dispatch`, which must be run from the tag ref):
   - Verifies the git tag version matches `firefox/manifest.json` and `package.json`.
   - Runs the full verification suite (`npm run check`: lint, syntax, TypeScript, and unit tests).
   - Builds the production WebExtension zip artifact.
   - Creates a GitHub release with release notes and `dist/*` artifacts attached.
   - Submits the extension for signing on AMO via `web-ext sign` with `--approval-timeout 0` and `--amo-metadata amo/metadata.json` (listed channel approval is async; review takes longer than 15 minutes, so it submits for review without blocking).
