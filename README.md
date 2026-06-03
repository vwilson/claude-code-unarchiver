# Claude Code Unarchiver

A tiny Electron desktop app that lists your **archived Claude Code sessions** (the ones Claude Desktop hides from the sidebar) and lets you un-archive them with one click.

Claude Desktop stores each Claude Code session as a `local_*.json` file. Archiving a session sets `isArchived: true`, which removes it from the sidebar — and there's no built-in way to bring it back. This app scans the sessions directory, shows everything that's archived, and flips that one flag back to `false` with a safe, atomic write. Restart Claude Desktop and the session reappears.

It also gives you a few conveniences per session: open the raw JSON, reveal it in your file manager, open the matching transcript, or generate a short AI summary of the conversation via the `claude` CLI.

> **Platform note:** the Windows paths and the portable build are verified on Windows. The macOS/Linux session paths are inferred (same `Claude/claude-code-sessions` subpath) but untested, and the "Open with VS Code / Notepad++" detection is Windows-only.

---

## What it does

- **Lists archived sessions** — recursively scans `%APPDATA%/Claude/claude-code-sessions` for `local_*.json` files where `isArchived === true`, newest first.
- **Un-archives in one click** — flips `isArchived` to `false` with an atomic write (temp file + rename) and indentation preserved.
- **Live filter** — type to filter by title, project, or branch (in-memory, no re-scan).
- **Per-row "⋯" menu:**
  - **Open JSON** — opens the session file in your OS default handler.
  - **Open with VS Code / Notepad++** — shown only when the editor is detected on disk (Windows).
  - **Show in folder** — reveals the file in Explorer / Finder.
  - **Open transcript** — opens the matching conversation transcript from `~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`.
  - **Summarize** — runs `claude -p` over the transcript and shows a 3–5 sentence summary in a modal (with Copy).
- **PR links** — if a session recorded a pull request, the PR number links out to your system browser.
- **Restart reminder** — a one-time banner after your first un-archive, since Claude Desktop only re-reads the list on launch.
- **Hardened by default** — context isolation, sandbox, no Node in the renderer, a strict CSP, path-traversal guards, a filename whitelist, and `textContent`-only DOM rendering.

---

## Requirements

- **Node.js + npm** (to run from source or build).
- **Claude Desktop** installed — that's what creates the session files this app reads.
- **The `claude` CLI on your PATH** — only needed for the **Summarize** feature (it shells out to `claude -p`). Everything else works without it.
- **Windows** for the portable build and for "Open with VS Code / Notepad++" detection.

---

## Run from source

```sh
npm install
npm start
```

`npm start` launches Electron with the project directory as the app (`electron .`).

---

## Build a Windows portable .exe

```sh
npm run dist
```

This runs `electron-builder` with the config in `package.json` and produces a single self-contained executable:

```
dist/claude-code-unarchiver-1.0.0-portable.exe
```

