/**
 * One process-level wrapper for a whole run. `args` are the wrapper's own
 * flags (namespace and mount arguments); the wrapped command
 * follows a `--` separator, so a wrapper that takes its program after `--`
 * accepts every child the run starts.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { SandboxCommand } from "./os/index.js";

const active = new AsyncLocalStorage<SandboxCommand | undefined>();

/** Runs `fn` in the sandbox the run configured; nested async work inherits it. */
export function runInSandbox<T>(
  sandbox: SandboxCommand | undefined,
  fn: () => T,
): T {
  return active.run(sandbox, fn);
}

/** The wrapper active in this async context, when the run configured one. */
export function currentSandbox(): SandboxCommand | undefined {
  return active.getStore();
}
