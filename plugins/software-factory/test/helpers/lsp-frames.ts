/** First-frame budget: a spawned server boots its runtime before it answers `initialize`. */
const BOOT_TIMEOUT_MS = 30_000;
/** Steady-state budget: the booted server answers from memory. */
const FRAME_TIMEOUT_MS = 5_000;

/** Writes one Content-Length LSP frame to a spawned server's stdin. */
export function sendFrame(
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
  message: object,
): void {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  proc.stdin.flush();
}

type Pulled<Message> = Message | "timeout" | "closed";

/** Reads Content-Length LSP frames from a stream, one at a time. */
export class FrameReader<Message extends object> {
  private buffer = Buffer.alloc(0);
  private queued: Message[] = [];
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  /** Whether the server has answered: boot ends with the first frame. */
  private booted = false;
  /** The boot ends here even if the server never answers. */
  private readonly bootDeadline: number;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader =
      stream.getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>;
    this.bootDeadline = Date.now() + BOOT_TIMEOUT_MS;
  }

  /** The next frame; throws when the server stays silent or closes the stream. */
  async next(): Promise<Message> {
    const pulled = await this.pull();
    if (pulled === "timeout") {
      throw new Error(
        this.booted
          ? "timed out waiting for LSP frame"
          : "timed out waiting for LSP server boot",
      );
    }
    if (pulled === "closed") throw new Error("LSP server closed the stream");
    return pulled;
  }

  /** The next frame, or undefined when the server stays silent or closes: for callers where silence is the signal that a sweep has settled. */
  async nextOrUndefined(): Promise<Message | undefined> {
    const pulled = await this.pull();
    return pulled === "timeout" || pulled === "closed" ? undefined : pulled;
  }

  private async pull(): Promise<Pulled<Message>> {
    for (;;) {
      const queued = this.queued.shift();
      if (queued) {
        this.booted = true;
        return queued;
      }
      // The first frame waits on the boot budget; later frames on the
      // steady-state budget.
      const timeoutMs = this.booted
        ? FRAME_TIMEOUT_MS
        : this.bootDeadline - Date.now();
      if (timeoutMs <= 0) return "timeout";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = this.reader.read();
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      let result: Awaited<typeof read> | "timeout";
      try {
        result = await Promise.race([read, timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (result === "timeout") return "timeout";
      if (result.done) return "closed";
      this.buffer = Buffer.concat([this.buffer, Buffer.from(result.value)]);
      this.pump();
    }
  }

  private pump(): void {
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer
        .subarray(bodyStart, bodyStart + length)
        .toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + length);
      this.queued.push(JSON.parse(body) as Message);
    }
  }
}