The app icon comes from `build/icon.ico`. That `.ico` is generated from `build/icon.png` with the [`png-to-ico`](https://www.npmjs.com/package/png-to-ico) dev dependency — e.g.:

```sh
npx png-to-ico build/icon.png > build/icon.ico
```

Only a Windows `portable` target is configured today; macOS/Linux targets aren't set up.

---

## Project layout

| File | Role |
| --- | --- |
| [main.js](main.js) | Electron **main** process — window, lifecycle, all file I/O, editor detection, and the summarize subprocess. |
| [preload.js](preload.js) | Context-isolated bridge — exposes a small `window.api` to the page. |
| [index.html](index.html) | Markup, CSP, and the summary `<dialog>`. |
| [renderer.js](renderer.js) | Page logic — render, filter, kebab menu, summary modal. |
| [styles.css](styles.css) | Styling. |
| [build/icon.ico](build/icon.ico), [build/icon.png](build/icon.png) | App icon (source `.png` and built `.ico`). |
| [package.json](package.json) | Manifest, scripts, and electron-builder config. |

---

# How it works — file by file

Walking through each file in execution order — what it does and why it's there.

---

## [package.json](package.json)

```json
{
  "name": "claude-code-unarchiver",
  "version": "1.0.0",
  "description": "List and un-archive Claude Desktop chat sessions.",
  "main": "main.js",
  "scripts": {
    "start": "electron .",
    "dist": "electron-builder"
  },
  "private": true,
  "license": "UNLICENSED",
  "devDependencies": {
    "electron": "latest",
    "electron-builder": "latest",
    "png-to-ico": "^3.0.1"
  },
  "build": {
    "appId": "com.victorwilson.claude-code-unarchiver",
    "productName": "Claude Code Unarchiver",
    "directories": { "output": "dist" },
    "files": ["main.js", "preload.js", "index.html", "renderer.js", "styles.css", "package.json"],
    "win": {
      "target": "portable",
      "icon": "build/icon.ico",
      "artifactName": "${name}-${version}-portable.${ext}"
    }
  }
}
```

- `"main": "main.js"` — when Electron boots `electron .`, it reads this field to find the entrypoint for the **main** process.
- `"start": "electron ."` — `npm start` runs Electron with the current directory as the app. The `.` is the project root.
- `"dist": "electron-builder"` — `npm run dist` packages the app per the `build` block below.
- `"private": true` — guards against accidentally `npm publish`-ing this to the public registry.
- `"license": "UNLICENSED"` — silences npm's "no license" warning without claiming an actual license.
- `electron` / `electron-builder` are pinned to `latest` — fine for a personal tool. Pin to real versions if you ever want reproducible installs. `png-to-ico` is a one-off tool for regenerating the icon.
- **`build` block** (electron-builder):
  - `appId` — the Windows Application User Model ID.
  - `files` — an explicit whitelist of what goes into the app bundle. The `build/` icon, this README, and dev tooling stay out; only the five source files plus the manifest ship.
  - `win.target: "portable"` — produces a single double-clickable `.exe` with no installer.
  - `win.icon` — the `.ico` used for the window and the executable.
  - `win.artifactName` — names the output `claude-code-unarchiver-1.0.0-portable.exe`.

---

## [main.js](main.js) — the Electron main process

This file runs in a Node environment with full filesystem access. It owns the window and all I/O.

### Imports & lock

```js
'use strict';
const { app, BrowserWindow, Menu, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
```

- Strict mode catches silent bugs (assigning to undeclared variables throws instead of creating a global).
- `node:` prefix is the modern way to import builtins — prevents a malicious or buggy npm package named `path` from shadowing the real one.
- `os` and `child_process` are new: `os.homedir()` locates the transcripts directory, and `spawn` powers both "Open with" and the `claude -p` summarize call.
- `app.requestSingleInstanceLock()` returns `true` for the first instance, `false` for any subsequent one. If we're the second copy, we quit immediately. The first copy's `'second-instance'` handler (below) will focus its window so the user notices something happened.
- `return` at top level works because Node wraps every CJS module in a function — it's not really top-level, just looks that way.

### Roots + window state

```js
// app.getPath('appData') resolves to %APPDATA% on Windows, ~/Library/Application Support on macOS, ~/.config on Linux.
const SESSIONS_ROOT = path.join(app.getPath('appData'), 'Claude', 'claude-code-sessions');
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');

let mainWindow = null;
```

- `SESSIONS_ROOT` — where Claude Desktop keeps the `local_*.json` session files. The Windows subpath (`Claude\claude-code-sessions\<uuid>\<uuid>\local_*.json`) is verified; the macOS/Linux layout is an educated guess.
- `PROJECTS_ROOT` — where the Claude Code CLI keeps conversation transcripts (`<cliSessionId>.jsonl`), grouped by an encoded working-directory name. Used by the transcript and summarize features.
- `mainWindow` is module-scoped so the second-instance handler can find it later.

### `createWindow()`

```js
mainWindow = new BrowserWindow({
  width: 1100, height: 720, minWidth: 720, minHeight: 400,
  title: 'Claude Code Unarchiver',
  backgroundColor: '#fafafa',
  webPreferences: {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    preload: path.join(__dirname, 'preload.js'),
  },
});
```

- `backgroundColor` set on creation prevents the white flash you'd otherwise see between window-shown and page-rendered.
- The three security flags together are the modern Electron hardening trio:
  - `contextIsolation: true` — preload script and page get separate JS realms; the page can't tamper with preload's globals.
  - `nodeIntegration: false` — page can't `require()` Node modules.
  - `sandbox: true` — renderer process runs in the OS-level Chromium sandbox (separate user namespace, restricted syscalls).
- `preload` loaded with `__dirname` so the relative path resolves correctly regardless of where Electron is launched from.

```js
mainWindow.removeMenu();
```

- Strips the default File / Edit / View menu bar from this window — pure visual clutter for a single-purpose app.

```js
mainWindow.webContents.setWindowOpenHandler(({ url }) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  return { action: 'deny' };
});

mainWindow.webContents.on('will-navigate', (e, url) => {
  if (!url.startsWith('file://')) {
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  }
});
```

- Two complementary URL hijackers:
  - `setWindowOpenHandler` fires on `<a target="_blank">` and `window.open()`. We open http(s) URLs in the system browser via `shell.openExternal` and deny the in-app new window. The regex check ensures we never pass `javascript:` or `file:` URLs to `openExternal`.
  - `will-navigate` covers same-window navigations (a plain `<a href>` without `target`). We allow `file://` (our own page) and bounce everything else out to the system browser.
- Without this, clicking a PR link would replace the app's UI with GitHub.

```js
mainWindow.loadFile('index.html');
```

- Loads the renderer side. Resolved relative to the app's working directory.

### App lifecycle

```js
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
```

- `second-instance` — fires on the *first* instance when a *second* one is denied the lock. Restore-then-focus brings the existing window forward.
- `app.whenReady()` — Electron isn't safe to create windows until Chromium is initialized. This is the canonical hook.
- `Menu.setApplicationMenu(null)` — globally suppresses the app menu (in addition to `mainWindow.removeMenu()` per-window).
- `'activate'` is a macOS-ism (clicking the dock icon when no windows exist). Harmless to register on Windows.
- `'window-all-closed'` — on macOS apps stay running with no windows; on every other platform, last window closed = quit the app.

### IPC: list archived

```js
ipcMain.handle('sessions:listArchived', async () => {
```

- `ipcMain.handle` registers an async-aware handler. The renderer calls `ipcRenderer.invoke('sessions:listArchived')` and receives the return value as a promise.

```js
  try { await fsp.access(SESSIONS_ROOT); }
  catch { return { ok: false, error: `Sessions directory not found at ${SESSIONS_ROOT}.` }; }
```

- Surfaces a friendly error if the sessions directory doesn't exist (e.g. Claude Desktop isn't installed, or the macOS/Linux subpath guess is wrong).

```js
  entries = await fsp.readdir(SESSIONS_ROOT, { recursive: true, withFileTypes: true });
```

- `recursive: true` walks the whole tree in one call — no manual recursion needed. Stable since Node 18.17, available everywhere Electron 30+ runs.
- `withFileTypes: true` returns `Dirent` objects with `.isFile()` and (since Node 20.12) a `.parentPath` property pointing at the containing directory. Saves us a `stat()` per entry.

