'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const {
  findRegisteredWorktree,
  restoreSessionWorktree,
  runGit,
  safeGitEnvironment,
} = require('../lib/worktree-restorer');

async function tempDirectory(t, prefix = 'ccu-worktree-test-') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 25,
    });
  });
  return directory;
}

async function writeSession(root, value, name = 'local_test.json') {
  const sessionPath = path.join(root, name);
  const contents = typeof value === 'string' ? value : JSON.stringify(value);
  await fs.writeFile(sessionPath, contents, 'utf8');
  return sessionPath;
}

function commandTail(args) {
  let index = 0;
  if (args[index] === '-C') index += 2;
  if (args[index] === '-c') index += 2;
  return args.slice(index);
}

function fakeGit(options = {}) {
  const calls = [];
  const registered = [...(options.registered || [])];
  const removed = [];
  const added = [];

  const runner = async (args) => {
    calls.push([...args]);
    const tail = commandTail(args);

    if (tail[0] === 'rev-parse' && tail[1] === '--is-inside-work-tree') {
      return options.notRepository
        ? { code: 128, stdout: '', stderr: 'not a repository' }
        : { code: 0, stdout: 'true', stderr: '' };
    }
    if (tail[0] === 'rev-parse' && tail[1] === '--show-toplevel') {
      return {
        code: 0,
        stdout: options.topLevel || args[1],
        stderr: '',
      };
    }
    if (tail[0] === 'check-ref-format') {
      return options.invalidBranch
        ? { code: 1, stdout: '', stderr: 'invalid branch' }
        : { code: 0, stdout: tail.at(-1), stderr: '' };
    }
    if (tail[0] === 'rev-parse' && tail[1] === '--verify') {
      return options.branchMissing
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 0, stdout: 'abc123', stderr: '' };
    }
    if (tail[0] === 'worktree' && tail[1] === 'list') {
      if (options.listFailure) {
        return { code: 1, stdout: '', stderr: 'cannot list worktrees' };
      }
      return {
        code: 0,
        stdout: registered.map((item) => `worktree ${item}\nHEAD abc123\n`).join('\n'),
        stderr: '',
      };
    }
    if (tail[0] === 'worktree' && tail[1] === 'remove') {
      if (options.removeFailure) {
        return { code: 1, stdout: '', stderr: 'cannot remove stale entry' };
      }
      const target = tail[4];
      removed.push(target);
      const index = registered.indexOf(target);
      if (index !== -1) registered.splice(index, 1);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (tail[0] === 'worktree' && tail[1] === 'add') {
      if (options.addFailure) {
        return { code: 1, stdout: '', stderr: 'checkout failed\nmore detail' };
      }
      added.push({ path: tail[2], branch: tail[3] });
      registered.push(tail[2]);
      return { code: 0, stdout: 'Preparing worktree', stderr: '' };
    }

    throw new Error(`Unexpected git call: ${JSON.stringify(args)}`);
  };

  return { added, calls, registered, removed, runner };
}

async function validFixture(t, options = {}) {
  const root = await tempDirectory(t);
  const repoRoot = path.join(root, options.repoName || 'repo');
  const worktreePath = path.join(
    repoRoot,
    '.claude',
    'worktrees',
    options.worktreeName || 'feature'
  );
  await fs.mkdir(repoRoot, { recursive: true });
  const sessionPath = await writeSession(root, {
    isArchived: true,
    originCwd: repoRoot,
    cwd: worktreePath,
    branch: options.branch === undefined ? 'feature/test' : options.branch,
  });
  return { repoRoot, root, sessionPath, worktreePath };
}

test('rejects malformed JSON and non-object session roots without invoking git', async (t) => {
  const root = await tempDirectory(t);
  for (const [index, value] of ['{', 'null', '[]', '17'].entries()) {
    const sessionPath = await writeSession(root, value, `local_${index}.json`);
    let calls = 0;
    const result = await restoreSessionWorktree(sessionPath, {
      gitRunner: async () => {
        calls += 1;
        throw new Error('must not run');
      },
      tempRoot: root,
    });
    assert.equal(result.ok, false);
    assert.equal(calls, 0);
  }
});

test('requires absolute paths and confines the target below .claude/worktrees', async (t) => {
  const root = await tempDirectory(t);
  const repoRoot = path.join(root, 'repo');
  await fs.mkdir(repoRoot);
  const cases = [
    { originCwd: 'relative/repo', cwd: 'relative/worktree' },
    { originCwd: repoRoot, cwd: path.join(root, 'outside') },
    { originCwd: repoRoot, cwd: path.join(repoRoot, '.claude', 'worktrees-sibling', 'bad') },
    { originCwd: repoRoot, cwd: path.join(repoRoot, '.claude', 'worktrees', '..', '..', 'bad') },
  ];

  for (const [index, fields] of cases.entries()) {
    const sessionPath = await writeSession(root, {
      ...fields,
      branch: 'feature/test',
    }, `local_path_${index}.json`);
    let calls = 0;
    const result = await restoreSessionWorktree(sessionPath, {
      gitRunner: async () => {
        calls += 1;
      },
      tempRoot: root,
    });
    assert.equal(result.ok, false);
    assert.equal(calls, 0);
  }
});

