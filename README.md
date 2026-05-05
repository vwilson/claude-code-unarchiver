# Claude Code Unarchiver — Code Walkthrough

Walking through each file in execution order — what it does and why it's there.

---

## [package.json](package.json)

```json
{
  "name": "claude-code-unarchiver",
  "version": "1.0.0",
  "description": "List and un-archive Claude Desktop chat sessions.",
  "main": "main.js",
  "scripts": { "start": "electron ." },
  "private": true,
  "license": "UNLICENSED",
  "devDependencies": { "electron": "latest" }
}
```

- `"main": "main.js"` — when Electron boots `electron .`, it reads this field to find the entrypoint for the **main** process.
- `"start": "electron ."` — `npm start` runs Electron with the current directory as the app. The `.` is the project root.
- `"private": true` — guards against accidentally `npm publish`-ing this to the public registry.
- `"license": "UNLICENSED"` — silences npm's "no license" warning without claiming an actual license.
- `"electron": "latest"` — pulled v41.5.0 today; latest is fine for a personal tool. Pin if you ever want reproducible installs.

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

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
```

- Strict mode catches silent bugs (assigning to undeclared variables throws instead of creating a global).
- `node:` prefix is the modern way to import builtins — prevents a malicious or buggy npm package named `path` from shadowing the real one.
- `app.requestSingleInstanceLock()` returns `true` for the first instance, `false` for any subsequent one. If we're the second copy, we quit immediately. The first copy's `'second-instance'` handler (below) will focus its window so the user notices something happened.
- `return` at top level works because Node wraps every CJS module in a function — it's not really top-level, just looks that way.

### Sessions root + window state

```js
// app.getPath('appData') resolves to %APPDATA% on Windows, ~/Library/Application Support on macOS, ~/.config on Linux. Subpath verified on Windows only — macOS/Linux are inferred.
const SESSIONS_ROOT = path.join(app.getPath('appData'), 'Claude', 'claude-code-sessions');

let mainWindow = null;
```

- `app.getPath('appData')` is Electron's cross-platform appData resolver. Available synchronously after `require('electron')` — no `whenReady()` needed.
- The Windows subpath under `appData` is verified (`Claude\claude-code-sessions\<uuid>\<uuid>\local_*.json`). The macOS and Linux layouts are an educated guess — Claude Desktop *probably* uses the same `Claude/claude-code-sessions` subpath, but this hasn't been tested. If it doesn't, you'd see "Sessions directory not found" and need to update the path.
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
    rows.push({
      filePath, sessionId, title, cwd, cwdShort, branch,
      lastActivityAt, createdAt, prNumber, prRepository, prUrl,
    });
```

- Project to a small row object. The fat `enabledMcpTools`, `remoteMcpServersConfig`, and `alwaysAllowedReasons` blobs **never cross IPC** — they stay on the main side. Each row is ~300 bytes instead of 100 KB.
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
- Filename whitelist: even if the path checks pass, we only ever write to `local_*.json`. Defense in depth.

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

---

## [preload.js](preload.js) — the secure bridge

```js
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  listArchived: () => ipcRenderer.invoke('sessions:listArchived'),
  unarchive: (filePath) => ipcRenderer.invoke('sessions:unarchive', filePath),
});
```

- Runs in a privileged context that has `require('electron')` access but is *isolated* from the page's JavaScript realm (because `contextIsolation: true`).
- `exposeInMainWorld('api', {...})` puts an `api` object on the page's `window`. The page sees `window.api.listArchived` and `window.api.unarchive` as plain functions — no `ipcRenderer` reference leaks through.
- `ipcRenderer.invoke(channel, ...args)` returns a promise that resolves to whatever `ipcMain.handle` returned. The page can `await` it.
- This is the *only* bridge between renderer and Node — the page can't escape the sandbox to do anything beyond these two calls.

---

