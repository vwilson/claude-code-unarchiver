'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { isValidCliSessionId } = require('./transcript-paths');

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value, fallback = '') {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function pathString(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
    ? value
    : '';
}

function leafIdentifier(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (/[/\\\u0000-\u001f\u007f]/.test(value)) return null;
  if (value === '.' || value === '..') return null;
  return value;
}

function isSessionFileName(value) {
  return (
    typeof value === 'string' &&
    /^local_[A-Za-z0-9._-]+\.json$/.test(value)
  );
}

function normalizeTimestamp(value) {
  let timestamp;

  if (typeof value === 'number') {
    timestamp = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim();
    timestamp = /^-?(?:\d+|\d*\.\d+)$/.test(text) ? Number(text) : Date.parse(text);
  } else {
    return 0;
  }

  if (!Number.isFinite(timestamp)) return 0;
  return Number.isFinite(new Date(timestamp).getTime()) ? timestamp : 0;
}

function normalizePrNumber(value) {
  let number = value;
  if (typeof number === 'string' && /^[1-9]\d*$/.test(number.trim())) {
    number = Number(number.trim());
  }
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizeHttpUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const candidate = value.trim();
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function normalizeArchivedSession(parsed, context) {
  if (!isRecord(parsed) || parsed.isArchived !== true || !isRecord(context)) {
    return null;
  }

  const filePath = pathString(context.filePath);
  const fallbackSessionId = leafIdentifier(context.fallbackSessionId);
  if (!filePath || !fallbackSessionId) return null;

  const originCwd = pathString(parsed.originCwd);
  const cwd = pathString(parsed.cwd) || originCwd;
  const projectDir = originCwd || cwd;
  const createdAt = normalizeTimestamp(parsed.createdAt);
  const lastActivityAt = normalizeTimestamp(parsed.lastActivityAt) || createdAt;

  return {
    filePath,
    sessionId: leafIdentifier(parsed.sessionId) || fallbackSessionId,
    cliSessionId: isValidCliSessionId(parsed.cliSessionId)
      ? parsed.cliSessionId
      : null,
    title: nonEmptyString(parsed.title, '(untitled)'),
    cwd,
    projectDir,
    projectName: projectDir ? path.basename(projectDir) : '',
    branch:
      nonEmptyString(parsed.branch) ||
      nonEmptyString(parsed.worktreeName),
    lastActivityAt,
    createdAt,
    prNumber: normalizePrNumber(parsed.prNumber),
    prRepository:
      typeof parsed.prRepository === 'string' && parsed.prRepository.length > 0
        ? parsed.prRepository
        : null,
    prUrl: normalizeHttpUrl(parsed.prUrl),
  };
}

function isPathInside(rootPath, candidatePath) {
  const relative = path.relative(rootPath, candidatePath);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function errorText(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

async function listArchivedSessions(sessionsRoot, options = {}) {
  const fsOps = options.fs || fsp;
  if (typeof sessionsRoot !== 'string' || sessionsRoot.length === 0) {
    return { ok: false, error: 'Invalid sessions directory.' };
  }

  const root = path.resolve(sessionsRoot);
  let realRoot;
  try {
    realRoot = await fsOps.realpath(root);
  } catch (error) {
    const message =
      error && error.code === 'ENOENT'
        ? `Sessions directory not found at ${root}.`
        : `Failed to resolve sessions directory: ${errorText(error)}`;
    return { ok: false, error: message };
  }

  let entries;
  try {
    entries = await fsOps.readdir(root, { recursive: true, withFileTypes: true });
  } catch (error) {
    return {
      ok: false,
      error: `Failed to read sessions directory: ${errorText(error)}`,
    };
  }

  const rows = [];
  for (const entry of entries) {
    try {
      if (!entry.isFile() || !isSessionFileName(entry.name)) continue;

      const parentDir =
        (typeof entry.parentPath === 'string' && entry.parentPath) ||
        (typeof entry.path === 'string' && entry.path) ||
        root;
      const filePath = path.resolve(parentDir, entry.name);
      if (!isPathInside(root, filePath)) continue;

      const realFilePath = await fsOps.realpath(filePath);
      if (!isPathInside(realRoot, realFilePath)) continue;

      const raw = await fsOps.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const row = normalizeArchivedSession(parsed, {
        filePath,
        fallbackSessionId: entry.name.slice(0, -'.json'.length),
      });
      if (row) rows.push(row);
    } catch {
      // A single unreadable or malformed session must not reject the scan.
    }
  }

  rows.sort((left, right) => right.lastActivityAt - left.lastActivityAt);
  return { ok: true, rows, root };
}

function detectJsonFormat(original) {
  const firstNewline = original.match(/\r\n|\n/);
  const trailingMatch = original.match(/(\r\n|\n)$/);
  const withoutTrailing = trailingMatch
    ? original.slice(0, -trailingMatch[1].length)
    : original;

  let indent = 0;
  if (/[\r\n]/.test(withoutTrailing)) {
    const indentMatch = withoutTrailing.match(/(?:^|\r\n|\n)([ \t]+)"/);
    indent = indentMatch ? indentMatch[1] : 2;
  }

  return {
    indent,
    eol: firstNewline && firstNewline[0] === '\r\n' ? '\r\n' : '\n',
    trailingNewline: Boolean(trailingMatch),
  };
}

function serializeJsonWithFormat(parsed, format) {
  let body = JSON.stringify(parsed, null, format.indent);
  if (format.eol === '\r\n') {
    body = body.replace(/\n/g, '\r\n');
  }
  if (format.trailingNewline) {
    body += format.eol;
  }
  return body;
}

async function resolveConfinedSessionPath(sessionsRoot, filePath, options = {}) {
  const fsOps = options.fs || fsp;
  if (
    typeof sessionsRoot !== 'string' ||
    sessionsRoot.length === 0 ||
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    filePath.includes('\0')
  ) {
    throw new Error('Invalid file path.');
  }

  const root = path.resolve(sessionsRoot);
  const target = path.resolve(filePath);
  if (!isPathInside(root, target)) {
    throw new Error('Refusing to write outside the Claude sessions directory.');
  }

  const base = path.basename(target);
  if (!isSessionFileName(base)) {
    throw new Error('Refusing to write to a file that is not a Claude session JSON.');
  }

  const [realRoot, targetStat, realTarget] = await Promise.all([
    fsOps.realpath(root),
    fsOps.lstat(target),
    fsOps.realpath(target),
  ]);

  if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
    throw new Error('Refusing to write to a session path that is not a regular file.');
  }
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error('Refusing to write outside the real Claude sessions directory.');
  }

  // Operate on the verified physical path. This prevents a later change to an
  // intermediate directory link from redirecting the temporary write.
  return realTarget;
}

function isRetryableRenameError(error) {
  return Boolean(error && RETRYABLE_RENAME_CODES.has(error.code));
}

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function unarchiveSessionFile(sessionsRoot, filePath, options = {}) {
  const fsOps = options.fs || fsp;
  const platform = options.platform || process.platform;
  const wait = options.sleep || sleep;
  const retryDelayMs =
    Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
      ? options.retryDelayMs
      : 150;
  const randomBytes = options.randomBytes || crypto.randomBytes;

  let target;
  try {
    target = await resolveConfinedSessionPath(sessionsRoot, filePath, { fs: fsOps });
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }

  try {
    await fsOps.access(target, fs.constants.W_OK);
  } catch {
    return { ok: false, error: 'File is not writable.' };
  }

  let original;
  let originalStat;
  let sourceHandle;
  try {
    sourceHandle = await fsOps.open(target, 'r');
    originalStat = await sourceHandle.stat();
    original = await sourceHandle.readFile('utf8');
  } catch (error) {
    return { ok: false, error: `Failed to read file: ${errorText(error)}` };
  } finally {
    if (sourceHandle) {
      await sourceHandle.close().catch(() => {});
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(original);
  } catch (error) {
    return { ok: false, error: `File is not valid JSON: ${errorText(error)}` };
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: 'Session JSON must contain an object.' };
  }
  if (parsed.isArchived === false) {
    return { ok: true, alreadyUnarchived: true };
  }
  if (parsed.isArchived !== true) {
    return { ok: false, error: 'Session JSON does not contain a boolean isArchived field.' };
  }

  parsed.isArchived = false;
  const format = detectJsonFormat(original);
  const body = serializeJsonWithFormat(parsed, format);
  const mode = originalStat.mode & 0o7777;
  const suffix = randomBytes(6).toString('hex');
  const tmpPath = `${target}.tmp.${process.pid}.${suffix}`;

  try {
    try {
      await fsOps.writeFile(tmpPath, body, {
        encoding: 'utf8',
        flag: 'wx',
        mode,
      });
      if (
        platform !== 'win32' &&
        typeof fsOps.chown === 'function' &&
        Number.isSafeInteger(originalStat.uid) &&
        Number.isSafeInteger(originalStat.gid)
      ) {
        await fsOps.chown(tmpPath, originalStat.uid, originalStat.gid);
      }
      // Creation mode is affected by umask, so apply the exact original mode
      // after ownership and before exposing the replacement at the destination.
      await fsOps.chmod(tmpPath, mode);
    } catch (error) {
      return { ok: false, error: `Failed to prepare replacement: ${errorText(error)}` };
    }

    try {
      try {
        await fsOps.rename(tmpPath, target);
      } catch (error) {
        if (!isRetryableRenameError(error)) throw error;
        await wait(retryDelayMs);
        await fsOps.rename(tmpPath, target);
      }
    } catch (error) {
      const message = isRetryableRenameError(error)
        ? 'File is locked. Close any open Claude Desktop windows showing this session and try again.'
        : `Failed to replace file: ${errorText(error)}`;
      return { ok: false, error: message };
    }

    return { ok: true };
  } finally {
    await fsOps.unlink(tmpPath).catch(() => {});
  }
}

module.exports = {
  detectJsonFormat,
  isPathInside,
  isRecord,
  listArchivedSessions,
  normalizeArchivedSession,
  normalizeHttpUrl,
  normalizePrNumber,
  normalizeTimestamp,
  resolveConfinedSessionPath,
  serializeJsonWithFormat,
  unarchiveSessionFile,
};
