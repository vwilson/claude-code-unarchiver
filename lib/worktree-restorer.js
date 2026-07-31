'use strict';

const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_STDOUT_BYTES = 64 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_TERMINATION_GRACE_MS = 1_500;
const DEFAULT_FORCE_CLOSE_WAIT_MS = 1_500;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error) {
  return error && typeof error.message === 'string'
    ? error.message
    : String(error);
}

function envValue(env, wantedName) {
  const wanted = wantedName.toLowerCase();
  for (const [key, value] of Object.entries(env || {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function safeGitEnvironment(env = process.env) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    // Ambient GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_*, and related variables can
    // redirect a fixed argv to a different repository or configuration.
    if (!key.toUpperCase().startsWith('GIT_')) result[key] = value;
  }
  return result;
}

function findGitExecutable({
  platform = process.platform,
  env = process.env,
  existsSync = fsSync.existsSync,
} = {}) {
  if (platform !== 'win32') return 'git';

  const candidates = [
    envValue(env, 'PROGRAMFILES') &&
      path.win32.join(envValue(env, 'PROGRAMFILES'), 'Git', 'cmd', 'git.exe'),
    envValue(env, 'PROGRAMFILES(X86)') &&
      path.win32.join(envValue(env, 'PROGRAMFILES(X86)'), 'Git', 'cmd', 'git.exe'),
    envValue(env, 'LOCALAPPDATA') &&
      path.win32.join(
        envValue(env, 'LOCALAPPDATA'),
        'Programs',
        'Git',
        'cmd',
        'git.exe'
      ),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // An unreadable candidate is equivalent to a missing executable.
    }
  }
  return 'git.exe';
}

function terminateProcessTree(
  child,
  {
    platform = process.platform,
    force = false,
    spawnTreeKiller = spawn,
    killProcess = process.kill,
  } = {}
) {
  if (!child) return Promise.resolve(false);

  if (
    platform === 'win32' &&
    Number.isSafeInteger(child.pid) &&
    child.pid > 0
  ) {
    return new Promise((resolve) => {
      let killer;
      try {
        killer = spawnTreeKiller(
          'taskkill.exe',
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        );
      } catch {
        try {
          child.kill();
        } catch {}
        resolve(false);
        return;
      }

      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      killer.once('error', () => {
        try {
          child.kill();
        } catch {}
        finish(false);
      });
      killer.once('close', () => finish(true));
    });
  }

  const signal = force ? 'SIGKILL' : 'SIGTERM';
  if (Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      // POSIX children are detached so the negative PID reaches descendants.
      killProcess(-child.pid, signal);
      return Promise.resolve(true);
    } catch {
      // Fall through to the direct child if no process group exists.
    }
  }

  try {
    return Promise.resolve(child.kill(signal));
  } catch {
    return Promise.resolve(false);
  }
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function runGit(
  args,
  {
    command,
    platform = process.platform,
    env = process.env,
    spawnImpl = spawn,
    terminateImpl = terminateProcessTree,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    terminationGraceMs = DEFAULT_TERMINATION_GRACE_MS,
    forceCloseWaitMs = DEFAULT_FORCE_CLOSE_WAIT_MS,
  } = {}
) {
  if (!Array.isArray(args) || !args.every((item) => typeof item === 'string')) {
    return Promise.resolve({
      code: -1,
      stdout: '',
      stderr: 'Invalid git argument vector.',
    });
  }

  timeoutMs = positiveInteger(timeoutMs, DEFAULT_TIMEOUT_MS);
  maxStdoutBytes = positiveInteger(
    maxStdoutBytes,
    DEFAULT_MAX_STDOUT_BYTES
  );
  maxStderrBytes = positiveInteger(
    maxStderrBytes,
    DEFAULT_MAX_STDERR_BYTES
  );
  terminationGraceMs = nonNegativeInteger(
    terminationGraceMs,
    DEFAULT_TERMINATION_GRACE_MS
  );
  forceCloseWaitMs = nonNegativeInteger(
    forceCloseWaitMs,
    DEFAULT_FORCE_CLOSE_WAIT_MS
  );

  return new Promise((resolve) => {
    let child;
    let timeout = null;
    let escalation = null;
    let forceWait = null;
    let settled = false;
    let closed = false;
    let pendingFailure = null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const clearTimers = () => {
      if (timeout !== null) clearTimeout(timeout);
      if (escalation !== null) clearTimeout(escalation);
      if (forceWait !== null) clearTimeout(forceWait);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    const invokeTermination = (force) => {
      try {
        void Promise.resolve(
          terminateImpl(child, { platform, force })
        ).catch(() => {});
      } catch {
        // Escalation still runs when a custom terminator throws.
      }
    };

    const failAfterTermination = (failure) => {
      if (settled || pendingFailure) return;
      pendingFailure = failure;
      if (timeout !== null) clearTimeout(timeout);
      if (closed) {
        finish(failure);
        return;
      }

      invokeTermination(false);
      escalation = setTimeout(() => {
        if (settled || closed) return;
        invokeTermination(true);
        forceWait = setTimeout(() => {
          if (!settled) finish(failure);
        }, forceCloseWaitMs);
      }, terminationGraceMs);
    };

    const appendBounded = (chunk, streamName) => {
      if (settled || pendingFailure) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const isStdout = streamName === 'stdout';
      const current = isStdout ? stdoutBytes : stderrBytes;
      const limit = isStdout ? maxStdoutBytes : maxStderrBytes;
      if (current + bytes.length > limit) {
        failAfterTermination({
          code: -1,
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
          stderr: `git ${streamName} exceeded the ${limit}-byte limit.`,
          outputLimitExceeded: true,
        });
        return;
      }
      if (isStdout) {
        stdoutBytes += bytes.length;
        stdoutChunks.push(bytes);
      } else {
        stderrBytes += bytes.length;
        stderrChunks.push(bytes);
      }
    };

    try {
      child = spawnImpl(
        command || findGitExecutable({ platform, env }),
        [...args],
        {
          env: safeGitEnvironment(env),
          shell: false,
          windowsHide: true,
          detached: platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
    } catch (error) {
      finish({
        code: -1,
        stdout: '',
        stderr: errorMessage(error),
        errCode: error && error.code,
      });
      return;
    }

    if (!child || !child.stdout || !child.stderr) {
      finish({
        code: -1,
        stdout: '',
        stderr: 'Git did not provide the required output pipes.',
      });
      return;
    }

    child.stdout.on('data', (chunk) => appendBounded(chunk, 'stdout'));
    child.stderr.on('data', (chunk) => appendBounded(chunk, 'stderr'));
    child.stdout.on('error', (error) => {
      failAfterTermination({
        code: -1,
        stdout: '',
        stderr: `Failed to read git stdout: ${errorMessage(error)}`,
      });
    });
    child.stderr.on('error', (error) => {
      failAfterTermination({
        code: -1,
        stdout: '',
        stderr: `Failed to read git stderr: ${errorMessage(error)}`,
      });
    });

    child.once('error', (error) => {
      // A timeout/output failure has already initiated process-tree
      // termination. Preserve it and settle from close or the force-wait
      // deadline instead of letting a secondary process error mask it.
      if (pendingFailure) return;
      finish({
        code: -1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8').trim(),
        stderr: errorMessage(error),
        errCode: error && error.code,
      });
    });
    child.once('close', (code, signal) => {
      closed = true;
      if (pendingFailure) {
        finish(pendingFailure);
        return;
      }
      finish({
        code: Number.isInteger(code) ? code : -1,
        signal: signal || null,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8').trim(),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8').trim(),
      });
    });

    timeout = setTimeout(() => {
      failAfterTermination({
        code: -1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8').trim(),
        stderr: `git timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`,
        timedOut: true,
      });
    }, timeoutMs);
  });
}

function createGitRunner(options = {}) {
  return (args) => runGit(args, options);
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

function isPathInsideOrEqual(rootPath, candidatePath) {
  return path.resolve(rootPath) === path.resolve(candidatePath) ||
    isPathInside(rootPath, candidatePath);
}

function comparablePath(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function findRegisteredWorktree(
  porcelainOutput,
  worktreePath,
  platform = process.platform
) {
  if (typeof porcelainOutput !== 'string') return null;
  const target = comparablePath(worktreePath, platform);
  for (const line of porcelainOutput.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const registered = line.slice('worktree '.length).trim();
    if (registered && comparablePath(registered, platform) === target) {
      return registered;
    }
  }
  return null;
}

async function lstatOrNull(fsOps, filePath) {
  try {
    return await fsOps.lstat(filePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function assertPathChainContained(
  fsOps,
  repoRoot,
  realRepoRoot,
  targetParent
) {
  const relative = path.relative(repoRoot, targetParent);
  if (path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`) || relative === '..') {
    throw new Error('Worktree parent escapes the repository.');
  }

  let current = repoRoot;
  const parts = relative === '' ? [] : relative.split(path.sep);
  for (const part of parts) {
    current = path.join(current, part);
    const entry = await lstatOrNull(fsOps, current);
    if (!entry) break;

    let realCurrent;
    try {
      realCurrent = await fsOps.realpath(current);
    } catch (error) {
      throw new Error(
        `Worktree path contains a dangling or unreadable link at ${current}: ${errorMessage(error)}`
      );
    }
    if (!isPathInsideOrEqual(realRepoRoot, realCurrent)) {
      throw new Error(`Worktree path escapes the repository through ${current}.`);
    }

    let realStat;
    try {
      realStat = await fsOps.stat(realCurrent);
    } catch (error) {
      throw new Error(`Failed to inspect worktree parent ${current}: ${errorMessage(error)}`);
    }
    if (!realStat.isDirectory()) {
      throw new Error(`Worktree parent is not a directory: ${current}`);
    }
  }
}

async function targetExistsMessage(fsOps, worktreePath) {
  const entry = await lstatOrNull(fsOps, worktreePath);
  if (!entry) return null;
  if (entry.isSymbolicLink()) {
    return `A symbolic link or junction already exists at ${worktreePath}; refusing to restore.`;
  }
  if (entry.isDirectory()) {
    const gitEntry = await lstatOrNull(fsOps, path.join(worktreePath, '.git'));
    if (gitEntry) return `The worktree already exists at ${worktreePath}.`;
    return `A folder already exists at ${worktreePath} but isn't a git worktree — it may hold unsaved work. Move or delete it, then restore.`;
  }
  return `A filesystem entry already exists at ${worktreePath}; refusing to restore.`;
}

function gitFailureDetail(result) {
  const source =
    (result && typeof result.stderr === 'string' && result.stderr) ||
    (result && typeof result.stdout === 'string' && result.stdout) ||
    'unknown error';
  return source.trim().split(/\r?\n/, 1)[0].slice(0, 500) || 'unknown error';
}

function validPathField(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function validBranchField(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('-') &&
    !/[\u0000-\u0020\u007f]/.test(value)
  );
}

async function restoreSessionWorktree(
  sessionFilePath,
  {
    fs: fsOps = fs,
    gitRunner,
    logger = console,
    platform = process.platform,
    tempRoot = os.tmpdir(),
  } = {}
) {
  if (
    typeof sessionFilePath !== 'string' ||
    !path.isAbsolute(sessionFilePath) ||
    sessionFilePath.includes('\0')
  ) {
    return { ok: false, error: 'Invalid confined session file path.' };
  }

  const run = typeof gitRunner === 'function'
    ? gitRunner
    : createGitRunner({ platform });

  let parsed;
  try {
    parsed = JSON.parse(await fsOps.readFile(sessionFilePath, 'utf8'));
  } catch (error) {
    return { ok: false, error: `Failed to read session file: ${errorMessage(error)}` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: 'Session JSON must contain an object.' };
  }

  const repoValue = parsed.originCwd;
  const worktreeValue = parsed.cwd;
  const branch =
    typeof parsed.branch === 'string' && parsed.branch.length > 0
      ? parsed.branch
      : parsed.worktreeName;

  if (!validPathField(repoValue) || !validPathField(worktreeValue)) {
    return { ok: false, error: 'This session does not contain valid worktree paths.' };
  }
  if (!path.isAbsolute(repoValue) || !path.isAbsolute(worktreeValue)) {
    return { ok: false, error: 'Worktree and repository paths must be absolute.' };
  }
  if (!validBranchField(branch)) {
    return { ok: false, error: 'Session has no valid recorded branch, so its worktree cannot be recreated.' };
  }

  const repoRoot = path.resolve(repoValue);
  const worktreePath = path.resolve(worktreeValue);
  if (comparablePath(repoRoot, platform) === comparablePath(worktreePath, platform)) {
    return { ok: false, error: 'This session was not run in a git worktree — there is nothing to restore.' };
  }

  const worktreesRoot = path.join(repoRoot, '.claude', 'worktrees');
  if (!isPathInside(worktreesRoot, worktreePath)) {
    return {
      ok: false,
      error: "Session worktree path is not under the repo's .claude/worktrees — refusing to restore.",
    };
  }

  let realRepoRoot;
  try {
    realRepoRoot = await fsOps.realpath(repoRoot);
    const repoStat = await fsOps.stat(realRepoRoot);
    if (!repoStat.isDirectory()) throw new Error('repository root is not a directory');
    await assertPathChainContained(
      fsOps,
      repoRoot,
      realRepoRoot,
      path.dirname(worktreePath)
    );
  } catch (error) {
    return { ok: false, error: `Unsafe or missing repository path: ${errorMessage(error)}` };
  }

  try {
    const existing = await targetExistsMessage(fsOps, worktreePath);
    if (existing) return { ok: false, error: existing };
  } catch (error) {
    return { ok: false, error: `Failed to inspect worktree path: ${errorMessage(error)}` };
  }

  let result = await run(['-C', realRepoRoot, 'rev-parse', '--is-inside-work-tree']);
  if (result && result.errCode === 'ENOENT') {
    return { ok: false, error: 'Git was not found on PATH. Install Git to restore worktrees.' };
  }
  if (!result || result.code !== 0 || result.stdout !== 'true') {
    return { ok: false, error: `Repo root is missing or not a git repository: ${repoRoot}` };
  }

  result = await run(['-C', realRepoRoot, 'rev-parse', '--show-toplevel']);
  if (
    !result ||
    result.code !== 0 ||
    !validPathField(result.stdout) ||
    !path.isAbsolute(result.stdout)
  ) {
    return { ok: false, error: `Failed to resolve the Git repository root: ${gitFailureDetail(result)}` };
  }
  try {
    const reportedRoot = await fsOps.realpath(result.stdout);
    if (
      comparablePath(reportedRoot, platform) !==
      comparablePath(realRepoRoot, platform)
    ) {
      return {
        ok: false,
        error: `Recorded repo root is not the Git repository top level: ${repoRoot}`,
      };
    }
  } catch (error) {
    return { ok: false, error: `Failed to verify the Git repository root: ${errorMessage(error)}` };
  }

  result = await run(['-C', realRepoRoot, 'check-ref-format', '--branch', branch]);
  if (!result || result.code !== 0) {
    return { ok: false, error: `Refusing to restore: unexpected branch name "${branch}".` };
  }

  result = await run([
    '-C',
    realRepoRoot,
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/heads/${branch}`,
  ]);
  if (!result || result.code !== 0) {
    return {
      ok: false,
      error: `Branch "${branch}" no longer exists (likely merged and deleted), so its worktree can't be recreated.`,
    };
  }

  const list = await run(['-C', realRepoRoot, 'worktree', 'list', '--porcelain']);
  if (!list || list.code !== 0) {
    return { ok: false, error: `Failed to inspect registered worktrees: ${gitFailureDetail(list)}` };
  }
  const stale = findRegisteredWorktree(list.stdout, worktreePath, platform);

  let hooksDirectory;
  try {
    hooksDirectory = await fsOps.mkdtemp(path.join(tempRoot, 'ccu-empty-hooks-'));
  } catch (error) {
    return { ok: false, error: `Failed to prepare safe Git configuration: ${errorMessage(error)}` };
  }

  try {
    const mutationPrefix = [
      '-C',
      realRepoRoot,
      '-c',
      `core.hooksPath=${hooksDirectory}`,
    ];

    if (stale) {
      const existing = await targetExistsMessage(fsOps, worktreePath);
      if (existing) return { ok: false, error: existing };

      const remove = await run([
        ...mutationPrefix,
        'worktree',
        'remove',
        '--force',
        '--',
        stale,
      ]);
      if (!remove || remove.code !== 0) {
        return {
          ok: false,
          error: `Failed to remove stale worktree registration: ${gitFailureDetail(remove)}`,
        };
      }
    }

    try {
      await fsOps.mkdir(path.dirname(worktreePath), { recursive: true });
      await assertPathChainContained(
        fsOps,
        repoRoot,
        realRepoRoot,
        path.dirname(worktreePath)
      );
      const realParent = await fsOps.realpath(path.dirname(worktreePath));
      if (!isPathInsideOrEqual(realRepoRoot, realParent)) {
        throw new Error('worktree parent escaped the repository');
      }
    } catch (error) {
      return { ok: false, error: `Failed to prepare worktree directory: ${errorMessage(error)}` };
    }

    const existing = await targetExistsMessage(fsOps, worktreePath);
    if (existing) return { ok: false, error: existing };

    const add = await run([
      ...mutationPrefix,
      'worktree',
      'add',
      worktreePath,
      branch,
    ]);
    if (!add || add.code !== 0) {
      return { ok: false, error: `git worktree add failed: ${gitFailureDetail(add)}` };
    }
    return { ok: true, worktreePath, branch };
  } catch (error) {
    return { ok: false, error: `Failed to restore worktree: ${errorMessage(error)}` };
  } finally {
    await fsOps.rm(hooksDirectory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    }).catch((error) => {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(
          `Failed to remove temporary Git hooks directory ${hooksDirectory}:`,
          error
        );
      }
    });
  }
}

module.exports = {
  DEFAULT_FORCE_CLOSE_WAIT_MS,
  DEFAULT_MAX_STDERR_BYTES,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_TERMINATION_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  createGitRunner,
  findGitExecutable,
  findRegisteredWorktree,
  restoreSessionWorktree,
  runGit,
  safeGitEnvironment,
  terminateProcessTree,
};
