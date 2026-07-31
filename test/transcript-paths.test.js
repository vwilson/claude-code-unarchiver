'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  encodeProjectDirectory,
  findTranscriptFor,
  isPathInside,
  isValidCliSessionId,
} = require('../lib/transcript-paths');

const VALID_ID = '550e8400-e29b-41d4-a716-446655440000';

async function createFixtureRoot(t) {
  const fixtureRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'claude-unarchiver-transcripts-'),
  );
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  return fixtureRoot;
}

async function createSymlinkOrSkip(t, target, linkPath, type) {
  try {
    await fs.symlink(target, linkPath, type);
    return true;
  } catch (error) {
    if (
      error &&
      ['EACCES', 'EPERM', 'ENOSYS', 'UNKNOWN'].includes(error.code)
    ) {
      t.skip(`Symbolic links are unavailable: ${error.code}`);
      return false;
    }
    throw error;
  }
}

test('validates only canonical lowercase UUID v4 session IDs', () => {
  assert.equal(isValidCliSessionId(VALID_ID), true);

  const invalidValues = [
    null,
    undefined,
    42,
    '',
    VALID_ID.toUpperCase(),
    '550e8400-e29b-11d4-a716-446655440000',
    '550e8400-e29b-41d4-7716-446655440000',
    `${VALID_ID}.jsonl`,
    '..',
    `../${VALID_ID}`,
    `..\\${VALID_ID}`,
    `/tmp/${VALID_ID}`,
    `C:\\secrets\\${VALID_ID}`,
    `C:${VALID_ID}`,
    `\\\\server\\share\\${VALID_ID}`,
    `%2f${VALID_ID}`,
    `${VALID_ID}:secret`,
    `${VALID_ID}\0`,
  ];

  for (const value of invalidValues) {
    assert.equal(isValidCliSessionId(value), false, String(value));
  }
});

test('encodes project directories without throwing on malformed cwd values', () => {
  assert.equal(
    encodeProjectDirectory('F:\\VWI\\ClaudeCodeUnarchiver'),
    'F--VWI-ClaudeCodeUnarchiver',
  );
  assert.equal(encodeProjectDirectory('/home/user/repo.test'), '-home-user-repo-test');
  assert.equal(encodeProjectDirectory(null), null);
  assert.equal(encodeProjectDirectory({}), null);
});

test('checks containment with path.relative rather than sibling prefixes', () => {
  const root = path.resolve('temporary', 'projects');
  assert.equal(isPathInside(root, path.join(root, 'project', 'file.jsonl')), true);
  assert.equal(isPathInside(root, root), false);
  assert.equal(isPathInside(root, `${root}-evil${path.sep}file.jsonl`), false);
  assert.equal(isPathInside(root, path.resolve(root, '..', 'outside.jsonl')), false);

  assert.equal(
    isPathInside(
      'C:\\Users\\alice\\.claude\\projects',
      'C:\\Users\\alice\\.claude\\projects-evil\\secret.jsonl',
      path.win32,
    ),
    false,
  );
  assert.equal(
    isPathInside(
      'C:\\Users\\alice\\.claude\\projects',
      'D:\\secret.jsonl',
      path.win32,
    ),
    false,
  );
});

test('finds and canonicalizes a direct transcript lookup', async (t) => {
  const fixtureRoot = await createFixtureRoot(t);
  const projectsRoot = path.join(fixtureRoot, 'projects');
  const cwd = 'F:\\VWI\\ClaudeCodeUnarchiver';
  const projectDirectory = path.join(projectsRoot, encodeProjectDirectory(cwd));
  const transcript = path.join(projectDirectory, `${VALID_ID}.jsonl`);

  await fs.mkdir(projectDirectory, { recursive: true });
  await fs.writeFile(transcript, '{"type":"user"}\n');

  assert.equal(
    await findTranscriptFor(projectsRoot, cwd, VALID_ID),
    await fs.realpath(transcript),
  );
});

test('falls back across project directories when cwd does not match', async (t) => {
  const fixtureRoot = await createFixtureRoot(t);
  const projectsRoot = path.join(fixtureRoot, 'projects');
  const projectDirectory = path.join(projectsRoot, 'some-other-project');
  const transcript = path.join(projectDirectory, `${VALID_ID}.jsonl`);

  await fs.mkdir(projectDirectory, { recursive: true });
  await fs.writeFile(transcript, '{"type":"assistant"}\n');

  assert.equal(
    await findTranscriptFor(projectsRoot, '/missing/project', VALID_ID),
    await fs.realpath(transcript),
  );
});

