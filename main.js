'use strict';

const { app, BrowserWindow, Menu, ipcMain, shell } = require('electron');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const {
  createTrustedIpcHandler,
  installNavigationGuards,
} = require('./lib/security');
const {
  listArchivedSessions,
  resolveConfinedSessionPath,
  unarchiveSessionFile,
} = require('./lib/session-store');
const { findTranscriptFor } = require('./lib/transcript-paths');
const { extractMessagesForSummary } = require('./lib/transcript-extractor');
const { runClaudeSummary } = require('./lib/summarizer');
const { restoreSessionWorktree } = require('./lib/worktree-restorer');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

// appData maps to %APPDATA% on Windows. The macOS/Linux locations remain
// inferred and are documented as unverified.
const SESSIONS_ROOT = path.join(
  app.getPath('appData'),
  'Claude',
  'claude-code-sessions',
);
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
const APP_ENTRY = path.join(__dirname, 'index.html');
const APP_URL = pathToFileURL(APP_ENTRY).href;

let mainWindow = null;
let detectedEditorsCache = null;

function currentWebContents() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  return mainWindow.webContents;
}

function registerTrustedHandler(channel, handler) {
  ipcMain.handle(
    channel,
    createTrustedIpcHandler(
      {
        getExpectedWebContents: currentWebContents,
        appUrl: APP_URL,
      },
      handler,
    ),
  );
}

