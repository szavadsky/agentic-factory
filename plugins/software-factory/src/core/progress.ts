/** Progress lines for operations slow enough to look hung. */

import { logger } from "./logger.js";

const REPORT_EVERY_MS = 30_000;

interface ReportOptions {
  /** Where the operation stands, appended to every line. */
  position?: () => string;
  /** A run shorter than this logs no closing line. */
  quietUnderMs?: number;
}

/**
 * Runs `run`, logging `<label>: still running after Ns` every 30 s and
 * `<label>: took Ns` once it ends, however it ends.
 */
export async function reportSlow<T>(
  label: string,
  run: () => Promise<T>,
  options: ReportOptions = {},
): Promise<T> {
  const started = performance.now();
  const line = (verb: string): string => {
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const position = options.position ? ` (${options.position()})` : "";
    return `${label}: ${verb} ${seconds}s${position}`;
  };
  const tick = setInterval(
    () => logger.info(line("still running after")),
    REPORT_EVERY_MS,
  );
  try {
    return await run();
  } finally {
    clearInterval(tick);
    if (performance.now() - started >= (options.quietUnderMs ?? 0))
      logger.info(line("took"));
  }
}
