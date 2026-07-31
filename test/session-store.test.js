'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  listArchivedSessions,
  normalizeArchivedSession,
  normalizeHttpUrl,
  normalizePrNumber,
  normalizeTimestamp,
  resolveConfinedSessionPath,
  unarchiveSessionFile,
} = require('../lib/session-store');

async function tempDirectory(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-store-test-'));
  t.after(async () => {
    await fsp.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function writeFile(filePath, contents) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, contents, 'utf8');
}

function assertPrimitiveRow(row) {
  for (const [field, value] of Object.entries(row)) {
    const primitive =
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean';
    assert.equal(primitive, true, `${field} must be a primitive or null`);
  }
}

test('normalizeArchivedSession rejects non-object and non-archived roots', () => {
  const context = {
    filePath: path.resolve('local_fallback.json'),
    fallbackSessionId: 'local_fallback',
  };

  for (const parsed of [null, false, 0, 1, 'session', [], {}, { isArchived: false }]) {
    assert.equal(normalizeArchivedSession(parsed, context), null);
  }
});

test('normalizeArchivedSession defaults every malformed field to a safe primitive', () => {
  const filePath = path.resolve('local_fallback.json');
  const row = normalizeArchivedSession(
    {
      isArchived: true,
      sessionId: { value: 'not-an-id' },
      cliSessionId: '../escape',
      title: ['not a title'],
      cwd: { path: '/tmp' },
      originCwd: ['/tmp'],
      branch: 42,
      worktreeName: false,
      lastActivityAt: 'not a date',
      createdAt: 1e100,
      prNumber: '1.5',
      prRepository: { owner: 'example' },
      prUrl: 'javascript:alert(1)',
    },
    { filePath, fallbackSessionId: 'local_fallback' }
  );

  assert.deepEqual(row, {
    filePath,
    sessionId: 'local_fallback',
    cliSessionId: null,
    title: '(untitled)',
    cwd: '',
    projectDir: '',
    projectName: '',
    branch: '',
    lastActivityAt: 0,
    createdAt: 0,
    prNumber: null,
    prRepository: null,
    prUrl: null,
  });
  assertPrimitiveRow(row);
});

test('normalizeArchivedSession safely coerces supported timestamp and PR forms', () => {
  const filePath = path.resolve('local_valid.json');
  const originCwd = path.join(path.parse(filePath).root, 'projects', 'example');
  const createdAt = Date.parse('2026-01-02T03:04:05.000Z');
  const lastActivityAt = createdAt + 1000;

  const row = normalizeArchivedSession(
    {
      isArchived: true,
      sessionId: 'session-1',
      cliSessionId: '01234567-89ab-4def-8123-456789abcdef',
      title: 'Valid session',
      cwd: '',
      originCwd,
      worktreeName: 'feature/test',
      createdAt: '2026-01-02T03:04:05.000Z',
      lastActivityAt: String(lastActivityAt),
      prNumber: '42',
      prRepository: 'owner/repository',
      prUrl: ' https://example.com/owner/repository/pull/42 ',
    },
    { filePath, fallbackSessionId: 'local_valid' }
  );

  assert.equal(row.createdAt, createdAt);
  assert.equal(row.lastActivityAt, lastActivityAt);
  assert.equal(row.cwd, originCwd);
  assert.equal(row.projectDir, originCwd);
  assert.equal(row.projectName, path.basename(originCwd));
  assert.equal(row.branch, 'feature/test');
  assert.equal(row.prNumber, 42);
  assert.equal(row.prUrl, 'https://example.com/owner/repository/pull/42');
  assertPrimitiveRow(row);
});

test('timestamp and PR normalizers reject unsafe values', () => {
  assert.equal(normalizeTimestamp('2026-01-02T03:04:05.000Z'), 1767323045000);
  assert.equal(normalizeTimestamp('1234'), 1234);
  assert.equal(normalizeTimestamp('not a date'), 0);
  assert.equal(normalizeTimestamp(1e100), 0);
  assert.equal(normalizeTimestamp(null), 0);

  assert.equal(normalizePrNumber(1), 1);
  assert.equal(normalizePrNumber('123'), 123);
  assert.equal(normalizePrNumber(0), null);
  assert.equal(normalizePrNumber(-1), null);
  assert.equal(normalizePrNumber(1.5), null);
  assert.equal(normalizePrNumber('1.5'), null);

  assert.equal(normalizeHttpUrl('https://example.com/pull/1'), 'https://example.com/pull/1');
  assert.equal(normalizeHttpUrl('HTTP://example.com'), 'http://example.com/');
  assert.equal(normalizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(normalizeHttpUrl('file:///tmp/session'), null);
  assert.equal(normalizeHttpUrl({ href: 'https://example.com' }), null);
});

test('listArchivedSessions isolates malformed files and sorts normalized rows', async (t) => {
  const root = await tempDirectory(t);
  const nested = path.join(root, 'nested');

  await writeFile(
    path.join(nested, 'local_valid.json'),
    JSON.stringify({
      isArchived: true,
      sessionId: 'valid',
      title: 'Valid',
      cwd: nested,
      lastActivityAt: '2026-02-01T00:00:00.000Z',
      prNumber: 7,
      prUrl: 'https://example.com/pull/7',
    })
  );
  await writeFile(
    path.join(root, 'local_wrong_types.json'),
    JSON.stringify({
      isArchived: true,
      sessionId: 17,
      title: {},
      originCwd: {},
      lastActivityAt: 'invalid',
      prUrl: 'javascript:alert(1)',
    })
  );
  await writeFile(path.join(root, 'local_malformed.json'), '{"isArchived":');
  await writeFile(path.join(root, 'local_null.json'), 'null');
  await writeFile(path.join(root, 'local_primitive.json'), '17');
  await writeFile(path.join(root, 'local_array.json'), '[]');
  await writeFile(
    path.join(root, 'local_unarchived.json'),
    JSON.stringify({ isArchived: false })
  );
  await writeFile(path.join(root, 'ignored.json'), JSON.stringify({ isArchived: true }));

  const result = await listArchivedSessions(root);

  assert.equal(result.ok, true);
  assert.equal(result.root, path.resolve(root));
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].sessionId, 'valid');
  assert.equal(result.rows[1].sessionId, 'local_wrong_types');
  assert.equal(result.rows[1].lastActivityAt, 0);
  assert.equal(result.rows[1].title, '(untitled)');
  assert.equal(result.rows[1].prUrl, null);
  result.rows.forEach(assertPrimitiveRow);
});

