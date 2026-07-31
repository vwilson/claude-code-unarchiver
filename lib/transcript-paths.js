'use strict';

const path = require('node:path');
const defaultFsPromises = require('node:fs/promises');

// Claude Code session IDs observed in Claude Desktop session records are
// canonical lowercase UUID v4 values.
const CLI_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isValidCliSessionId(value) {
  return typeof value === 'string' && CLI_SESSION_ID_RE.test(value);
}

function encodeProjectDirectory(cwd) {
  if (typeof cwd !== 'string') return null;
  return cwd.replace(/[:\\/.]/g, '-');
}

function isPathInside(resolvedRoot, resolvedCandidate, pathApi = path) {
  if (
    typeof resolvedRoot !== 'string' ||
    !resolvedRoot ||
    typeof resolvedCandidate !== 'string' ||
    !resolvedCandidate
  ) {
    return false;
  }

  try {
    const relative = pathApi.relative(resolvedRoot, resolvedCandidate);
    return (
      relative !== '' &&
      relative !== '..' &&
      !relative.startsWith(`..${pathApi.sep}`) &&
      !pathApi.isAbsolute(relative)
    );
  } catch {
    return false;
  }
}

async function resolveTranscriptCandidate(
  resolvedRoot,
  candidatePath,
  { fsPromises = defaultFsPromises, pathApi = path } = {},
) {
  if (typeof candidatePath !== 'string' || !candidatePath) return null;

  try {
    const resolvedCandidate = await fsPromises.realpath(candidatePath);
    if (!isPathInside(resolvedRoot, resolvedCandidate, pathApi)) return null;

    const stats = await fsPromises.stat(resolvedCandidate);
    return stats.isFile() ? resolvedCandidate : null;
  } catch {
    return null;
  }
}

async function findTranscriptFor(
  projectsRoot,
  cwd,
  cliSessionId,
  { fsPromises = defaultFsPromises, pathApi = path } = {},
) {
  // Validate before touching the filesystem or interpolating the identifier.
  if (!isValidCliSessionId(cliSessionId)) return null;
  if (typeof projectsRoot !== 'string' || !projectsRoot) return null;

  let resolvedRoot;
  try {
    resolvedRoot = await fsPromises.realpath(projectsRoot);
  } catch {
    return null;
  }

  if (typeof cwd === 'string' && cwd) {
    const encoded = encodeProjectDirectory(cwd);
    const direct = pathApi.join(resolvedRoot, encoded, `${cliSessionId}.jsonl`);
    const resolvedDirect = await resolveTranscriptCandidate(resolvedRoot, direct, {
      fsPromises,
      pathApi,
    });
    if (resolvedDirect) return resolvedDirect;
  }

  let projectDirectories;
  try {
    projectDirectories = await fsPromises.readdir(resolvedRoot, {
      withFileTypes: true,
    });
  } catch {
    return null;
  }

  for (const directory of projectDirectories) {
    if (
      !directory ||
      typeof directory.name !== 'string' ||
      typeof directory.isDirectory !== 'function' ||
      !directory.isDirectory()
    ) {
      continue;
    }

    const candidate = pathApi.join(
      resolvedRoot,
      directory.name,
      `${cliSessionId}.jsonl`,
    );
    const resolvedCandidate = await resolveTranscriptCandidate(
      resolvedRoot,
      candidate,
      { fsPromises, pathApi },
    );
    if (resolvedCandidate) return resolvedCandidate;
  }

  return null;
}

module.exports = {
  CLI_SESSION_ID_RE,
  encodeProjectDirectory,
  findTranscriptFor,
  isPathInside,
  isValidCliSessionId,
  resolveTranscriptCandidate,
};