```js
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('local_') || !entry.name.endsWith('.json')) continue;
    const parentDir = entry.parentPath || entry.path || SESSIONS_ROOT;
    const filePath = path.join(parentDir, entry.name);
```

- Filter to the `local_*.json` filename pattern only. Skips directories and any other file types the desktop app might add later.
- `parentPath || path || SESSIONS_ROOT` — `parentPath` is the modern name (Node 20.12+), `path` was the deprecated older name; the final fallback handles top-level matches.

```js
    let parsed;
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      parsed = JSON.parse(raw);
    } catch { continue; }
    if (parsed.isArchived !== true) continue;
```

- Read + parse, swallow errors silently — one corrupt file shouldn't break the whole list.
- `!== true` is strict: only literal `true` qualifies, never truthy strings or numbers.

```js
    const cwd = parsed.cwd || parsed.originCwd || '';
    const projectDir = parsed.originCwd || cwd;
    rows.push({
      filePath,
      sessionId: parsed.sessionId || entry.name.replace(/\.json$/, ''),
      cliSessionId: parsed.cliSessionId || null,
      title: parsed.title || '(untitled)',
      cwd,
      projectDir,
      projectName: projectDir ? path.basename(projectDir) : '',
      branch: parsed.branch || parsed.worktreeName || '',
      lastActivityAt: parsed.lastActivityAt || parsed.createdAt || 0,
      createdAt: parsed.createdAt || 0,
      prNumber: parsed.prNumber ?? null,
      prRepository: parsed.prRepository ?? null,
      prUrl: parsed.prUrl ?? null,
    });
```

- Project to a small row object. The fat `enabledMcpTools`, `remoteMcpServersConfig`, and `alwaysAllowedReasons` blobs **never cross IPC** — they stay on the main side. Each row is a few hundred bytes instead of 100 KB.
- `cliSessionId` rides along because the transcript and summarize features need it to locate the `.jsonl` in `PROJECTS_ROOT`.
- `branch` falls back to `worktreeName`, so worktree-based sessions still show something useful.
- `cwd` vs `projectDir` — `cwd` is the session's actual working directory; for a worktree session that's the `…/.claude/worktrees/<name>` dir, while `originCwd` is the repo root. The **Project** column shows `projectDir` (the root, from `originCwd`, with `projectName` as its basename); `cwd` is kept only for transcript lookup, which is keyed on the actual working directory. For non-worktree sessions the two are identical.
- `??` (nullish coalescing) on `prNumber` and friends: preserves `0` if it ever appeared. `||` everywhere else where empty-string == fallback is fine.

```js
  rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { ok: true, rows, root: SESSIONS_ROOT };
});
```

- Newest first. `root` is returned so the renderer can show it in the status bar.

### IPC: unarchive

The careful part. Walk-through:

```js
ipcMain.handle('sessions:unarchive', async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, error: 'Invalid file path.' };
```

- `_event` underscored because we don't use the IPC event metadata.
- Type check defends against a misbehaving renderer sending non-strings.

```js
  const normalized = path.resolve(filePath);
  const root = path.resolve(SESSIONS_ROOT);
  if (!normalized.startsWith(root + path.sep)) {
    return { ok: false, error: 'Refusing to write outside the Claude sessions directory.' };
  }
  const base = path.basename(normalized);
  if (!base.startsWith('local_') || !base.endsWith('.json')) {
    return { ok: false, error: 'Refusing to write to a file that is not a Claude session JSON.' };
  }
```

- **Path traversal protection.** `path.resolve` collapses `..` and produces an absolute path. We then verify the file lives inside the resolved root.
- The `+ path.sep` is critical: without it, `claude-code-sessions-evil/foo.json` would pass `startsWith('claude-code-sessions')`. With it, the comparison becomes `claude-code-sessions\` vs `claude-code-sessions-evil\` which fails correctly.
- Filename whitelist: even if the path checks pass, we only ever write to `local_*.json`. Defense in depth. (This same guard is factored out as `withinSessionsRoot()` for the read-only handlers below.)

```js
  try { await fsp.access(normalized, fs.constants.W_OK); }
  catch { return { ok: false, error: 'File is not writable.' }; }
```

- Fail fast with a clear message if the file is read-only — beats getting a confusing `EPERM` mid-write.

```js
  let original;
  try { original = await fsp.readFile(normalized, 'utf8'); }
  catch (err) { return { ok: false, error: `Failed to read file: ${err.message}` }; }

  let parsed;
  try { parsed = JSON.parse(original); }
  catch (err) { return { ok: false, error: `File is not valid JSON: ${err.message}` }; }

  if (parsed.isArchived === false) return { ok: true, alreadyUnarchived: true };

  parsed.isArchived = false;