const formatCases = [
  {
    name: 'minified JSON without a trailing newline',
    original: '{"isArchived":true,"title":"Example"}',
    expected: '{"isArchived":false,"title":"Example"}',
  },
  {
    name: 'minified JSON with LF',
    original: '{"isArchived":true,"title":"Example"}\n',
    expected: '{"isArchived":false,"title":"Example"}\n',
  },
  {
    name: 'minified JSON with CRLF',
    original: '{"isArchived":true,"title":"Example"}\r\n',
    expected: '{"isArchived":false,"title":"Example"}\r\n',
  },
  {
    name: 'one-space indentation and no trailing newline',
    original: '{\n "isArchived": true,\n "title": "Example"\n}',
    expected: '{\n "isArchived": false,\n "title": "Example"\n}',
  },
  {
    name: 'two-space indentation with LF',
    original: '{\n  "isArchived": true,\n  "title": "Example"\n}\n',
    expected: '{\n  "isArchived": false,\n  "title": "Example"\n}\n',
  },
  {
    name: 'four-space indentation with CRLF and no trailing newline',
    original:
      '{\r\n    "isArchived": true,\r\n    "title": "Example"\r\n}',
    expected:
      '{\r\n    "isArchived": false,\r\n    "title": "Example"\r\n}',
  },
  {
    name: 'tab indentation with CRLF',
    original: '{\r\n\t"isArchived": true,\r\n\t"title": "Example"\r\n}\r\n',
    expected: '{\r\n\t"isArchived": false,\r\n\t"title": "Example"\r\n}\r\n',
  },
];

for (const formatCase of formatCases) {
  test(`unarchiveSessionFile preserves ${formatCase.name}`, async (t) => {
    const root = await tempDirectory(t);
    const filePath = path.join(root, `local_${formatCases.indexOf(formatCase)}.json`);
    await writeFile(filePath, formatCase.original);

    const result = await unarchiveSessionFile(root, filePath);

    assert.deepEqual(result, { ok: true });
    assert.equal(await fsp.readFile(filePath, 'utf8'), formatCase.expected);
  });
}

test(
  'unarchiveSessionFile preserves restrictive POSIX permission bits',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await tempDirectory(t);
    const filePath = path.join(root, 'local_mode.json');
    await writeFile(filePath, '{"isArchived":true}\n');
    await fsp.chmod(filePath, 0o600);

    const result = await unarchiveSessionFile(root, filePath);
    const resultingMode = (await fsp.stat(filePath)).mode & 0o777;

    assert.deepEqual(result, { ok: true });
    assert.equal(resultingMode, 0o600);
  }
);

test('unarchiveSessionFile rejects valid JSON that is not a session object', async (t) => {
  const root = await tempDirectory(t);

  for (const [index, value] of [null, [], 7, 'text'].entries()) {
    const filePath = path.join(root, `local_primitive_${index}.json`);
    const original = JSON.stringify(value);
    await writeFile(filePath, original);

    const result = await unarchiveSessionFile(root, filePath);

    assert.equal(result.ok, false);
    assert.match(result.error, /must contain an object/);
    assert.equal(await fsp.readFile(filePath, 'utf8'), original);
  }
});

test('unarchiveSessionFile requires a boolean isArchived field', async (t) => {
  const root = await tempDirectory(t);
  const filePath = path.join(root, 'local_missing_flag.json');
  const original = '{"title":"No archive flag"}';
  await writeFile(filePath, original);

  const result = await unarchiveSessionFile(root, filePath);

  assert.equal(result.ok, false);
  assert.match(result.error, /boolean isArchived/);
  assert.equal(await fsp.readFile(filePath, 'utf8'), original);
});

