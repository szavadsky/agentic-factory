/**
 * Reviewer default: the first two reviews may request changes; the third is
 * the last call. A leaf module: derive reads it at init, inside the review
 * import cycle, so it must import nothing from the kernel.
 */
export const DEFAULT_CHANGE_REQUESTS = 2;
