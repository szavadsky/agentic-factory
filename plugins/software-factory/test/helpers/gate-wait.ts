import fs from "node:fs";
import path from "node:path";

/** Return the `at` timestamp of the first start event in gate budget wait logs. */
function waitLogStartAt(dir: string): number | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith("factory-gate-budget-")
    ) {
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, entry.name, "waits.jsonl"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // Ignore any trailing line without a newline (still being appended).
    const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
    for (const line of complete.split("\n")) {
      if (!line) continue;
      const event = JSON.parse(line) as { at?: number; phase?: string };
      if (event.phase === "start" && typeof event.at === "number") {
        return event.at;
      }
    }
  }
  return undefined;
}

/** Release slots `delayMs` after the first wait-start event is logged. */
export function releaseWhenWaitStarts(
  scratchDir: string,
  delayMs: number,
  release: () => void,
): () => void {
  const deadline = Date.now() + 30_000;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = (): void => {
    if (cancelled) return;
    const startAt = waitLogStartAt(scratchDir);
    if (startAt !== undefined) {
      timer = setTimeout(
        () => {
          if (!cancelled) release();
        },
        Math.max(0, startAt + delayMs - Date.now()),
      );
      return;
    }
    if (Date.now() >= deadline) return;
    timer = setTimeout(poll, 25);
  };
  poll();
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