test('rejects invalid IDs before making filesystem calls', async () => {
  let filesystemCalls = 0;
  const fsPromises = new Proxy(
    {},
    {
      get() {
        filesystemCalls += 1;
        throw new Error('filesystem should not be touched');
      },
    },
  );

  assert.equal(
    await findTranscriptFor('/projects', '/repo', '../secret', { fsPromises }),
    null,
  );
  assert.equal(filesystemCalls, 0);
});

test('returns null for missing roots, missing transcripts, and directories', async (t) => {
  const fixtureRoot = await createFixtureRoot(t);
  const missingRoot = path.join(fixtureRoot, 'missing');
  assert.equal(await findTranscriptFor(missingRoot, '/repo', VALID_ID), null);

  const projectsRoot = path.join(fixtureRoot, 'projects');
  const projectDirectory = path.join(projectsRoot, 'project');
  await fs.mkdir(projectDirectory, { recursive: true });
  assert.equal(await findTranscriptFor(projectsRoot, null, VALID_ID), null);

  await fs.mkdir(path.join(projectDirectory, `${VALID_ID}.jsonl`));
  assert.equal(await findTranscriptFor(projectsRoot, null, VALID_ID), null);
});

test('rejects a direct project-directory symlink or junction escape', async (t) => {
  const fixtureRoot = await createFixtureRoot(t);
  const projectsRoot = path.join(fixtureRoot, 'projects');
  const outside = path.join(fixtureRoot, 'outside');
  const link = path.join(projectsRoot, 'escape');

  await fs.mkdir(projectsRoot);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, `${VALID_ID}.jsonl`), 'secret\n');

  const linked = await createSymlinkOrSkip(
    t,
    outside,
    link,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  if (!linked) return;

  assert.equal(
    await findTranscriptFor(projectsRoot, 'escape', VALID_ID),
    null,
  );
});

test('rejects a fallback transcript symlink escape', async (t) => {
  const fixtureRoot = await createFixtureRoot(t);
  const projectsRoot = path.join(fixtureRoot, 'projects');
  const projectDirectory = path.join(projectsRoot, 'project');
  const outside = path.join(fixtureRoot, 'outside.jsonl');
  const transcriptLink = path.join(projectDirectory, `${VALID_ID}.jsonl`);

  await fs.mkdir(projectDirectory, { recursive: true });
  await fs.writeFile(outside, 'secret\n');

  const linked = await createSymlinkOrSkip(t, outside, transcriptLink, 'file');
  if (!linked) return;

  assert.equal(await findTranscriptFor(projectsRoot, null, VALID_ID), null);
});

test('allows an in-root transcript symlink and returns its canonical target', async (t) => {
  const fixtureRoot = await createFixtureRoot(t);
  const projectsRoot = path.join(fixtureRoot, 'projects');
  const projectDirectory = path.join(projectsRoot, 'project');
  const storageDirectory = path.join(projectsRoot, 'storage');
  const target = path.join(storageDirectory, 'stored-transcript.jsonl');
  const transcriptLink = path.join(projectDirectory, `${VALID_ID}.jsonl`);

  await fs.mkdir(projectDirectory, { recursive: true });
  await fs.mkdir(storageDirectory);
  await fs.writeFile(target, 'safe\n');

  const linked = await createSymlinkOrSkip(t, target, transcriptLink, 'file');
  if (!linked) return;

  assert.equal(
    await findTranscriptFor(projectsRoot, 'project', VALID_ID),
    await fs.realpath(target),
  );
});

test('fallback skips an escaping candidate and continues to a safe one', async () => {
  const resolvedRoot = path.resolve('fixture', 'projects');
  const outside = path.resolve('fixture', 'outside', `${VALID_ID}.jsonl`);
  const safe = path.join(resolvedRoot, 'z-safe', `${VALID_ID}.jsonl`);

  const fsPromises = {
    async realpath(candidate) {
      if (candidate === resolvedRoot) return resolvedRoot;
      if (candidate.includes(`${path.sep}a-unsafe${path.sep}`)) return outside;
      if (candidate.includes(`${path.sep}z-safe${path.sep}`)) return safe;
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    },
    async readdir() {
      return [
        { name: 'a-unsafe', isDirectory: () => true },
        { name: 'z-safe', isDirectory: () => true },
      ];
    },
    async stat() {
      return { isFile: () => true };
    },
  };

  assert.equal(
    await findTranscriptFor(resolvedRoot, null, VALID_ID, { fsPromises }),
    safe,
  );
});
