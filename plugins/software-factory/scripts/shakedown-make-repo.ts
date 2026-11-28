#!/usr/bin/env bun
/**
 * `bootstrap/shakedown/make-repo.sh`'s entry: the logic lives in
 * `src/cli/commands/shakedown.ts`. Usage: bun scripts/shakedown-make-repo.ts
 * <dest-dir>
 */
import {
  makeShakedownRepo,
  ShakedownError,
} from "../src/cli/commands/shakedown.js";

if (import.meta.main) {
  try {
    const dest = process.argv[2];
    if (!dest) {
      console.error("usage: make-repo.sh <dest-dir>");
      process.exit(1);
    }
    console.log(makeShakedownRepo({ dest }));
  } catch (err) {
    if (err instanceof ShakedownError) {
      console.error(err.message);
      process.exit(err.exitCode);
    }
    console.error((err as Error).message);
    process.exit(1);
  }
}