test('unarchiveSessionFile rejects lexical paths outside the root', async (t) => {
  const base = await tempDirectory(t);
  const root = path.join(base, 'sessions');
  const sibling = path.join(base, 'sessions-escape');
  const outsideFile = path.join(sibling, 'local_outside.json');
  const original = '{"isArchived":true}';
  await writeFile(outsideFile, original);
  await fsp.mkdir(root);

  const result = await unarchiveSessionFile(root, outsideFile);

  assert.equal(result.ok, false);
  assert.match(result.error, /outside/);
  assert.equal(await fsp.readFile(outsideFile, 'utf8'), original);
});

test('resolveConfinedSessionPath returns the canonical real target', async (t) => {
  const root = await tempDirectory(t);
  const filePath = path.join(root, 'local_canonical.json');
  await writeFile(filePath, '{"isArchived":true}');

  const resolved = await resolveConfinedSessionPath(
    root,
    path.join(root, 'nested', '..', 'local_canonical.json')
  );

  assert.equal(resolved, await fsp.realpath(filePath));
});

test('resolveConfinedSessionPath enforces the local session JSON filename whitelist', async (t) => {
  const root = await tempDirectory(t);
  const filePath = path.join(root, 'session.json');
  await writeFile(filePath, '{"isArchived":true}');

  await assert.rejects(
    resolveConfinedSessionPath(root, filePath),
    /not a Claude session JSON/
  );
});

test('unarchiveSessionFile rejects paths whose real target escapes through a link', async (t) => {
  const base = await tempDirectory(t);
  const root = path.join(base, 'sessions');
  const outside = path.join(base, 'outside');
  const linkedDirectory = path.join(root, 'linked');
  const outsideFile = path.join(outside, 'local_outside.json');
  await fsp.mkdir(root);
  await writeFile(outsideFile, '{"isArchived":true}');

  try {
    await fsp.symlink(
      outside,
      linkedDirectory,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      t.skip(`directory links are unavailable: ${error.code}`);
      return;
    }
    throw error;
  }

  const linkedFile = path.join(linkedDirectory, 'local_outside.json');
  const result = await unarchiveSessionFile(root, linkedFile);

  assert.equal(result.ok, false);
  assert.match(result.error, /real Claude sessions directory/);
  assert.equal(await fsp.readFile(outsideFile, 'utf8'), '{"isArchived":true}');
});

test('unarchiveSessionFile applies mode before a same-directory rename and retries locks', async (t) => {
  const root = await tempDirectory(t);
  const filePath = path.join(root, 'local_retry.json');
  await writeFile(filePath, '{"isArchived":true}\n');

  const events = [];
  let renameCalls = 0;
  const fsWithRetry = {
    ...fsp,
    chmod: async (...args) => {
      events.push('chmod');
      return fsp.chmod(...args);
    },
    rename: async (source, destination) => {
      renameCalls += 1;
      events.push(`rename-${renameCalls}`);
      assert.equal(path.dirname(source), path.dirname(destination));
      if (renameCalls === 1) {
        const error = new Error('locked');
        error.code = 'EBUSY';
        throw error;
      }
      return fsp.rename(source, destination);
    },
  };
  const delays = [];

  const result = await unarchiveSessionFile(root, filePath, {
    fs: fsWithRetry,
    randomBytes: () => Buffer.alloc(6, 1),
    sleep: async (delay) => {
      delays.push(delay);
    },
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(renameCalls, 2);
  assert.deepEqual(delays, [150]);
  assert.deepEqual(events, ['chmod', 'rename-1', 'rename-2']);
  assert.equal(await fsp.readFile(filePath, 'utf8'), '{"isArchived":false}\n');
  assert.equal(
    (await fsp.readdir(root)).some((name) => name.includes('.tmp.')),
    false
  );
});

test('unarchiveSessionFile leaves the original intact when temp metadata fails', async (t) => {
  const root = await tempDirectory(t);
  const filePath = path.join(root, 'local_chmod_failure.json');
  const original = '{"isArchived":true}\n';
  await writeFile(filePath, original);

  const fsWithChmodFailure = {
    ...fsp,
    chmod: async () => {
      const error = new Error('metadata failure');
      error.code = 'EPERM';
      throw error;
    },
  };

  const result = await unarchiveSessionFile(root, filePath, {
    fs: fsWithChmodFailure,
    randomBytes: () => Buffer.alloc(6, 2),
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /^Failed to prepare replacement:/);
  assert.match(result.error, /metadata failure/);
  assert.doesNotMatch(result.error, /File is locked/);
  assert.equal(await fsp.readFile(filePath, 'utf8'), original);
  assert.equal(
    (await fsp.readdir(root)).some((name) => name.includes('.tmp.')),
    false
  );
});
