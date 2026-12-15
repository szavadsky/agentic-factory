/**
 * Flake accounting for the tests gate runner: the sweep-red cases a green
 * retry turned green, recorded with the retry's wall and host load.
 */
import os from "node:os";
import type { ParsedJunit } from "../src/core/checks/junit.js";

/** One test the sweep failed and the retry passed. */
export interface FlakeRecord {
  file: string;
  test: string;
  /** Wall seconds of the retry that cleared it. */
  wall: number;
  /** Host 1-minute load average when the retry ended. */
  load: number;
}

/** The sweep-red cases the retry turned green, with the retry's wall and load. */
export function recoveredFlakes(
  sweep: ParsedJunit | undefined,
  retry: ParsedJunit | undefined,
  wall: number,
  normalizeFile: (file: string) => string,
): FlakeRecord[] {
  const passed = new Set(
    (retry?.cases ?? []).flatMap((c) =>
      c.status === "pass" && c.file
        ? [`${normalizeFile(c.file)}\0${c.name}`]
        : [],
    ),
  );
  const load = os.loadavg()[0] ?? 0;
  return (sweep?.cases ?? []).flatMap((c) => {
    if (c.status !== "fail" || !c.file) return [];
    const file = normalizeFile(c.file);
    return passed.has(`${file}\0${c.name}`)
      ? [{ file, test: c.name, wall, load }]
      : [];
  });
}
