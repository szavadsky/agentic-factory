/** Console streams a capture can redirect. */
export type ConsoleStream = "log" | "error" | "warn";

type ConsoleWrite = (...args: unknown[]) => void;

interface InstalledCapture {
  stream: ConsoleStream;
  wrapper: ConsoleWrite;
  previous: ConsoleWrite;
}

const installed: InstalledCapture[] = [];

function restore(capture: InstalledCapture): void {
  // Only undo our own wrapper: a timed-out test's late finally must not
  // clobber the capture a later test installed.
  if (console[capture.stream] !== capture.wrapper) return;
  console[capture.stream] = capture.previous;
  const index = installed.indexOf(capture);
  if (index >= 0) installed.splice(index, 1);
}

/**
 * Restores every console stream a capture still holds. A timed-out test
 * abandons its await, so its finally can run late or never; the preload hook
 * in `test/setup/console-cleanup.ts` calls this in `afterEach` so a capture
 * cannot outlive the test that installed it in any file of the run.
 */
export function releaseConsoleCaptures(): void {
  if (installed.length === 0) return;
  for (const capture of [...installed].reverse()) restore(capture);
}

export interface ConsoleCapture {
  /** One stream's captured lines, joined with newlines. */
  text(stream: ConsoleStream): string;
  /** Captured lines across all captured streams, in call order. */
  lines(): string[];
  /** Restores the streams this capture still holds. */
  release(): void;
}

/** Captures the named console streams until `release` or the test ends. */
export function captureConsole(
  streams: readonly ConsoleStream[],
): ConsoleCapture {
  const entries: Array<{ stream: ConsoleStream; line: string }> = [];
  const mine: InstalledCapture[] = [];
  for (const stream of streams) {
    const previous = console[stream];
    const wrapper: ConsoleWrite = (...args: unknown[]) => {
      entries.push({ stream, line: args.map(String).join(" ") });
    };
    console[stream] = wrapper;
    const capture: InstalledCapture = { stream, wrapper, previous };
    installed.push(capture);
    mine.push(capture);
  }
  return {
    text: (stream) =>
      entries
        .filter((entry) => entry.stream === stream)
        .map((entry) => entry.line)
        .join("\n"),
    lines: () => entries.map((entry) => entry.line),
    release: () => {
      for (const capture of [...mine].reverse()) restore(capture);
    },
  };
}