```

- Read original as **text** first — we need the raw bytes for indent sniffing later.
- Parse to mutate.
- If it's already unarchived (race with another instance, or a duplicate click that snuck through), bail successfully without rewriting. Saves an unnecessary file mtime touch.
- Mutate one boolean. Every other field — `enabledMcpTools`, `remoteMcpServersConfig`, `alwaysAllowedReasons`, plan paths, PR metadata — is preserved untouched on the parsed object.

```js
  let indent = 2;
  const indentMatch = original.match(/^\s*\{\s*\n([ \t]+)"/);
  if (indentMatch) {
    const ws = indentMatch[1];
    indent = ws.includes('\t') ? '\t' : ws.length;
  } else if (/^\s*\{[^\n]*}\s*$/.test(original)) {
    indent = 0;
  }
  const trailingNewline = original.endsWith('\n') ? '\n' : '';
  const body = JSON.stringify(parsed, null, indent) + trailingNewline;
```

- **Indent sniffing.** The regex says: optional whitespace, `{`, optional whitespace, newline, capture leading whitespace before the first `"`. So for a file starting `{\n  "sessionId": ...`, the capture is `'  '`.
- If the captured whitespace contains a tab, use the tab character. Otherwise count spaces.
- The `else if` branch detects single-line minified JSON and uses indent 0.
- Default of 2 covers any ambiguous shape (e.g. file starts with comments or weird whitespace).
- Trailing-newline preservation — many editors and the desktop app likely write one; not preserving it would be a one-byte diff every time.

```js
  const tmpPath = `${normalized}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

  const writeAndRename = async () => {
    await fsp.writeFile(tmpPath, body, 'utf8');
    await fsp.rename(tmpPath, normalized);
  };
```

- Tmp filename: target + `.tmp.<pid>.<8 hex chars>`. PID collides only if you reuse the same PID rapidly; the random suffix kills that. Both pieces together are effectively unique.
- The atomic-write idiom: write to a sibling, atomically rename over the target. **Same-volume rename on NTFS is atomic** — readers see either the old file or the new one, never a half-written one. If the process crashed mid-write, the target stays unchanged.

```js
  try {
    try {
      await writeAndRename();
    } catch (err) {
      const code = err && err.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((r) => setTimeout(r, 150));
        await writeAndRename();
      } else {
        throw err;
      }
    }
    return { ok: true };
  } catch (err) {
    const code = err && err.code;
    const message = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      ? 'File is locked. Close any open Claude Desktop windows showing this session and try again.'
      : `Failed to write file: ${err.message}`;
    return { ok: false, error: message };
  } finally {
    fsp.unlink(tmpPath).catch(() => {});
  }
});
```

- **Inner try/catch**: try once. If it fails with a Windows file-lock code (the desktop app holding a transient handle), wait 150 ms and retry once. Other errors propagate up immediately.
- **Outer try/catch**: any error becomes a friendly response. Lock errors get the user-facing message; everything else gets the raw `err.message` for debugging.
- **`finally`**: always try to delete the tmp file. The `.catch(() => {})` swallows the expected `ENOENT` (file already moved by `rename`) and any other cleanup failure — we don't want a tmp-cleanup error to override a successful unarchive.

### Helpers: transcript discovery, summary extraction, editor detection

```js
function withinSessionsRoot(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const normalized = path.resolve(filePath);
  const root = path.resolve(SESSIONS_ROOT);
  return normalized.startsWith(root + path.sep) ? normalized : null;
}
```

- The path-traversal guard from `unarchive`, reused by every handler that touches a file path coming from the renderer. Returns the normalized path on success, `null` to reject.

```js
async function findTranscriptFor(cwd, cliSessionId) {
  if (!cliSessionId) return null;

  if (cwd) {
    // Claude Code's project-dir encoding replaces : \ / . all with -.
    const encoded = cwd.replace(/[:\\/.]/g, '-');
    const direct = path.join(PROJECTS_ROOT, encoded, `${cliSessionId}.jsonl`);
    try { await fsp.access(direct); return direct; } catch {}
  }

  // Fallback: cliSessionId is a UUID and globally unique, so scan project dirs.
  try {
    const dirs = await fsp.readdir(PROJECTS_ROOT, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const candidate = path.join(PROJECTS_ROOT, dir.name, `${cliSessionId}.jsonl`);
      try { await fsp.access(candidate); return candidate; } catch {}
    }
  } catch {}

  return null;
}
```

- Claude Code stores transcripts at `~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`, where the directory name is the working directory with `:`, `\`, `/`, and `.` each replaced by `-`. So `F:\VWI\ClaudeCodeUnarchiver` becomes `F--VWI-ClaudeCodeUnarchiver`.
- The fast path constructs that exact path. If the cwd is missing or doesn't match (e.g. the project moved), the fallback scans every project directory for a `.jsonl` named after the (globally unique) `cliSessionId`.

```js
async function extractMessagesForSummary(transcriptPath, maxBytes = 200_000) {
  const raw = await fsp.readFile(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const out = [];

  for (const line of lines) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type !== 'user' && obj.type !== 'assistant') continue;

    const content = obj.message && obj.message.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
    }
    text = text.trim();
    if (!text) continue;

    out.push(`${obj.type === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }

  let combined = out.join('\n\n');
  if (combined.length > maxBytes) {
    // Keep the goal (head) and the outcome (tail); drop the middle.
    const head = Math.floor(maxBytes / 3);
    const tail = maxBytes - head;
    combined = combined.slice(0, head) + '\n\n[... transcript truncated ...]\n\n' + combined.slice(-tail);
  }
  return combined;
}
```

- The transcript is JSON Lines (one JSON object per line). We keep only `user`/`assistant` turns and, within those, only the plain-text blocks — tool calls, results, and metadata are dropped. Each turn is prefixed with `User:` / `Assistant:`.
- If the result exceeds ~200 KB, we keep the first third and the last two-thirds with a truncation marker in between. The reasoning: the **goal** lives at the top of a session and the **outcome** at the bottom; the middle is the least informative to drop.

```js
async function detectEditors() {
  if (detectedEditorsCache) return detectedEditorsCache;
  const result = { vscode: null, notepadpp: null };
  if (process.platform === 'win32') {
    const vscodeCandidates = [ /* LOCALAPPDATA, PROGRAMFILES, PROGRAMFILES(X86) → Code.exe */ ].filter(Boolean);
    for (const p of vscodeCandidates) { if (await fileExists(p)) { result.vscode = p; break; } }
    const nppCandidates = [ /* PROGRAMFILES, PROGRAMFILES(X86) → notepad++.exe */ ].filter(Boolean);
    for (const p of nppCandidates) { if (await fileExists(p)) { result.notepadpp = p; break; } }
  }
  detectedEditorsCache = result;
  return result;
}
```

- Probes the common Windows install locations for `Code.exe` and `notepad++.exe`. The first hit for each wins; the whole result is cached on first call so we only stat the disk once.
- On non-Windows platforms it returns `{ vscode: null, notepadpp: null }`, so the renderer simply won't show those menu items.

```js
function spawnClaudePrint(prompt) {
  if (process.platform === 'win32') {
    // Manually construct the command line to avoid Node's shell-arg quoting quirks on Windows.
    const escaped = prompt.replace(/"/g, '""');
    return spawn('cmd.exe', ['/d', '/s', '/c', `claude -p "${escaped}"`], { stdio: ['pipe', 'pipe', 'pipe'] });
  }
  return spawn('claude', ['-p', prompt], { stdio: ['pipe', 'pipe', 'pipe'] });
}
```

- Launches the `claude` CLI in print mode (`-p`). On Windows, `claude` is typically a `.cmd` shim, which Node can't `spawn` directly without a shell — so we go through `cmd.exe` and hand-build the command line, doubling any `"` inside the prompt (cmd.exe's quoting rule). On other platforms a direct `spawn` is enough.

