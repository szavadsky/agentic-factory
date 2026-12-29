/**
 * Reviewer default: the first two reviews may request changes; the third is
 * the last call. A leaf module: derive reads it at init, inside the review
 * import cycle, so it must import nothing from the kernel.
 */
export const DEFAULT_CHANGE_REQUESTS = 2;

/**
 * Total calls a change-request bound allows — one per accepted change request
 * plus the last call; the one place review rounds, checks fixes and
 * stopped-task settler calls derive their limit from a bound.
 */
export function callLimitForBound(bound: number): number {
  return bound + 1;
}