async function createWindow() {
  const window = new BrowserWindow({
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

  mainWindow = window;
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  window.removeMenu();

  installNavigationGuards(window.webContents, {
    appUrl: APP_URL,
    openExternal: (url) => shell.openExternal(url),
  });

  await window.loadURL(APP_URL);
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function detectEditors() {
  if (detectedEditorsCache) return detectedEditorsCache;

  const result = { vscode: null, notepadpp: null };
  if (process.platform === 'win32') {
    const vscodeCandidates = [
      process.env.LOCALAPPDATA &&
        path.join(
          process.env.LOCALAPPDATA,
          'Programs',
          'Microsoft VS Code',
          'Code.exe',
        ),
      process.env.PROGRAMFILES &&
        path.join(process.env.PROGRAMFILES, 'Microsoft VS Code', 'Code.exe'),
      process.env['PROGRAMFILES(X86)'] &&
        path.join(
          process.env['PROGRAMFILES(X86)'],
          'Microsoft VS Code',
          'Code.exe',
        ),
    ].filter(Boolean);

    for (const candidate of vscodeCandidates) {
      if (await fileExists(candidate)) {
        result.vscode = candidate;
        break;
      }
    }

    const notepadCandidates = [
      process.env.PROGRAMFILES &&
        path.join(process.env.PROGRAMFILES, 'Notepad++', 'notepad++.exe'),
      process.env['PROGRAMFILES(X86)'] &&
        path.join(
          process.env['PROGRAMFILES(X86)'],
          'Notepad++',
          'notepad++.exe',
        ),
    ].filter(Boolean);

    for (const candidate of notepadCandidates) {
      if (await fileExists(candidate)) {
        result.notepadpp = candidate;
        break;
      }
    }
  }

  detectedEditorsCache = result;
  return result;
}

async function getConfinedSessionPath(filePath) {
  try {
    return await resolveConfinedSessionPath(SESSIONS_ROOT, filePath, { fs });
  } catch {
    return null;
  }
}

registerTrustedHandler('sessions:listArchived', async () =>
  listArchivedSessions(SESSIONS_ROOT),
);

registerTrustedHandler('sessions:unarchive', async (_event, filePath) =>
  unarchiveSessionFile(SESSIONS_ROOT, filePath),
);

registerTrustedHandler('editors:detect', async () => {
  const editors = await detectEditors();
  return {
    vscode: Boolean(editors.vscode),
    notepadpp: Boolean(editors.notepadpp),
  };
});

registerTrustedHandler(
  'editors:open',
  async (_event, editorKey, filePath) => {
    const sessionPath = await getConfinedSessionPath(filePath);
    if (!sessionPath) {
      return {
        ok: false,
        error: 'Refusing to open a file outside the sessions directory.',
      };
    }

    const editors = await detectEditors();
    if (
      typeof editorKey !== 'string' ||
      !Object.prototype.hasOwnProperty.call(editors, editorKey) ||
      !editors[editorKey]
    ) {
      return {
        ok: false,
        error: `Editor "${String(editorKey)}" is not available.`,
      };
    }

    try {
      const child = spawn(editors[editorKey], [sessionPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', () => {});
      child.unref();
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: `Failed to launch editor: ${error.message}`,
      };
    }
  },
);

registerTrustedHandler(
  'sessions:openInEditor',
  async (_event, filePath) => {
    const sessionPath = await getConfinedSessionPath(filePath);
    if (!sessionPath) {
      return {
        ok: false,
        error: 'Refusing to open a file outside the sessions directory.',
      };
    }

    try {
      const failure = await shell.openPath(sessionPath);
      return failure ? { ok: false, error: failure } : { ok: true };
    } catch (error) {
      return { ok: false, error: `Failed to open file: ${error.message}` };
    }
  },
);

registerTrustedHandler(
  'sessions:showInExplorer',
  async (_event, filePath) => {
    const sessionPath = await getConfinedSessionPath(filePath);
    if (!sessionPath) {
      return {
        ok: false,
        error: 'Refusing to reveal a file outside the sessions directory.',
      };
    }

    try {
      shell.showItemInFolder(sessionPath);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: `Failed to reveal file: ${error.message}` };
    }
  },
);

registerTrustedHandler(
  'sessions:restoreWorktree',
  async (_event, filePath) => {
    const sessionPath = await getConfinedSessionPath(filePath);
    if (!sessionPath) {
      return {
        ok: false,
        error: 'Refusing to act on a file outside the sessions directory.',
      };
    }

    try {
      return await restoreSessionWorktree(sessionPath);
    } catch (error) {
      return {
        ok: false,
        error: `Failed to restore worktree: ${
          error && error.message ? error.message : String(error)
        }`,
      };
    }
  },
);

registerTrustedHandler(
  'sessions:openTranscript',
  async (_event, cwd, cliSessionId) => {
    const transcript = await findTranscriptFor(
      PROJECTS_ROOT,
      cwd,
      cliSessionId,
    );
    if (!transcript) {
      return {
        ok: false,
        error: 'Transcript not found in ~/.claude/projects.',
      };
    }

    try {
      const failure = await shell.openPath(transcript);
      return failure ? { ok: false, error: failure } : { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: `Failed to open transcript: ${error.message}`,
      };
    }
  },
);

registerTrustedHandler(
  'sessions:summarize',
  async (_event, cwd, cliSessionId) => {
    const transcript = await findTranscriptFor(
      PROJECTS_ROOT,
      cwd,
      cliSessionId,
    );
    if (!transcript) {
      return {
        ok: false,
        error: 'Transcript not found in ~/.claude/projects.',
      };
    }

    let body;
    try {
      body = await extractMessagesForSummary(transcript);
    } catch (error) {
      return {
        ok: false,
        error: `Failed to read transcript: ${error.message}`,
      };
    }
    if (!body) {
      return {
        ok: false,
        error: 'Transcript contains no readable user/assistant messages.',
      };
    }

    let summaryDirectory;
    try {
      summaryDirectory = await fs.mkdtemp(
        path.join(app.getPath('temp'), 'claude-code-unarchiver-summary-'),
      );
      return await runClaudeSummary(body, { cwd: summaryDirectory });
    } catch (error) {
      return {
        ok: false,
        error: `Failed to prepare summarization: ${error.message}`,
      };
    } finally {
      if (summaryDirectory) {
        await fs
          .rm(summaryDirectory, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          })
          .catch((error) => {
            console.warn(
              `Failed to remove summarization directory ${summaryDirectory}:`,
              error,
            );
          });
      }
    }
  },
);

app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady()
  .then(async () => {
    Menu.setApplicationMenu(null);
    await createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow().catch((error) => {
          console.error('Failed to recreate application window:', error);
        });
      }
    });
  })
  .catch((error) => {
    console.error('Failed to start Claude Code Unarchiver:', error);
    app.quit();
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
