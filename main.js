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

const SESSIONS_ROOT = process.env.APPDATA
  ? path.join(process.env.APPDATA, 'Claude', 'claude-code-sessions')
  : null;

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 720,
    minHeight: 400,
    title: 'Claude Code Unarchiver',
    backgroundColor: '#fafafa',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.removeMenu();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.loadFile('index.html');
}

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

// ------------------------- IPC -------------------------

ipcMain.handle('sessions:listArchived', async () => {
  if (!SESSIONS_ROOT) {
    return {
      ok: false,
      error: 'APPDATA env var is not set; cannot locate the Claude session directory.',
    };
  }

  try {
    await fsp.access(SESSIONS_ROOT);
  } catch {
    return { ok: false, error: `Sessions directory not found at ${SESSIONS_ROOT}.` };
  }

  let entries;
  try {
    entries = await fsp.readdir(SESSIONS_ROOT, { recursive: true, withFileTypes: true });
  } catch (err) {
    return { ok: false, error: `Failed to read sessions directory: ${err.message}` };
  }

  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('local_') || !entry.name.endsWith('.json')) continue;

    const parentDir = entry.parentPath || entry.path || SESSIONS_ROOT;
    const filePath = path.join(parentDir, entry.name);

    let parsed;
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }

    if (parsed.isArchived !== true) continue;

    const cwd = parsed.cwd || parsed.originCwd || '';
    rows.push({
      filePath,
      sessionId: parsed.sessionId || entry.name.replace(/\.json$/, ''),
      title: parsed.title || '(untitled)',
      cwd,
      cwdShort: cwd ? path.basename(cwd) : '',
      branch: parsed.branch || parsed.worktreeName || '',
      lastActivityAt: parsed.lastActivityAt || parsed.createdAt || 0,
      createdAt: parsed.createdAt || 0,
      prNumber: parsed.prNumber ?? null,
      prRepository: parsed.prRepository ?? null,
      prUrl: parsed.prUrl ?? null,
    });
  }

  rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { ok: true, rows, root: SESSIONS_ROOT };
});

ipcMain.handle('sessions:unarchive', async (_event, filePath) => {
  if (!SESSIONS_ROOT) {
    return { ok: false, error: 'Sessions directory unavailable.' };
  }
  if (typeof filePath !== 'string' || !filePath) {
    return { ok: false, error: 'Invalid file path.' };
  }

  const normalized = path.resolve(filePath);
  const root = path.resolve(SESSIONS_ROOT);
  if (!normalized.startsWith(root + path.sep)) {
    return { ok: false, error: 'Refusing to write outside the Claude sessions directory.' };
  }
  const base = path.basename(normalized);
  if (!base.startsWith('local_') || !base.endsWith('.json')) {
    return { ok: false, error: 'Refusing to write to a file that is not a Claude session JSON.' };
  }

  try {
    await fsp.access(normalized, fs.constants.W_OK);
  } catch {
    return { ok: false, error: 'File is not writable.' };
  }

  let original;
  try {
    original = await fsp.readFile(normalized, 'utf8');
  } catch (err) {
    return { ok: false, error: `Failed to read file: ${err.message}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(original);
  } catch (err) {
    return { ok: false, error: `File is not valid JSON: ${err.message}` };
  }

  if (parsed.isArchived === false) {
    return { ok: true, alreadyUnarchived: true };
  }

  parsed.isArchived = false;

  // Sniff indentation from the original file. Default to 2 spaces.
  let indent = 2;
  const indentMatch = original.match(/^\s*\{\s*\n([ \t]+)"/);
  if (indentMatch) {
    const ws = indentMatch[1];
    indent = ws.includes('\t') ? '\t' : ws.length;
  } else if (/^\s*\{[^\n]*}\s*$/.test(original)) {
    indent = 0; // minified
  }

  const trailingNewline = original.endsWith('\n') ? '\n' : '';
  const body = JSON.stringify(parsed, null, indent) + trailingNewline;

  const tmpPath = `${normalized}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

  const writeAndRename = async () => {
    await fsp.writeFile(tmpPath, body, 'utf8');
    await fsp.rename(tmpPath, normalized);
  };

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
    const message =
      code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
        ? 'File is locked. Close any open Claude Desktop windows showing this session and try again.'
        : `Failed to write file: ${err.message}`;
    return { ok: false, error: message };
  } finally {
    fsp.unlink(tmpPath).catch(() => {});
  }
});