### IPC: editors, reveal, transcript, summarize

```js
ipcMain.handle('editors:detect', async () => {
  const editors = await detectEditors();
  return { vscode: !!editors.vscode, notepadpp: !!editors.notepadpp };
});
```

- The renderer calls this once at startup to decide which "Open with…" menu items to show. Only booleans cross IPC — the absolute editor paths stay on the main side.

```js
ipcMain.handle('editors:open', async (_event, editorKey, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) return { ok: false, error: 'Refusing to open a file outside the sessions directory.' };
  const editors = await detectEditors();
  const editorPath = editors[editorKey];
  if (!editorPath) return { ok: false, error: `Editor "${editorKey}" not available.` };
  const child = spawn(editorPath, [normalized], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return { ok: true };
});
```

- Path-guards the target, looks the editor up by key (`vscode` / `notepadpp`), and launches it **detached** + `unref()`'d so the editor keeps running after our app quits. The `error` handler swallows a late ENOENT that can fire after `unref`.

```js
ipcMain.handle('sessions:openInEditor', async (_event, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) return { ok: false, error: 'Refusing to open a file outside the sessions directory.' };
  const failure = await shell.openPath(normalized);
  if (failure) return { ok: false, error: failure };
  return { ok: true };
});

ipcMain.handle('sessions:showInExplorer', async (_event, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) return { ok: false, error: 'Refusing to reveal a file outside the sessions directory.' };
  shell.showItemInFolder(normalized);
  return { ok: true };
});
```

- "Open JSON" uses `shell.openPath` (the OS default handler for `.json`); "Show in folder" uses `shell.showItemInFolder` (Explorer/Finder reveal). Both go through the same path guard. `shell.openPath` returns a non-empty string on failure, which we forward verbatim.

```js
ipcMain.handle('sessions:openTranscript', async (_event, cwd, cliSessionId) => {
  const transcript = await findTranscriptFor(cwd, cliSessionId);
  if (!transcript) return { ok: false, error: 'Transcript not found in ~/.claude/projects.' };
  const failure = await shell.openPath(transcript);
  if (failure) return { ok: false, error: failure };
  return { ok: true };
});
```

- Resolves the transcript path (no `withinSessionsRoot` here — transcripts live under `PROJECTS_ROOT`, not the sessions dir; `findTranscriptFor` only ever returns paths it built inside `PROJECTS_ROOT`) and opens it with the default `.jsonl` handler.

```js
ipcMain.handle('sessions:summarize', async (_event, cwd, cliSessionId) => {
  const transcript = await findTranscriptFor(cwd, cliSessionId);
  if (!transcript) return { ok: false, error: 'Transcript not found in ~/.claude/projects.' };

  let body;
  try { body = await extractMessagesForSummary(transcript); }
  catch (err) { return { ok: false, error: `Failed to read transcript: ${err.message}` }; }
  if (!body) return { ok: false, error: 'Transcript contains no readable user/assistant messages.' };

  const prompt = 'Briefly summarize this Claude Code session in 3-5 sentences. ...';

  return await new Promise((resolve) => {
    const child = spawnClaudePrint(prompt);
    // ... accumulate stdout/stderr, 2-minute timeout, single-resolve guard ...
    child.on('error', (err) => { /* ENOENT → "claude CLI not found on PATH" */ });
    child.on('close', (code) => { /* code !== 0 → stderr tail; empty stdout → error; else { ok, summary } */ });
    child.stdin.write(body);
    child.stdin.end();
  });
});
```

- The end-to-end summarize flow: locate the transcript → extract the readable conversation → pipe it to `claude -p` over **stdin** (the prompt is the CLI arg; the transcript is the input) → resolve with the trimmed stdout.
- Robustness is the bulk of the real code:
  - A **2-minute timeout** kills the child and resolves with a timeout error.
  - A single-resolve guard (`resolved` flag + `finish()`) makes sure the timeout, `error`, and `close` handlers can't double-resolve.
  - `error` with `ENOENT` becomes a friendly "claude CLI not found on PATH" message — the most common failure for anyone who hasn't installed Claude Code.
  - A non-zero exit forwards the last 500 chars of stderr; empty stdout becomes its own error.

---

## [preload.js](preload.js) — the secure bridge