## [index.html](index.html)

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;">
```

- CSP header: only allow scripts/styles/images from same origin (`file://` in our case). `data:` for images so we could inline icons later.
- This blocks inline `<script>`, `eval`, fetch to remote URLs, inline `style="..."` attributes — standard XSS mitigations. Combined with `nodeIntegration: false` and `sandbox: true`, anything injected into a session title would still fail to execute.

```html
  <title>Claude Code Unarchiver</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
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

  <script src="renderer.js"></script>
</body>
</html>
```

- `banner`, `status`, `empty`, `toast` all start hidden or empty; renderer.js fills them.
- `role="status"` + `aria-live="polite"` on the toast tells screen readers to announce the message without interrupting whatever else is being read.
- The action header has no label — the column only contains buttons, so a header would be visual noise.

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
};

const dateFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', year: 'numeric',
  hour: '2-digit', minute: '2-digit',
});

function fmtDate(ms) {
  if (!ms) return '—';
  return dateFmt.format(new Date(ms));
}
```

- `$` is a tiny querySelector alias — saves typing.
- Single state object: latest rows, the filter string, and a counter to decide whether to show the "restart Claude Desktop" banner.
- `Intl.DateTimeFormat` constructed once and reused (it's expensive to instantiate).
- `undefined` locale defers to the user's OS locale — gives them their preferred date formatting for free.

### `renderRows()`

```js
function renderRows() {
  const tbody = $('#rows');
  const empty = $('#empty');
  const q = state.filter.trim().toLowerCase();

  const filtered = state.rows.filter((r) => {
    if (!q) return true;
    return (r.title || '').toLowerCase().includes(q) ||
           (r.cwd || '').toLowerCase().includes(q) ||
           (r.cwdShort || '').toLowerCase().includes(q) ||
           (r.branch || '').toLowerCase().includes(q);
  });

  tbody.replaceChildren();
```

- Filter is in-memory case-insensitive substring match across four fields. Filter changes don't trigger another IPC call.
- `replaceChildren()` with no args clears the tbody — modern alternative to `innerHTML = ''` that doesn't invoke the HTML parser.

```js
  if (filtered.length === 0) {
    empty.classList.remove('hidden');
    empty.textContent = state.rows.length === 0
      ? 'No archived sessions.'
      : 'No sessions match your filter.';
    return;
  }
  empty.classList.add('hidden');
```

- Two distinct empty states: truly nothing to show vs filter narrowed it to nothing.

```js
  for (const row of filtered) {
    const tr = document.createElement('tr');
    /* ...build cells with createElement + textContent... */
    tbody.appendChild(tr);
  }
}
```

- All cells built via `createElement` + `textContent`, never `innerHTML`. This is what makes the app immune to HTML/script injection from session titles or paths — `textContent` treats the input as plain text, period.

The PR cell deserves a callout:

```js
if (row.prNumber && row.prUrl) {
  const a = document.createElement('a');
  a.href = row.prUrl;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = `#${row.prNumber}`;
  if (row.prRepository) a.title = row.prRepository;
  tdPr.appendChild(a);
}
```

- `target="_blank"` triggers our `setWindowOpenHandler` in main.js, which routes to `shell.openExternal`. So PR links open in the system browser instead of inside the Electron window.
- `rel="noopener noreferrer"` is best practice for `target="_blank"` — `noopener` prevents the new tab from accessing `window.opener`, `noreferrer` prevents leaking the source URL via the Referer header.

The button:

```js
const btn = document.createElement('button');
btn.type = 'button';
btn.className = 'btn-unarchive';
btn.textContent = 'Unarchive';
btn.dataset.path = row.filePath;
btn.dataset.sessionId = row.sessionId;
```

- `dataset.*` stashes the file path and session ID on the DOM element. The click handler reads them back via event delegation, so we don't have to attach a listener per row.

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

- The reassignment of `className` resets *all* classes — including `hidden` — and re-applies `toast` and the kind class. So a single line both shows the toast and applies its color (info/error).
- Clearing the previous timer means a new toast gets a full 4.5s lifetime; back-to-back toasts don't dismiss each other early.

### `loadSessions()` and `unarchive()`

```js
async function loadSessions() {
  setStatus('Loading…');
  const result = await window.api.listArchived();
  if (!result.ok) { /* show error toast */ return; }
  state.rows = result.rows;
  const count = state.rows.length;
  setStatus(`${count} archived session${count === 1 ? '' : 's'} · ${result.root}`);
  renderRows();
}
```

- Single async call to the main process. Status bar shows count + the resolved sessions root.

```js
async function unarchive(filePath, sessionId) {
  const btn = document.querySelector(
    `button.btn-unarchive[data-session-id="${CSS.escape(sessionId)}"]`
  );
  if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }
```

- Find the originating button by sessionId and disable it during the round trip — prevents double-clicks.
- `CSS.escape` is defensive: session IDs are UUIDs (no CSS-special chars) but if Claude ever changes the format, the selector still works.

```js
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

- On error: re-enable the button so the user can retry, show error toast.
- On success: bump the counter, show the restart banner once (not after every click), toast confirmation, refresh the list (the row vanishes because the file no longer matches `isArchived === true`).

### Wireup

```js
document.addEventListener('DOMContentLoaded', () => {
  $('#search').addEventListener('input', (e) => {
    state.filter = e.target.value;
    renderRows();
  });
  $('#refresh').addEventListener('click', loadSessions);
  $('#rows').addEventListener('click', (e) => {
    const btn = e.target.closest('button.btn-unarchive');
    if (!btn) return;
    unarchive(btn.dataset.path, btn.dataset.sessionId);
  });
  loadSessions();
});
```

- `DOMContentLoaded` ensures the elements exist before we query for them. (The `<script>` tag is at the end of `<body>`, so this is technically redundant — but it's free insurance against a future refactor that moves the script tag.)
- `'input'` event fires on every keystroke, so the filter feels live.
- **Event delegation** on the tbody: one click listener for every Unarchive button, present and future. `closest('button.btn-unarchive')` walks up the DOM from the click target — handles the case where the click landed on text inside the button.

---

## [styles.css](styles.css) — the load-bearing rules

Most rules are visual taste. The ones that aren't optional:

- `* { box-sizing: border-box; }` — `width: 100px` means total visual width is 100px, not 100px + padding + border. Modern reset.
- Font stack `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif` — uses Segoe UI on Windows with no font download.
- `header { position: sticky; top: 0; z-index: 1; }` — title and search bar pin to the top while the table scrolls.
- `table { table-layout: fixed; }` + per-column widths — without this, a long title would push the Unarchive column off-screen. Fixed layout respects the column widths regardless of cell content.
- `.col-date { font-variant-numeric: tabular-nums; }` — digits get equal width, so dates align vertically into a clean column.
- `.col-title .title { word-break: break-word; }` — long titles wrap at word boundaries.
- `.col-branch { word-break: break-all; }` — branch names like `claude/dazzling-volhard-7b98e8` have no spaces, so we break anywhere.
- `.hidden { display: none !important; }` — `!important` so adding the class always wins, regardless of competing display rules.
- Toast `position: fixed; bottom: 24px; right: 24px;` — anchored to the viewport, ignores scroll.

The rest is colors, padding, border-radius — pure styling.

---

## [.gitignore](.gitignore)

```
node_modules/
*.tmp.*
.DS_Store
package-lock.json
```

- `node_modules/` — never commit, regenerable from `package.json`.
- `*.tmp.*` — atomic-write temp files. They shouldn't survive a successful unarchive, but if a process gets killed mid-write, this prevents a stray file from getting committed.
- `.DS_Store` — macOS Finder metadata.
- `package-lock.json` — debatable. Gitignored here because we used `"electron": "latest"`, which means the lockfile and the manifest disagree about intent. If you want reproducible installs across machines, **remove this line** and pin electron to a real version (e.g. `"^41.0.0"`).

---

The atomic-write + indent-sniff path in `main.js` is the trickiest part; the rest is fairly conventional Electron + vanilla DOM.
