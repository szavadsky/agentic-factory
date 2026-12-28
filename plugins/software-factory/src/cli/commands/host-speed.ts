/** `factory host-speed`: measure host speed for test limits. */

import {
  formatHostSpeedLine,
  measureHostSpeed,
} from "../../core/host-speed.js";
import { logger } from "../../core/logger.js";
import type { ParsedArgs } from "../dispatch/types.js";

/** Measures process start, disk write (fsync), and git commit; prints slowdown >= 1. */
export async function hostSpeedCommand(parsed: ParsedArgs): Promise<number> {
  const measurement = await measureHostSpeed();
  logger.info(
    parsed.json
      ? JSON.stringify(measurement, null, 2)
      : formatHostSpeedLine(measurement),
  );
  return 0;
}
