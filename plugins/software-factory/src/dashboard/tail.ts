/**
 * Backward tail reader for live `.ndjson` transcripts.
 *
 * Transcript frames can be huge single lines and files reach many hundreds of
 * megabytes. A fixed tail read misses complete lines, so this reader starts at
 * 64 KiB and doubles the read window until the requested number of complete
 * (newline-terminated) lines is covered or the file start is reached. A
 * trailing partial line from an active write is never returned.
 */

import fs from "node:fs";

const NEWLINE = 0x0a;
const DEFAULT_CHUNK_BYTES = 64 * 1024;

interface TailResult {
  /** Last `lines` complete lines, oldest first. */
  lines: string[];
  /** Total size of the file at the time of the read. */
  fileBytes: number;
  /** Bytes actually read from disk while growing the tail window. */
  bytesRead: number;
  /** Byte offset of the first returned line. */
  startOffset: number;
  /** True when older bytes or dropped complete lines exist before the window. */
  hasMoreBefore: boolean;
}

interface TailOptions {
  /** Number of complete lines to return from the end of the file. */
  lines: number;
  /** First chunk size; tests use a small value to prove chunk growth. */
  initialChunkBytes?: number;
}

function readRange(
  fd: number,
  start: number,
  length: number,
): { bytes: Buffer; read: number } {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const count = fs.readSync(
      fd,
      buffer,
      filled,
      length - filled,
      start + filled,
    );
    if (count <= 0) break;
    filled += count;
  }
  return {
    bytes: filled === length ? buffer : buffer.subarray(0, filled),
    read: filled,
  };
}

function countNewlines(buffer: Buffer): number {
  let count = 0;
  for (const byte of buffer) {
    if (byte === NEWLINE) count++;
  }
  return count;
}

function completeSegments(buffer: Buffer, windowStart: number): string[] {
  const segments = buffer.toString("utf8").split("\n");
  // Drop the trailing segment: it is empty when the file ends with a newline
  // and a partial frame when an active writer has not finished the line.
  const terminated = segments.slice(0, -1);
  return windowStart > 0 ? terminated.slice(1) : terminated;
}

function firstCompleteOffset(buffer: Buffer, windowStart: number): number {
  if (windowStart === 0) return 0;
  for (let index = 0; index < buffer.length; index++) {
    if (buffer[index] === NEWLINE) return windowStart + index + 1;
  }
  return windowStart;
}

function offsetOfSkipped(
  baseOffset: number,
  segments: readonly string[],
  skipped: number,
): number {
  let offset = baseOffset;
  for (let index = 0; index < skipped; index++) {
    offset += Buffer.byteLength(segments[index]!, "utf8") + 1;
  }
  return offset;
}

/**
 * Reads the last `opts.lines` complete lines without loading the whole file
 * when the tail already holds them.
 */
export function tailLines(filePath: string, opts: TailOptions): TailResult {
  const requested = opts.lines;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error(`lines must be a positive integer, got ${requested}`);
  }
  const initial = Math.max(
    1,
    Math.floor(opts.initialChunkBytes ?? DEFAULT_CHUNK_BYTES),
  );
  const fd = fs.openSync(filePath, "r");
  try {
    const fileBytes = fs.fstatSync(fd).size;
    if (fileBytes === 0) {
      return {
        lines: [],
        fileBytes: 0,
        bytesRead: 0,
        startOffset: 0,
        hasMoreBefore: false,
      };
    }
    let windowStart = fileBytes;
    let chunk = initial;
    let buffer: Buffer = Buffer.alloc(0);
    let newlines = 0;
    let bytesRead = 0;
    for (;;) {
      if (windowStart > 0) {
        const take = Math.min(windowStart, chunk);
        const start = windowStart - take;
        const read = readRange(fd, start, take);
        buffer =
          buffer.length === 0
            ? read.bytes
            : Buffer.concat([read.bytes, buffer]);
        newlines += countNewlines(read.bytes);
        bytesRead += read.read;
        windowStart = read.read < take ? start + read.read : start;
        chunk = Math.min(chunk * 2, Number.MAX_SAFE_INTEGER);
      }
      const complete = Math.max(0, newlines - (windowStart > 0 ? 1 : 0));
      if (complete >= requested || windowStart === 0) break;
    }
    const baseOffset = firstCompleteOffset(buffer, windowStart);
    const segments = completeSegments(buffer, windowStart);
    const selected = segments.slice(-requested);
    const skipped = segments.length - selected.length;
    return {
      lines: selected,
      fileBytes,
      bytesRead,
      startOffset: offsetOfSkipped(baseOffset, segments, skipped),
      hasMoreBefore: windowStart > 0 || skipped > 0,
    };
  } finally {
    fs.closeSync(fd);
  }
}
