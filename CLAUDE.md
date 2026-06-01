# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A single-purpose Electron desktop app (Windows-first) that lists **archived** Claude Code sessions and lets the user un-archive them by flipping `isArchived: true → false` in each session's JSON file. Secondary features: open the session JSON in an editor, reveal it in Explorer, open the matching CLI transcript, and generate an AI summary of a session by shelling out to the `claude` CLI.

## Commands

```bash
npm install      # required first — node_modules is gitignored and not checked in
npm start        # launch the app (electron .)
npm run dist     # build the portable Windows .exe into dist/ via electron-builder
```

- **No test suite, no linter, no build/bundler step.** Source is plain CommonJS + vanilla HTML/CSS/JS loaded directly by Electron — there is nothing to compile. Verify changes by running `npm start` and exercising the UI.
- The app icon (`build/icon.ico`) was generated from `build/icon.png` using the `png-to-ico` devDependency; there is no npm script for it (run manually if the PNG changes).

## Architecture

Standard hardened-Electron three-context split. Privilege decreases from main → preload → renderer, and the **only** channel between them is the `window.api` object.

- **[main.js](main.js)** — main process (Node, full filesystem access). Owns the window, app lifecycle, and every `ipcMain.handle(...)` handler. All I/O lives here.
- **[preload.js](preload.js)** — the bridge. Runs isolated from the page but with `require('electron')`. `contextBridge.exposeInMainWorld('api', {...})` maps each renderer-callable function to an `ipcRenderer.invoke(channel, ...)`. **To add a feature you must touch all three layers: a handler in main.js, a one-line wrapper in preload.js, and the caller in renderer.js.**
- **[renderer.js](renderer.js)** — sandboxed UI logic. No Node access; can only call `window.api.*`. Builds all DOM via `createElement` + `textContent` (never `innerHTML`) so session titles/paths can't inject markup.
- **[index.html](index.html)** / **[styles.css](styles.css)** — the table UI, summary `<dialog>`, and toast/banner elements that renderer.js populates.

### IPC channels (the real API surface)

`sessions:listArchived`, `sessions:unarchive`, `sessions:openInEditor`, `sessions:showInExplorer`, `sessions:openTranscript`, `sessions:summarize`, `editors:detect`, `editors:open`. Each is defined in main.js and wrapped in preload.js — keep those two in sync.

### Two filesystem roots

- `SESSIONS_ROOT` = `<appData>/Claude/claude-code-sessions` — Claude Desktop's session JSON files (`local_*.json`), scanned recursively. This is the data the app reads and writes.
- `PROJECTS_ROOT` = `~/.claude/projects` — Claude Code CLI transcripts (`<cliSessionId>.jsonl`), used only by the transcript/summarize features.
- **Linking a session to its transcript:** a session's `cwd` is encoded into a project-dir name by replacing each of `: \ / .` with `-` (see `findTranscriptFor`); the `<cliSessionId>.jsonl` lives inside. There's a fallback that scans all project dirs by the globally-unique `cliSessionId`.

## Invariants to preserve

These are the load-bearing, easy-to-break details — don't regress them:

1. **Path confinement.** Every handler that receives a `filePath` must re-resolve it and confirm it sits inside `SESSIONS_ROOT` before touching disk — via `withinSessionsRoot()`, or the inline check in `sessions:unarchive`. The `startsWith(root + path.sep)` form (with the separator) is deliberate; dropping `path.sep` reopens a prefix-match escape (`...-sessions-evil/`). Writes additionally require a `local_*.json` filename.
2. **Atomic, format-preserving writes.** Unarchive writes to a `*.tmp.*` sibling then `rename`s over the target (atomic on same NTFS volume). It sniffs the original file's indentation and trailing newline so the rewrite is a minimal one-line diff. It retries once after 150 ms on Windows lock errors (`EPERM`/`EBUSY`/`EACCES`). Preserve all of this when editing the write path.
3. **Renderer stays injection-safe.** Keep using `textContent`/`createElement`; never introduce `innerHTML`. This pairs with the CSP in index.html and `contextIsolation`/`sandbox`/`nodeIntegration:false` in `createWindow`.
4. **`listArchived` returns thin rows.** Large session fields (`enabledMcpTools`, `remoteMcpServersConfig`, etc.) are intentionally dropped before crossing IPC. Don't widen the row shape unless the UI needs it.
5. **Summarize depends on the external `claude` CLI** being on PATH (`claude -p`, Windows path goes through `cmd.exe` with manual quoting in `spawnClaudePrint`). It is not bundled.
6. **`build.files` in package.json is an allowlist.** Any new top-level source file you add must be appended there or it won't ship in the portable build.

## Platform note

Only the Windows path under `appData` (`Claude\claude-code-sessions\...`) is verified. The macOS/Linux locations are inferred from `app.getPath('appData')` and untested — symptom of a wrong guess is a "Sessions directory not found" error.

## README

[README.md](README.md) is a detailed line-by-line walkthrough of the original code, but it predates the editor-detection, transcript, and summarize features — it documents only the first two IPC channels. Treat main.js as the source of truth; update the README only if asked.
