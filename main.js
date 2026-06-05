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

// app.getPath('appData') resolves to %APPDATA% on Windows, ~/Library/Application Support on macOS, ~/.config on Linux. Subpath verified on Windows only — macOS/Linux are inferred.
const SESSIONS_ROOT = path.join(app.getPath('appData'), 'Claude', 'claude-code-sessions');
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');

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
    // For worktree sessions cwd is the worktree dir, but originCwd is the repo root.
    // Show the repo root as the project; keep cwd for transcript lookup.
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
  }

  rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return { ok: true, rows, root: SESSIONS_ROOT };
});

ipcMain.handle('sessions:unarchive', async (_event, filePath) => {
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

// ------------------------- helpers -------------------------

function withinSessionsRoot(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const normalized = path.resolve(filePath);
  const root = path.resolve(SESSIONS_ROOT);
  return normalized.startsWith(root + path.sep) ? normalized : null;
}

async function findTranscriptFor(cwd, cliSessionId) {
  if (!cliSessionId) return null;

  if (cwd) {
    // Claude Code's project-dir encoding replaces : \ / . all with -.
    const encoded = cwd.replace(/[:\\/.]/g, '-');
    const direct = path.join(PROJECTS_ROOT, encoded, `${cliSessionId}.jsonl`);
    try {
      await fsp.access(direct);
      return direct;
    } catch {}
  }

  // Fallback: cliSessionId is a UUID and globally unique, so scan project dirs.
  try {
    const dirs = await fsp.readdir(PROJECTS_ROOT, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const candidate = path.join(PROJECTS_ROOT, dir.name, `${cliSessionId}.jsonl`);
      try {
        await fsp.access(candidate);
        return candidate;
      } catch {}
    }
  } catch {}

  return null;
}

async function extractMessagesForSummary(transcriptPath, maxBytes = 200_000) {
  const raw = await fsp.readFile(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const out = [];

  for (const line of lines) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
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
    combined =
      combined.slice(0, head) +
      '\n\n[... transcript truncated ...]\n\n' +
      combined.slice(-tail);
  }
  return combined;
}

async function fileExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

let detectedEditorsCache = null;

async function detectEditors() {
  if (detectedEditorsCache) return detectedEditorsCache;
  const result = { vscode: null, notepadpp: null };
  if (process.platform === 'win32') {
    const vscodeCandidates = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft VS Code', 'Code.exe'),
      process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft VS Code', 'Code.exe'),
    ].filter(Boolean);
    for (const p of vscodeCandidates) {
      if (await fileExists(p)) { result.vscode = p; break; }
    }
    const nppCandidates = [
      process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Notepad++', 'notepad++.exe'),
      process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Notepad++', 'notepad++.exe'),
    ].filter(Boolean);
    for (const p of nppCandidates) {
      if (await fileExists(p)) { result.notepadpp = p; break; }
    }
  }
  detectedEditorsCache = result;
  return result;
}

function spawnClaudePrint(prompt) {
  if (process.platform === 'win32') {
    // Manually construct the command line to avoid Node's shell-arg quoting quirks on Windows.
    // cmd.exe quoting: wrap in "..." and double up internal " characters.
    const escaped = prompt.replace(/"/g, '""');
    return spawn('cmd.exe', ['/d', '/s', '/c', `claude -p "${escaped}"`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  return spawn('claude', ['-p', prompt], { stdio: ['pipe', 'pipe', 'pipe'] });
}

let gitCmdCache = null;

// Resolve the git executable. On Windows we prefer a known install path; the '.exe'
// fallback lets CreateProcess find it on PATH without going through a shell.
function gitCommand() {
  if (gitCmdCache) return gitCmdCache;
  if (process.platform !== 'win32') return (gitCmdCache = 'git');
  const candidates = [
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Git', 'cmd', 'git.exe'),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Git', 'cmd', 'git.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return (gitCmdCache = p);
  }
  return (gitCmdCache = 'git.exe');
}

// Run git with an explicit argv (never a shell string) so paths and refs can't be
// reinterpreted as options or shell metacharacters. Resolves instead of rejecting.
function runGit(args, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(gitCommand(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message || String(err), errCode: err && err.code });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ code: -1, stdout: stdout.trim(), stderr: 'git timed out.', timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) =>
      finish({ code: -1, stdout: stdout.trim(), stderr: (stderr || err.message).trim(), errCode: err && err.code })
    );
    child.on('close', (code) => finish({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

// Return the exact path string git has registered for a worktree at `worktreePath`, or null.
// Matching is by resolved path (case-insensitive on Windows) so separator/casing differences
// between the session JSON and git's record don't matter.
async function findRegisteredWorktree(repoRoot, worktreePath) {
  const list = await runGit(['-C', repoRoot, 'worktree', 'list', '--porcelain']);
  if (list.code !== 0) return null;
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const target = norm(worktreePath);
  for (const line of list.stdout.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    if (wt && norm(wt) === target) return wt;
  }
  return null;
}

// ------------------------- additional IPC -------------------------

ipcMain.handle('editors:detect', async () => {
  const editors = await detectEditors();
  return { vscode: !!editors.vscode, notepadpp: !!editors.notepadpp };
});

ipcMain.handle('editors:open', async (_event, editorKey, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) {
    return { ok: false, error: 'Refusing to open a file outside the sessions directory.' };
  }
  const editors = await detectEditors();
  const editorPath = editors[editorKey];
  if (!editorPath) {
    return { ok: false, error: `Editor "${editorKey}" not available.` };
  }
  try {
    const child = spawn(editorPath, [normalized], { detached: true, stdio: 'ignore' });
    child.on('error', () => {}); // swallow async ENOENT after unref
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Failed to launch editor: ${err.message}` };
  }
});

ipcMain.handle('sessions:openInEditor', async (_event, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) {
    return { ok: false, error: 'Refusing to open a file outside the sessions directory.' };
  }
  const failure = await shell.openPath(normalized);
  if (failure) return { ok: false, error: failure };
  return { ok: true };
});

ipcMain.handle('sessions:showInExplorer', async (_event, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) {
    return { ok: false, error: 'Refusing to reveal a file outside the sessions directory.' };
  }
  shell.showItemInFolder(normalized);
  return { ok: true };
});

// Recreate a session's git worktree that was pruned when the session was archived.
// Deliberately conservative: only the safe case (worktree dir missing + branch still
// present) proceeds; orphaned/populated dirs and deleted branches are refused with an
// explanation so we never clobber unsaved work. Paths and the branch come from the
// confined session JSON itself, not from the renderer.
ipcMain.handle('sessions:restoreWorktree', async (_event, filePath) => {
  const normalized = withinSessionsRoot(filePath);
  if (!normalized) {
    return { ok: false, error: 'Refusing to act on a file outside the sessions directory.' };
  }
  const base = path.basename(normalized);
  if (!base.startsWith('local_') || !base.endsWith('.json')) {
    return { ok: false, error: 'Not a Claude session JSON.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(normalized, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Failed to read session file: ${err.message}` };
  }

  const worktreePath = typeof parsed.cwd === 'string' ? parsed.cwd : '';
  const repoRoot = typeof parsed.originCwd === 'string' ? parsed.originCwd : '';
  const branch = typeof parsed.branch === 'string' ? parsed.branch : '';

  if (!repoRoot || !worktreePath || path.resolve(repoRoot) === path.resolve(worktreePath)) {
    return { ok: false, error: 'This session was not run in a git worktree — there is nothing to restore.' };
  }
  if (!branch) {
    return { ok: false, error: 'Session has no recorded branch, so its worktree cannot be recreated.' };
  }
  // The branch is passed to git as an argument; keep it to a plain ref so it can't be
  // read as an option (leading '-') or carry shell/glob metacharacters.
  if (branch.startsWith('-') || /[\s~^:?*[\]\\\x00-\x1f]/.test(branch)) {
    return { ok: false, error: `Refusing to restore: unexpected branch name "${branch}".` };
  }
  // Only ever recreate worktrees in their canonical location under the repo, so a malformed
  // session file can't point the checkout at an arbitrary directory.
  const wtRoot = path.join(path.resolve(repoRoot), '.claude', 'worktrees');
  if (!path.resolve(worktreePath).startsWith(wtRoot + path.sep)) {
    return { ok: false, error: "Session worktree path is not under the repo's .claude/worktrees — refusing to restore." };
  }

  if (fs.existsSync(worktreePath)) {
    if (fs.existsSync(path.join(worktreePath, '.git'))) {
      return { ok: false, error: `The worktree already exists at ${worktreePath}.` };
    }
    return {
      ok: false,
      error: `A folder already exists at ${worktreePath} but isn't a git worktree — it may hold unsaved work. Move or delete it, then restore.`,
    };
  }

  const inside = await runGit(['-C', repoRoot, 'rev-parse', '--is-inside-work-tree']);
  if (inside.errCode === 'ENOENT') {
    return { ok: false, error: 'Git was not found on PATH. Install Git to restore worktrees.' };
  }
  if (inside.code !== 0 || inside.stdout !== 'true') {
    return { ok: false, error: `Repo root is missing or not a git repository: ${repoRoot}` };
  }

  const branchOk = await runGit(['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (branchOk.code !== 0) {
    return {
      ok: false,
      error: `Branch "${branch}" no longer exists (likely merged and deleted), so its worktree can't be recreated.`,
    };
  }

  // If this exact worktree still has a stale admin entry (its dir is gone), remove just that one
  // before recreating. Deliberately NOT 'git worktree prune', which is repo-wide and would also
  // drop unrelated prunable worktrees (e.g. one on a temporarily missing drive). The dir is known
  // absent here (checked above), so removing its entry is safe and never touches files.
  const stale = await findRegisteredWorktree(repoRoot, worktreePath);
  if (stale) {
    await runGit(['-C', repoRoot, 'worktree', 'remove', '--force', stale]);
  }
  try {
    await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
  } catch {}
  const add = await runGit(['-C', repoRoot, 'worktree', 'add', worktreePath, branch]);
  if (add.code !== 0) {
    const detail = (add.stderr || add.stdout || 'unknown error').split(/\r?\n/)[0];
    return { ok: false, error: `git worktree add failed: ${detail}` };
  }
  return { ok: true, worktreePath, branch };
});

ipcMain.handle('sessions:openTranscript', async (_event, cwd, cliSessionId) => {
  const transcript = await findTranscriptFor(cwd, cliSessionId);
  if (!transcript) {
    return { ok: false, error: 'Transcript not found in ~/.claude/projects.' };
  }
  const failure = await shell.openPath(transcript);
  if (failure) return { ok: false, error: failure };
  return { ok: true };
});

ipcMain.handle('sessions:summarize', async (_event, cwd, cliSessionId) => {
  const transcript = await findTranscriptFor(cwd, cliSessionId);
  if (!transcript) {
    return { ok: false, error: 'Transcript not found in ~/.claude/projects.' };
  }

  let body;
  try {
    body = await extractMessagesForSummary(transcript);
  } catch (err) {
    return { ok: false, error: `Failed to read transcript: ${err.message}` };
  }
  if (!body) {
    return { ok: false, error: 'Transcript contains no readable user/assistant messages.' };
  }

  const prompt =
    'Briefly summarize this Claude Code session in 3-5 sentences. Focus on the user goal, what was actually changed or done, and the outcome. Be direct and concrete; do not pad or hedge.';

  return await new Promise((resolve) => {
    let child;
    try {
      child = spawnClaudePrint(prompt);
    } catch (err) {
      resolve({ ok: false, error: `Failed to launch claude CLI: ${err.message}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let resolved = false;

    const finish = (result) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
      finish({ ok: false, error: 'Summarization timed out after 2 minutes.' });
    }, 120_000);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('error', (err) => {
      const isENOENT = err && err.code === 'ENOENT';
      finish({
        ok: false,
        error: isENOENT
          ? 'claude CLI not found on PATH. Install Claude Code or check that `claude` works in a regular terminal.'
          : `Failed to launch claude CLI: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (timedOut) return;
      if (code !== 0) {
        const tail = stderr.trim().slice(-500);
        finish({
          ok: false,
          error: tail
            ? `claude CLI exited with code ${code}: ${tail}`
            : `claude CLI exited with code ${code}.`,
        });
        return;
      }
      const summary = stdout.trim();
      if (!summary) {
        finish({ ok: false, error: 'claude CLI returned an empty summary.' });
        return;
      }
      finish({ ok: true, summary });
    });

    try {
      child.stdin.write(body);
      child.stdin.end();
    } catch {
      // Ignore — the error/close handlers will surface the real failure.
    }
  });
});