```js
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  listArchived: () => ipcRenderer.invoke('sessions:listArchived'),
  unarchive: (filePath) => ipcRenderer.invoke('sessions:unarchive', filePath),
  openInEditor: (filePath) => ipcRenderer.invoke('sessions:openInEditor', filePath),
  showInExplorer: (filePath) => ipcRenderer.invoke('sessions:showInExplorer', filePath),
  openTranscript: (cwd, cliSessionId) => ipcRenderer.invoke('sessions:openTranscript', cwd, cliSessionId),
  summarize: (cwd, cliSessionId) => ipcRenderer.invoke('sessions:summarize', cwd, cliSessionId),
  detectEditors: () => ipcRenderer.invoke('editors:detect'),
  openWithEditor: (editorKey, filePath) => ipcRenderer.invoke('editors:open', editorKey, filePath),
});
```

- Runs in a privileged context that has `require('electron')` access but is *isolated* from the page's JavaScript realm (because `contextIsolation: true`).
- `exposeInMainWorld('api', {...})` puts an `api` object on the page's `window`. The page sees these as plain functions — no `ipcRenderer` reference leaks through.
- Each method is a thin wrapper over a single `ipcRenderer.invoke(channel, ...args)` that returns a promise resolving to whatever the matching `ipcMain.handle` returned.
- This object is the *entire* surface area between renderer and Node. The page can do exactly these eight things and nothing else — no arbitrary channel access, no filesystem, no `spawn`.

---

## [index.html](index.html)

```html
<meta http-equiv="Content-Security-Policy"
      content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;">
```

- CSP header: only allow scripts/styles/images from same origin (`file://` in our case). `data:` for images so we could inline icons later.
- This blocks inline `<script>`, `eval`, fetch to remote URLs, inline `style="..."` attributes — standard XSS mitigations. Combined with `nodeIntegration: false` and `sandbox: true`, anything injected into a session title would still fail to execute.

```html
<header>
  <h1>Claude Code Unarchiver</h1>
  <div class="controls">
    <input id="search" type="search" placeholder="Filter by title, path, or branch…"
           autocomplete="off" spellcheck="false">
    <button id="refresh" type="button" title="Re-scan the sessions directory">Refresh</button>
  </div>
</header>
```

- `type="search"` gives you the browser's native clear-X button for free.
- `autocomplete="off"` and `spellcheck="false"` suppress browser suggestions/red squiggles on a filter box.
- `type="button"` on `<button>` matters even outside a form — defends against accidental form-submit semantics.

```html
<main>
  <div id="banner" class="banner hidden"></div>
  <div id="status" class="status"></div>
  <table id="sessions">
    <thead>
      <tr>
        <th class="col-date">Last activity</th>
        <th class="col-title">Title</th>
        <th class="col-project">Project</th>
        <th class="col-branch">Branch</th>
        <th class="col-pr">PR</th>
        <th class="col-action"></th>
      </tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
  <div id="empty" class="empty hidden">No archived sessions.</div>
</main>

<div id="toast" class="toast hidden" role="status" aria-live="polite"></div>
```

- `banner`, `status`, `empty`, `toast` all start hidden or empty; `renderer.js` fills them.
- `role="status"` + `aria-live="polite"` on the toast tells screen readers to announce the message without interrupting whatever else is being read.
- The action header has no label — the column only contains buttons, so a header would be visual noise.

```html
<dialog id="summary-modal" aria-labelledby="summary-title">
  <div class="modal-header">
    <h2 id="summary-title">Summary</h2>
    <button type="button" class="modal-close" data-action="close" aria-label="Close">×</button>
  </div>
  <div class="summary-body">
    <div class="summary-loading">
      <div class="spinner" aria-hidden="true"></div>
      <p>Summarizing… this may take 10–60 seconds.</p>
    </div>
    <div class="summary-content hidden"></div>
  </div>
  <div class="summary-footer hidden">
    <button type="button" class="btn-copy" data-action="copy">Copy</button>
    <button type="button" data-action="close">Close</button>
  </div>
</dialog>

<script src="renderer.js"></script>
```

- The summary uses the native `<dialog>` element — `showModal()` gives a real modal with focus trapping and a `::backdrop`, no library needed.
- Three states share the dialog: the **loading** block (spinner) shows while `claude -p` runs; on success the **content** block reveals the text and the **footer** (Copy / Close) un-hides. `data-action` attributes drive a single delegated click handler in the renderer.

---

## [renderer.js](renderer.js) — the page logic

Runs in the sandboxed renderer process. No Node access; only `window.api` is available.

### Top-level state

```js
'use strict';
const $ = (sel) => document.querySelector(sel);

const state = {
  rows: [],
  filter: '',
  unarchivedThisSession: 0,
  editors: { vscode: false, notepadpp: false },
};

const dateFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', year: 'numeric',
  hour: '2-digit', minute: '2-digit',
});
```

