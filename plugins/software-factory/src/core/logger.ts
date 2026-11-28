/**
 * The one logger: loglevel owns the level gate, the console methods stay the
 * sinks so a run log tee and a redirected stdout see the same lines.
 */

import log from "loglevel";
import type { LogLevel } from "./logger-types.js";

export type { LogLevel } from "./logger-types.js";

const LOG_LEVELS: readonly LogLevel[] = [
  "debug",
  "info",
  "warn",
  "error",
  "silent",
];

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/** `info` keeps every line the CLI printed before levels existed. */
export function setLogLevel(level: LogLevel): void {
  log.setLevel(level, false);
}

log.methodFactory = (methodName) => {
  return (...args: unknown[]) => {
    // Resolve the sink per line: a test capture or the run-log tee may replace it.
    const sink =
      methodName === "error"
        ? console.error
        : methodName === "warn"
          ? console.warn
          : console.log;
    sink.apply(console, args);
  };
};
log.setLevel("info", false);

export const logger = {
  debug: (...args: unknown[]) => log.debug(...args),
  info: (...args: unknown[]) => log.info(...args),
  warn: (...args: unknown[]) => log.warn(...args),
  error: (...args: unknown[]) => log.error(...args),
};
