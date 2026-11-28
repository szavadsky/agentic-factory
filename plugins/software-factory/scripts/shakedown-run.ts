#!/usr/bin/env bun
/**
 * `bootstrap/shakedown/run.sh`'s entry: the logic lives in
 * `src/cli/commands/shakedown.ts`. Usage: bun scripts/shakedown-run.ts
 * [target-dir]
 */
import path from "node:path";
import { runShakedown, ShakedownError } from "../src/cli/commands/shakedown.js";

if (import.meta.main) {
  try {
    const shakedownDir = path.resolve(
      path.dirname(import.meta.path),
      "../../../bootstrap/shakedown",
    );
    const code = runShakedown({
      shakedownDir,
      target: process.argv[2],
    });
    process.exit(code);
  } catch (err) {
    if (err instanceof ShakedownError) {
      console.error(err.message);
      process.exit(err.exitCode);
    }
    console.error((err as Error).message);
    process.exit(1);
  }
}
