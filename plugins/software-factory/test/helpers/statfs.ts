import type fs from "node:fs";

export const MIB = 1024 * 1024;
export const GIB = 1024 * MIB;

/** A statfs result with `freeBytes` free. */
export function statfsBytes(
  freeBytes: number,
): ReturnType<typeof fs.statfsSync> {
  return {
    bavail: BigInt(Math.floor(freeBytes / MIB)),
    bsize: BigInt(MIB),
  } as ReturnType<typeof fs.statfsSync>;
}
