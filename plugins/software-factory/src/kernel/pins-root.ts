/**
 * Where pinned builds live: promote writes them under this root and a launch
 * reads them from it. Dependency-free (node builtins plus the env helper), so
 * a promotion can resolve the root before its install created zod or yaml in
 * the pin.
 */

import os from "node:os";
import path from "node:path";
import { envOr } from "../core/env.js";

/** FACTORY_PIN_ROOT when non-empty, else ~/.local/share/factory/pins. */
export function pinsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(
    envOr(
      env,
      "FACTORY_PIN_ROOT",
      path.join(os.homedir(), ".local/share/factory/pins"),
    ),
  );
}