- `$` is a tiny querySelector alias — saves typing.
- Single state object: latest rows, the filter string, a counter to decide whether to show the "restart Claude Desktop" banner, and which editors were detected (so the kebab menu knows which "Open with…" items to render).
- `Intl.DateTimeFormat` constructed once and reused (it's expensive to instantiate). `undefined` locale defers to the user's OS locale.

### Building the row menu

```js
function getRowMenuItems() {
  const items = [{ action: 'open-json', label: 'Open JSON' }];
  if (state.editors.vscode) items.push({ action: 'open-vscode', label: 'Open with VS Code' });
  if (state.editors.notepadpp) items.push({ action: 'open-notepadpp', label: 'Open with Notepad++' });
  items.push(
    { action: 'show-in-explorer', label: 'Show in folder' },
    { action: 'open-transcript', label: 'Open transcript' },
    { action: 'summarize', label: 'Summarize' }
  );
  return items;
}
```

- The menu is computed from `state.editors`: the "Open with VS Code/Notepad++" entries appear only when those editors were detected at startup. Everything else is always present.

### `renderRows()`

```js
const filtered = state.rows.filter((r) => {
  if (!q) return true;
  return (r.title || '').toLowerCase().includes(q) ||
         (r.projectDir || '').toLowerCase().includes(q) ||
         (r.projectName || '').toLowerCase().includes(q) ||
         (r.branch || '').toLowerCase().includes(q);
});

tbody.replaceChildren();
```

- Filter is in-memory case-insensitive substring match across four fields. Filter changes don't trigger another IPC call.
- `replaceChildren()` with no args clears the tbody — modern alternative to `innerHTML = ''` that doesn't invoke the HTML parser.
- Two distinct empty states are handled: truly nothing to show ("No archived sessions.") vs. the filter narrowing it to nothing ("No sessions match your filter.").

Each row is built with `createElement` + `textContent`, **never `innerHTML`** — that's what makes the app immune to HTML/script injection from session titles or paths.

The PR cell:

```js
if (row.prNumber && row.prUrl) {
  const a = document.createElement('a');
  a.href = row.prUrl;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = `#${row.prNumber}`;
  if (row.prRepository) a.title = row.prRepository;
  tdPr.appendChild(a);
} else if (row.prNumber) {
  tdPr.textContent = `#${row.prNumber}`;
} else {
  tdPr.textContent = '—';
}
```

- `target="_blank"` triggers our `setWindowOpenHandler` in `main.js`, which routes to `shell.openExternal` — so PR links open in the system browser, not inside the Electron window.
- `rel="noopener noreferrer"` is best practice for `target="_blank"`. If a PR number exists without a URL, it's shown as plain text; otherwise an em dash.

The action cell now holds two controls — the Unarchive button and a "⋯" kebab:

```js
const unarchiveBtn = document.createElement('button');
unarchiveBtn.type = 'button';
unarchiveBtn.className = 'btn-unarchive';
unarchiveBtn.textContent = 'Unarchive';
unarchiveBtn.dataset.path = row.filePath;
unarchiveBtn.dataset.sessionId = row.sessionId;

const kebab = document.createElement('button');
kebab.className = 'kebab';
kebab.textContent = '⋯';
kebab.setAttribute('aria-haspopup', 'menu');
kebab.setAttribute('aria-expanded', 'false');
kebab.dataset.path = row.filePath;
kebab.dataset.sessionId = row.sessionId;
kebab.dataset.title = row.title;
kebab.dataset.cwd = row.cwd || '';
kebab.dataset.cliSessionId = row.cliSessionId || '';
```

- `dataset.*` stashes everything the menu actions need (file path, session id, title, cwd, cliSessionId) on the kebab element. The delegated click handler reads it back, so we never attach a listener per row or per menu item.
- The kebab and its `.kebab-menu` (built from `getRowMenuItems()`) are wrapped in a `position: relative` container so the menu can be absolutely positioned beneath the button. Proper `aria-haspopup` / `aria-expanded` keep it accessible.

### Toast / banner / status helpers

```js
let toastTimer = null;
function toast(message, kind = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast toast-${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.add('hidden'); }, 4500);
}
```

- Reassigning `className` resets *all* classes — including `hidden` — and re-applies `toast` and the kind class. So a single line both shows the toast and applies its color (info/error).
- Clearing the previous timer means a new toast gets a full 4.5s lifetime; back-to-back toasts don't dismiss each other early.

### `loadSessions()` and `unarchive()`

```js
async function loadSessions() {
  setStatus('Loading…');
  const result = await window.api.listArchived();
  if (!result.ok) { state.rows = []; renderRows(); setStatus(''); toast(result.error, 'error'); return; }
  state.rows = result.rows;
  const count = state.rows.length;
  setStatus(`${count} archived session${count === 1 ? '' : 's'} · ${result.root}`);
  renderRows();
}
```

- Single async call to the main process. Status bar shows count + the resolved sessions root. On error it clears the table and toasts the message.

```js
async function unarchive(filePath, sessionId) {
  const btn = document.querySelector(`button.btn-unarchive[data-session-id="${CSS.escape(sessionId)}"]`);
  if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }

  const result = await window.api.unarchive(filePath);
  if (!result.ok) {
    if (btn) { btn.disabled = false; btn.textContent = 'Unarchive'; }
    toast(result.error || 'Unarchive failed.', 'error');
    return;
  }
  state.unarchivedThisSession += 1;
  if (state.unarchivedThisSession === 1) {
    showBanner('Restart Claude Desktop to see un-archived sessions in the sidebar.');
  }
  toast(result.alreadyUnarchived ? 'Already unarchived.' : 'Unarchived.');
  await loadSessions();
}
```

- Find the originating button by `sessionId` and disable it during the round trip — prevents double-clicks. `CSS.escape` is defensive against future non-UUID id formats.
- On success: bump the counter, show the restart banner **once**, toast confirmation, refresh the list (the row vanishes because the file no longer matches `isArchived === true`).

### The kebab menu

```js
function closeAllMenus() { /* hide every open .kebab-menu, reset aria-expanded */ }

function toggleMenu(kebab) {
  const menu = kebab.closest('.kebab-wrap').querySelector('.kebab-menu');
  const isOpen = !menu.classList.contains('hidden');
  closeAllMenus();
  if (!isOpen) { menu.classList.remove('hidden'); kebab.setAttribute('aria-expanded', 'true'); }
}

