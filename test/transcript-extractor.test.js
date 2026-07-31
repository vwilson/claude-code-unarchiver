'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  MAX_JSONL_LINE_BYTES,
  MAX_TRANSCRIPT_CHARS,
  TRUNCATION_MARKER,
  extractMessagesForSummary,
  readBoundedLines,
} = require('../lib/transcript-extractor');

async function writeTranscript(t, contents) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'ccu-transcript-test-')
  );
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  const transcriptPath = path.join(directory, 'session.jsonl');
  await fs.writeFile(transcriptPath, contents);
  return transcriptPath;
}

function record(type, content) {
  return JSON.stringify({ type, message: { content } });
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('extracts user and assistant text while skipping malformed and irrelevant JSONL', async (t) => {
  const transcriptPath = await writeTranscript(
    t,
    [
      record('user', '  first request  '),
      '{not json',
      'null',
      '42',
      '"primitive string"',
      '[]',
      record('progress', 'ignore this'),
      record('assistant', [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'first response' },
        { type: 'tool_use', name: 'Read' },
        { type: 'text', text: 'second paragraph' },
      ]),
      record('user', [{ type: 'image', source: {} }]),
      '',
    ].join('\r\n')
  );

  const result = await extractMessagesForSummary(transcriptPath);
  assert.equal(
    result,
    'User: first request\n\nAssistant: first response\nsecond paragraph'
  );
});

test('handles a final line without a newline and skips malformed UTF-8/JSON records', async (t) => {
  const malformed = Buffer.from([0xff, 0xfe, 0x0a]);
  const valid = Buffer.from(record('assistant', 'final answer'), 'utf8');
  const transcriptPath = await writeTranscript(
    t,
    Buffer.concat([malformed, valid])
  );

  assert.equal(
    await extractMessagesForSummary(transcriptPath),
    'Assistant: final answer'
  );
});

test('accepts a line exactly at the byte limit and discards the next line when one byte larger', async (t) => {
  const maxLineBytes = 256;
  const emptyRecordBytes = Buffer.byteLength(record('user', ''));
  const exactContent = 'x'.repeat(maxLineBytes - emptyRecordBytes);
  const exactLine = record('user', exactContent);
  const oversizedLine = record('user', `${exactContent}y`);
  assert.equal(Buffer.byteLength(exactLine), maxLineBytes);
  assert.equal(Buffer.byteLength(oversizedLine), maxLineBytes + 1);

  const transcriptPath = await writeTranscript(
    t,
    `${exactLine}\n${oversizedLine}\n${record('assistant', 'kept')}\n`
  );
  const result = await extractMessagesForSummary(transcriptPath, {
    maxLineBytes,
  });

  assert.equal(result, `User: ${exactContent}\n\nAssistant: kept`);
});

test('skips a greater-than-1MiB JSONL line without losing later records', async (t) => {
  const oversizedLine = record(
    'user',
    'x'.repeat(MAX_JSONL_LINE_BYTES)
  );
  assert.ok(Buffer.byteLength(oversizedLine) > MAX_JSONL_LINE_BYTES);

  const transcriptPath = await writeTranscript(
    t,
    `${oversizedLine}\n${record('assistant', 'still readable')}\n`
  );

  assert.equal(
    await extractMessagesForSummary(transcriptPath),
    'Assistant: still readable'
  );
});

test('readBoundedLines resumes after an oversized line spanning many stream chunks', async (t) => {
  const transcriptPath = await writeTranscript(
    t,
    `${'z'.repeat(200_000)}\nshort\n`
  );
  const lines = [];

  for await (const line of readBoundedLines(transcriptPath, {
    maxLineBytes: 1024,
  })) {
    lines.push(line);
  }

  assert.deepEqual(lines, ['short']);
});

test('large transcripts use a marker-inclusive one-third head/two-thirds tail budget', async (t) => {
  const lines = [];
  for (let index = 0; index < 700; index += 1) {
    const type = index % 2 === 0 ? 'user' : 'assistant';
    const label =
      index === 0
        ? 'HEAD-SENTINEL'
        : index === 699
          ? 'TAIL-SENTINEL'
          : `middle-${index}`;
    lines.push(record(type, `${label}:${'x'.repeat(450)}`));
  }
  const transcriptPath = await writeTranscript(t, `${lines.join('\n')}\n`);

  const result = await extractMessagesForSummary(transcriptPath);
  const payloadChars = MAX_TRANSCRIPT_CHARS - TRUNCATION_MARKER.length;
  const expectedHeadChars = Math.floor(payloadChars / 3);
  const expectedTailChars = payloadChars - expectedHeadChars;
  const markerIndex = result.indexOf(TRUNCATION_MARKER);

  assert.equal(result.length, MAX_TRANSCRIPT_CHARS);
  assert.equal(markerIndex, expectedHeadChars);
  assert.equal(
    result.length - markerIndex - TRUNCATION_MARKER.length,
    expectedTailChars
  );
  assert.ok(result.startsWith('User: HEAD-SENTINEL'));
  assert.ok(result.endsWith(`TAIL-SENTINEL:${'x'.repeat(450)}`));
});

test('head and tail truncation never split valid surrogate pairs', async (t) => {
  const maxChars = TRUNCATION_MARKER.length + 47;
  const transcriptPath = await writeTranscript(
    t,
    [
      record('user', `${'A'.repeat(9)}😀${'B'.repeat(80)}`),
      record('assistant', `${'中'.repeat(80)}😀`),
    ].join('\n')
  );

  const result = await extractMessagesForSummary(transcriptPath, { maxChars });

  assert.ok(result.includes(TRUNCATION_MARKER));
  assert.ok(result.length <= maxChars);
  assert.equal(hasUnpairedSurrogate(result), false);
  assert.ok(result.endsWith('😀'));
});

test('surrogate backoff keeps the truncated head a contiguous prefix', async (t) => {
  const maxChars = TRUNCATION_MARKER.length + 30;
  const transcriptPath = await writeTranscript(
    t,
    [
      record('user', `AAA😀${'Z'.repeat(80)}`),
      record('assistant', 'later message'),
    ].join('\n')
  );

  const result = await extractMessagesForSummary(transcriptPath, { maxChars });
  const markerIndex = result.indexOf(TRUNCATION_MARKER);

  assert.equal(result.slice(0, markerIndex), 'User: AAA');
  assert.equal(hasUnpairedSurrogate(result), false);
});

test('does not add a truncation marker when formatted content fits exactly', async (t) => {
  const fullText = `User: ${'x'.repeat(100)}`;
  const transcriptPath = await writeTranscript(
    t,
    record('user', 'x'.repeat(100))
  );

  const result = await extractMessagesForSummary(transcriptPath, {
    maxChars: fullText.length,
  });
  assert.equal(result, fullText);
  assert.equal(result.includes(TRUNCATION_MARKER), false);
});

test('surfaces transcript read failures', async () => {
  await assert.rejects(
    extractMessagesForSummary(
      path.join(os.tmpdir(), 'ccu-file-that-does-not-exist.jsonl')
    ),
    /ENOENT/
  );
});
