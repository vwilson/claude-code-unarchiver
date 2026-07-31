'use strict';

const fs = require('node:fs');

// The summary input is capped in JavaScript UTF-16 code units ("characters"),
// not encoded bytes. When truncation is required, one third of the available
// payload is kept from the beginning and two thirds from the end. The marker is
// included in the 200,000-character total.
const MAX_TRANSCRIPT_CHARS = 200_000;
const MAX_JSONL_LINE_BYTES = 1024 * 1024;
const TRUNCATION_MARKER = '\n\n[... transcript truncated ...]\n\n';

function isHighSurrogate(codeUnit) {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit) {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function safePrefix(value, maxChars) {
  if (value.length <= maxChars) return value;
  if (maxChars <= 0) return '';

  let end = maxChars;
  if (
    end < value.length &&
    isHighSurrogate(value.charCodeAt(end - 1)) &&
    isLowSurrogate(value.charCodeAt(end))
  ) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeDropPrefix(value, charsToDrop) {
  if (charsToDrop <= 0) return value;
  if (charsToDrop >= value.length) return '';

  let start = charsToDrop;
  if (
    isHighSurrogate(value.charCodeAt(start - 1)) &&
    isLowSurrogate(value.charCodeAt(start))
  ) {
    start += 1;
  }
  return value.slice(start);
}

/**
 * Yield UTF-8 JSONL lines without ever retaining more than maxLineBytes for a
 * single line. Oversized lines are discarded through their next newline.
 */
async function* readBoundedLines(
  filePath,
  {
    maxLineBytes = MAX_JSONL_LINE_BYTES,
    createReadStream = fs.createReadStream,
  } = {}
) {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
    throw new RangeError('maxLineBytes must be a positive safe integer.');
  }

  const stream = createReadStream(filePath);
  let fragments = [];
  let lineBytes = 0;
  let oversized = false;

  const resetLine = () => {
    fragments = [];
    lineBytes = 0;
    oversized = false;
  };

  const append = (fragment) => {
    if (oversized || fragment.length === 0) return;
    if (lineBytes + fragment.length > maxLineBytes) {
      fragments = [];
      lineBytes = 0;
      oversized = true;
      return;
    }
    fragments.push(fragment);
    lineBytes += fragment.length;
  };

  const decodeLine = () => {
    let bytes;
    if (fragments.length === 0) {
      bytes = Buffer.alloc(0);
    } else if (fragments.length === 1) {
      bytes = fragments[0];
    } else {
      bytes = Buffer.concat(fragments, lineBytes);
    }

    if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0d) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    return bytes.toString('utf8');
  };

  for await (const inputChunk of stream) {
    const chunk = Buffer.isBuffer(inputChunk)
      ? inputChunk
      : Buffer.from(inputChunk);
    let start = 0;

    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        append(chunk.subarray(start));
        break;
      }

      append(chunk.subarray(start, newline));
      if (!oversized) yield decodeLine();
      resetLine();
      start = newline + 1;
    }
  }

  if (!oversized && lineBytes > 0) {
    yield decodeLine();
  }
}

class HeadTailAccumulator {
  constructor(maxChars) {
    if (
      !Number.isSafeInteger(maxChars) ||
      maxChars <= TRUNCATION_MARKER.length
    ) {
      throw new RangeError(
        `maxChars must be a safe integer greater than ${TRUNCATION_MARKER.length}.`
      );
    }

    this.maxChars = maxChars;
    const payloadChars = maxChars - TRUNCATION_MARKER.length;
    this.headLimit = Math.floor(payloadChars / 3);
    this.tailLimit = payloadChars - this.headLimit;

    this.totalChars = 0;
    this.fullChunks = [];
    this.headChunks = [];
    this.headChars = 0;
    this.headClosed = false;
    this.tailChunks = [];
    this.tailIndex = 0;
    this.tailChars = 0;
  }

  add(value) {
    if (!value) return;

    this.totalChars += value.length;
    if (this.fullChunks !== null) {
      if (this.totalChars <= this.maxChars) {
        this.fullChunks.push(value);
      } else {
        // Drop the full representation as soon as truncation is inevitable.
        this.fullChunks = null;
      }
    }

    if (!this.headClosed && this.headChars < this.headLimit) {
      const available = this.headLimit - this.headChars;
      const piece = safePrefix(value, available);
      if (piece) {
        this.headChunks.push(piece);
        this.headChars += piece.length;
      }
      if (value.length > available && piece.length < available) {
        // The boundary landed inside a surrogate pair. Leave the pair out and
        // close the head permanently so later text cannot fill the gap after
        // skipped content; the retained head remains a contiguous prefix.
        this.headClosed = true;
      }
    }

    this.tailChunks.push(value);
    this.tailChars += value.length;
    this.trimTail();
  }

  trimTail() {
    while (
      this.tailChars > this.tailLimit &&
      this.tailIndex < this.tailChunks.length
    ) {
      const excess = this.tailChars - this.tailLimit;
      const first = this.tailChunks[this.tailIndex];

      if (first.length <= excess) {
        this.tailChars -= first.length;
        // Release the evicted string immediately rather than retaining up to a
        // compaction window's worth of potentially large message strings.
        this.tailChunks[this.tailIndex] = null;
        this.tailIndex += 1;
        continue;
      }

      const kept = safeDropPrefix(first, excess);
      this.tailChunks[this.tailIndex] = kept;
      this.tailChars -= first.length - kept.length;
      break;
    }

    // Compact occasionally without repeatedly shifting a potentially large
    // array. The retained strings still stay within the tail character budget.
    if (
      this.tailIndex > 1024 &&
      this.tailIndex * 2 >= this.tailChunks.length
    ) {
      this.tailChunks = this.tailChunks.slice(this.tailIndex);
      this.tailIndex = 0;
    }
  }

  toString() {
    if (this.fullChunks !== null) return this.fullChunks.join('');

    return (
      this.headChunks.join('') +
      TRUNCATION_MARKER +
      this.tailChunks.slice(this.tailIndex).join('')
    );
  }
}

function extractTextContent(record) {
  const content = record && record.message && record.message.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';

  const pieces = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      pieces.push(block.text);
    }
  }
  return pieces.join('\n').trim();
}

async function extractMessagesForSummary(
  transcriptPath,
  {
    maxChars = MAX_TRANSCRIPT_CHARS,
    maxLineBytes = MAX_JSONL_LINE_BYTES,
    createReadStream = fs.createReadStream,
  } = {}
) {
  const accumulator = new HeadTailAccumulator(maxChars);
  let hasMessage = false;

  for await (const line of readBoundedLines(transcriptPath, {
    maxLineBytes,
    createReadStream,
  })) {
    if (!line) continue;

    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      continue;
    }
    if (record.type !== 'user' && record.type !== 'assistant') continue;
    const text = extractTextContent(record);
    if (!text) continue;

    const separator = hasMessage ? '\n\n' : '';
    const role = record.type === 'user' ? 'User' : 'Assistant';
    accumulator.add(`${separator}${role}: ${text}`);
    hasMessage = true;
  }

  return accumulator.toString();
}

module.exports = {
  MAX_JSONL_LINE_BYTES,
  MAX_TRANSCRIPT_CHARS,
  TRUNCATION_MARKER,
  extractMessagesForSummary,
  readBoundedLines,
  safeDropPrefix,
  safePrefix,
};