async function handleMenuAction(action, data) {
  switch (action) {
    case 'open-json':        /* window.api.openInEditor(data.path) */
    case 'show-in-explorer': /* window.api.showInExplorer(data.path) */
    case 'open-vscode':      /* window.api.openWithEditor('vscode', data.path) */
    case 'open-notepadpp':   /* window.api.openWithEditor('notepadpp', data.path) */
    case 'open-transcript':  /* window.api.openTranscript(data.cwd, data.cliSessionId) */
    case 'summarize':        /* summarizeRow(data) */
  }
}
```

- `toggleMenu` is a single-open accordion: it closes every other menu first, so at most one is open at a time.
- `handleMenuAction` maps each menu item to one `window.api.*` call and toasts on failure. Everything but `summarize` is fire-and-toast; `summarize` opens the modal.

### The summary modal

```js
let summaryRequestId = 0;

async function summarizeRow(data) {
  // reset modal to loading state, then modal.showModal();
  const id = ++summaryRequestId;
  const result = await window.api.summarize(data.cwd, data.cliSessionId);

  // If a newer request started or the user closed the modal, drop this result.
  if (id !== summaryRequestId || !modal.open) return;

  if (!result.ok) { modal.close(); toast(result.error || 'Summarization failed.', 'error'); return; }
  // hide spinner, show result.summary, reveal footer
}
```

- The summarize round trip can take tens of seconds, so the modal opens immediately in a loading state.
- **Race guard:** a monotonically increasing `summaryRequestId` plus a `modal.open` check means that if the user closes the dialog or summarizes a different row before this one returns, the stale result is silently dropped instead of overwriting the modal.

### Wireup

```js
document.addEventListener('DOMContentLoaded', async () => {
  $('#search').addEventListener('input', (e) => { state.filter = e.target.value; renderRows(); });
  $('#refresh').addEventListener('click', loadSessions);

  // One delegated handler for the whole table: unarchive button, kebab toggle, or menu item.
  $('#rows').addEventListener('click', (e) => {
    const unarchiveBtn = e.target.closest('button.btn-unarchive');
    if (unarchiveBtn) { unarchive(unarchiveBtn.dataset.path, unarchiveBtn.dataset.sessionId); return; }
    const kebab = e.target.closest('button.kebab');
    if (kebab) { toggleMenu(kebab); return; }
    const menuItem = e.target.closest('.kebab-menu button[data-action]');
    if (menuItem) {
      const data = { ...menuItem.closest('.kebab-wrap').querySelector('.kebab').dataset };
      closeAllMenus();
      handleMenuAction(menuItem.dataset.action, data);
    }
  });

  document.addEventListener('click', (e) => { if (!e.target.closest('.kebab-wrap')) closeAllMenus(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAllMenus(); });

  // modal: delegated close / copy-to-clipboard handler ...

  state.editors = await window.api.detectEditors();
  loadSessions();
});
```

- **Event delegation** on the tbody: one click listener handles every Unarchive button, kebab, and menu item — present and future. `closest()` walks up from the click target, so a click on text inside a button still resolves to the button.
- A document-level click handler closes any open menu when you click outside it; `Escape` does the same from the keyboard.
- The modal's Copy button reads the summary text and writes it via `navigator.clipboard.writeText`, toasting success/failure.
- On startup we `detectEditors()` **before** the first render so the kebab menu has the right items, then `loadSessions()`.

---

## [styles.css](styles.css) — the load-bearing rules

Most rules are visual taste. The ones that aren't optional:

- `* { box-sizing: border-box; }` — `width: 100px` means total visual width is 100px, not 100px + padding + border.
- Font stack `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif` — uses Segoe UI on Windows with no font download.
- `header { position: sticky; top: 0; z-index: 1; }` — title and search bar pin to the top while the table scrolls.
- `table { table-layout: fixed; }` + per-column widths — without this, a long title would push the action column off-screen.
- `.col-date { font-variant-numeric: tabular-nums; }` — digits get equal width, so dates align into a clean column.
- `td.col-action { display: flex; justify-content: flex-end; }` — lays the Unarchive button and kebab side by side, right-aligned.
- `.kebab-wrap { position: relative; }` + `.kebab-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; }` — anchors the dropdown directly under its kebab. The relative wrapper is what makes the absolute menu land in the right place.
- `.col-branch { word-break: break-all; }` — branch names like `claude/dazzling-volhard-7b98e8` have no spaces, so we break anywhere.
- `.hidden { display: none !important; }` — `!important` so adding the class always wins.
- `.toast { position: fixed; bottom: 24px; right: 24px; }` — anchored to the viewport, ignores scroll.
- `dialog#summary-modal::backdrop { background: rgba(0,0,0,0.4); }` — the native modal's dimmed backdrop.
- `.summary-content { white-space: pre-wrap; }` — preserves the line breaks in the model's summary.
- `.spinner` + `@keyframes spin` — the CSS-only loading spinner shown while summarizing.

The rest is colors, padding, border-radius — pure styling.

---

## [.gitignore](.gitignore)

```
node_modules/
dist/
*.tmp.*
.DS_Store
package-lock.json
```

- `node_modules/` — never commit, regenerable from `package.json`.
- `dist/` — electron-builder's output directory (the portable `.exe` and its build scratch).
- `*.tmp.*` — atomic-write temp files. They shouldn't survive a successful unarchive, but if a process gets killed mid-write, this prevents a stray file from getting committed.
- `.DS_Store` — macOS Finder metadata.
- `package-lock.json` — gitignored here because we use `"electron": "latest"`, so the lockfile and the manifest disagree about intent. If you want reproducible installs, **remove this line** and pin the dependencies to real versions.

---

The trickiest parts are the atomic-write + indent-sniff path in `unarchive`, the transcript-discovery encoding in `findTranscriptFor`, and the `claude -p` subprocess plumbing in `summarize` (stdin piping, timeout, single-resolve guard). The rest is fairly conventional Electron + vanilla DOM.
