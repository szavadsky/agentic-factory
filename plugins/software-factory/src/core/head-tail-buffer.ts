/** Default per-stream ring capacity (1 MiB); total memory is bounded by 2x this. */
const DEFAULT_STREAM_RING_BYTES = 1024 * 1024;

/** The ring must hold at least maxOutputBytes so end-capping stays meaningful. */
export function streamRingBytes(maxOutputBytes?: number): number {
  return maxOutputBytes && maxOutputBytes > 0
    ? maxOutputBytes
    : DEFAULT_STREAM_RING_BYTES;
}

/**
 * Bounded head+tail buffer: keeps up to headBytes from the start and up to
 * tailBytes from the end, dropping the middle. Total memory is strictly
 * bounded by maxBytes at all times during streaming.
 */
export class HeadTailBuffer {
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private readonly maxHeadBytes: number;
  private readonly maxTailBytes: number;
  public totalBytes = 0;

  constructor(public readonly maxBytes: number) {
    this.maxHeadBytes = Math.max(1, Math.floor(maxBytes / 3));
    this.maxTailBytes = Math.max(1, maxBytes - this.maxHeadBytes);
  }

  public push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;

    // 1. Fill head buffer if not yet full
    if (this.headBytes < this.maxHeadBytes) {
      const needed = this.maxHeadBytes - this.headBytes;
      if (chunk.length <= needed) {
        this.headChunks.push(chunk);
        this.headBytes += chunk.length;
        return;
      }
      this.headChunks.push(chunk.subarray(0, needed));
      this.headBytes += needed;
      chunk = chunk.subarray(needed);
    }

    // 2. Push remainder to tail ring
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.maxTailBytes && this.tailChunks.length > 1) {
      const first = this.tailChunks.shift();
      if (first === undefined) break;
      this.tailBytes -= first.length;
    }
    if (this.tailBytes > this.maxTailBytes) {
      const only = this.tailChunks[0];
      if (only !== undefined) {
        this.tailChunks[0] = only.subarray(only.length - this.maxTailBytes);
        this.tailBytes = this.maxTailBytes;
      }
    }
  }

  /** Bytes the ring dropped from the middle when the stream outgrew it. */
  public get droppedBytes(): number {
    return Math.max(0, this.totalBytes - this.headBytes - this.tailBytes);
  }

  public toString(): string {
    if (this.totalBytes === 0) return "";
    if (this.totalBytes <= this.maxBytes) {
      const allChunks = [...this.headChunks, ...this.tailChunks];
      return Buffer.concat(allChunks, this.headBytes + this.tailBytes).toString(
        "utf8",
      );
    }
    const headStr = Buffer.concat(this.headChunks, this.headBytes).toString(
      "utf8",
    );
    const tailStr = Buffer.concat(this.tailChunks, this.tailBytes).toString(
      "utf8",
    );
    const dropped = this.totalBytes - this.headBytes - this.tailBytes;
    return `${headStr}\n... [truncated ${dropped} bytes] ...\n${tailStr}`;
  }
}