test('refuses existing directories, files, and dangling target links', async (t) => {
  await t.test('directory with possible unsaved work', async (t) => {
    const fixture = await validFixture(t);
    await fs.mkdir(fixture.worktreePath, { recursive: true });
    const git = fakeGit();
    const result = await restoreSessionWorktree(fixture.sessionPath, {
      gitRunner: git.runner,
      tempRoot: fixture.root,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /may hold unsaved work/i);
    assert.equal(git.calls.length, 0);
  });

  await t.test('ordinary file', async (t) => {
    const fixture = await validFixture(t);
    await fs.mkdir(path.dirname(fixture.worktreePath), { recursive: true });
    await fs.writeFile(fixture.worktreePath, 'do not replace');
    const result = await restoreSessionWorktree(fixture.sessionPath, {
      gitRunner: fakeGit().runner,
      tempRoot: fixture.root,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /filesystem entry already exists/i);
  });

  await t.test('dangling symbolic link or junction', async (t) => {
    const fixture = await validFixture(t);
    await fs.mkdir(path.dirname(fixture.worktreePath), { recursive: true });
    try {
      await fs.symlink(
        path.join(fixture.root, 'missing-target'),
        fixture.worktreePath,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch (error) {
      if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
        t.skip('Creating a test link is not permitted on this system.');
        return;
      }
      throw error;
    }
    const result = await restoreSessionWorktree(fixture.sessionPath, {
      gitRunner: fakeGit().runner,
      tempRoot: fixture.root,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /symbolic link|junction/i);
  });
});

test('rejects a symlink or junction that redirects a worktree parent outside the repo', async (t) => {
  const fixture = await validFixture(t);
  const external = path.join(fixture.root, 'external');
  const claudeDirectory = path.join(fixture.repoRoot, '.claude');
  await fs.mkdir(external);
  await fs.mkdir(claudeDirectory);
  try {
    await fs.symlink(
      external,
      path.join(claudeDirectory, 'worktrees'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      t.skip('Creating a test link is not permitted on this system.');
      return;
    }
    throw error;
  }

  const git = fakeGit();
  const result = await restoreSessionWorktree(fixture.sessionPath, {
    gitRunner: git.runner,
    tempRoot: fixture.root,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /escapes the repository/i);
  assert.equal(git.calls.length, 0);
});

test('rejects missing and invalid branch refs before mutation', async (t) => {
  await t.test('missing field', async (t) => {
    const fixture = await validFixture(t, { branch: null });
    const git = fakeGit();
    const result = await restoreSessionWorktree(fixture.sessionPath, {
      gitRunner: git.runner,
      tempRoot: fixture.root,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /no valid recorded branch/i);
    assert.equal(git.calls.length, 0);
  });

  await t.test('git rejects malformed ref', async (t) => {
    const fixture = await validFixture(t, { branch: 'feature..bad' });
    const git = fakeGit({ invalidBranch: true });
    const result = await restoreSessionWorktree(fixture.sessionPath, {
      gitRunner: git.runner,
      tempRoot: fixture.root,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /unexpected branch name/i);
    assert.equal(git.calls.some((args) => commandTail(args)[0] === 'worktree'), false);
  });

  await t.test('local branch was deleted', async (t) => {
    const fixture = await validFixture(t);
    const git = fakeGit({ branchMissing: true });
    const result = await restoreSessionWorktree(fixture.sessionPath, {
      gitRunner: git.runner,
      tempRoot: fixture.root,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /no longer exists/i);
    assert.equal(git.calls.some((args) => commandTail(args)[0] === 'worktree'), false);
  });
});

test('accepts the normalized worktreeName fallback when branch is absent', async (t) => {
  const fixture = await validFixture(t, { branch: null });
  await fs.writeFile(fixture.sessionPath, JSON.stringify({
    originCwd: fixture.repoRoot,
    cwd: fixture.worktreePath,
    worktreeName: 'fallback/branch',
  }));
  const git = fakeGit();
  const result = await restoreSessionWorktree(fixture.sessionPath, {
    gitRunner: git.runner,
    tempRoot: fixture.root,
  });

  assert.equal(result.ok, true);
  assert.equal(result.branch, 'fallback/branch');
  assert.equal(git.added[0].branch, 'fallback/branch');
});

test('rejects a recorded repo subdirectory rather than accepting any work tree directory', async (t) => {
  const fixture = await validFixture(t);
  const actualTopLevel = path.join(fixture.root, 'actual-top-level');
  await fs.mkdir(actualTopLevel);
  const git = fakeGit({ topLevel: actualTopLevel });
  const result = await restoreSessionWorktree(fixture.sessionPath, {
    gitRunner: git.runner,
    tempRoot: fixture.root,
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /not the Git repository top level/i);
  assert.equal(git.calls.some((args) => commandTail(args)[0] === 'worktree'), false);
});

test('removes only the exact stale registration and preserves unrelated worktrees', async (t) => {
  const fixture = await validFixture(t);
  const unrelated = path.join(fixture.repoRoot, '.claude', 'worktrees', 'unrelated');
  const git = fakeGit({ registered: [fixture.worktreePath, unrelated] });

  const result = await restoreSessionWorktree(fixture.sessionPath, {
    gitRunner: git.runner,
    tempRoot: fixture.root,
  });

  assert.deepEqual(result, {
    ok: true,
    worktreePath: fixture.worktreePath,
    branch: 'feature/test',
  });
  assert.deepEqual(git.removed, [fixture.worktreePath]);
  assert.deepEqual(git.registered, [unrelated, fixture.worktreePath]);
  assert.deepEqual(git.added, [
    { path: fixture.worktreePath, branch: 'feature/test' },
  ]);
  assert.equal(git.calls.some((args) => args.includes('prune')), false);

  const mutations = git.calls.filter((args) => {
    const tail = commandTail(args);
    return tail[0] === 'worktree' && (tail[1] === 'remove' || tail[1] === 'add');
  });
  assert.equal(mutations.length, 2);
  for (const args of mutations) {
    const configIndex = args.indexOf('-c');
    assert.notEqual(configIndex, -1);
    assert.match(args[configIndex + 1], /^core\.hooksPath=/);
  }
});

test('handles repository and worktree paths containing spaces as argv entries', async (t) => {
  const fixture = await validFixture(t, {
    repoName: 'repo with spaces',
    worktreeName: 'worktree with spaces',
  });
  const git = fakeGit({ registered: [fixture.worktreePath] });
  const result = await restoreSessionWorktree(fixture.sessionPath, {
    gitRunner: git.runner,
    tempRoot: fixture.root,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(git.removed, [fixture.worktreePath]);
  assert.equal(git.added[0].path, fixture.worktreePath);
  assert.equal(git.calls.some((args) => args.join(' ').includes('worktree prune')), false);
});

test('surfaces targeted removal failure and does not add the worktree', async (t) => {
  const fixture = await validFixture(t);
  const git = fakeGit({ registered: [fixture.worktreePath], removeFailure: true });
  const result = await restoreSessionWorktree(fixture.sessionPath, {
    gitRunner: git.runner,
    tempRoot: fixture.root,
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /remove stale worktree registration/i);
  assert.equal(git.added.length, 0);
  assert.equal(git.calls.some((args) => args.includes('prune')), false);
});

test('findRegisteredWorktree matches exact paths and leaves sibling prefixes alone', () => {
  const target = path.resolve('repo', '.claude', 'worktrees', 'one');
  const sibling = `${target}-other`;
  const output = `worktree ${sibling}\n\nworktree ${target}\n`;
  assert.equal(findRegisteredWorktree(output, target), target);
  assert.equal(findRegisteredWorktree(`worktree ${sibling}\n`, target), null);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

test('runGit bounds output and terminates before settling', async () => {
  const child = fakeChild();
  const terminationCalls = [];
  const promise = runGit(['status'], {
    spawnImpl: () => child,
    maxStdoutBytes: 16,
    terminationGraceMs: 50,
    forceCloseWaitMs: 50,
    terminateImpl: (_child, context) => {
      terminationCalls.push(context.force);
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    },
  });
  child.stdout.write('x'.repeat(17));

  const result = await promise;
  assert.equal(result.code, -1);
  assert.equal(result.outputLimitExceeded, true);
  assert.match(result.stderr, /16-byte limit/);
  assert.deepEqual(terminationCalls, [false]);
});

test('runGit timeout escalates and eventually settles if the child never closes', async () => {
  const child = fakeChild();
  const terminationCalls = [];
  const started = Date.now();
  const result = await runGit(['status'], {
    spawnImpl: () => child,
    timeoutMs: 10,
    terminationGraceMs: 10,
    forceCloseWaitMs: 10,
    terminateImpl: (_child, context) => {
      terminationCalls.push(context.force);
      return true;
    },
  });

  assert.equal(result.code, -1);
  assert.equal(result.timedOut, true);
  assert.match(result.stderr, /timed out/i);
  assert.deepEqual(terminationCalls, [false, true]);
  assert.ok(Date.now() - started >= 20);
});

test('safeGitEnvironment strips ambient git redirection variables', () => {
  assert.deepEqual(
    safeGitEnvironment({
      PATH: 'example',
      GIT_DIR: 'attacker-controlled',
      git_work_tree: 'elsewhere',
      GIT_CONFIG_COUNT: '1',
    }),
    { PATH: 'example' }
  );
});
