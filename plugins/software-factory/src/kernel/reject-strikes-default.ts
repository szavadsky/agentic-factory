/**
 * Review-reject default: the first reject starts another fix round; the
 * second parks `review-rejected`. A leaf module: settle and the reducer read
 * it through the strike predicate, so it must import nothing from the kernel.
 */
export const DEFAULT_REJECT_STRIKES = 2;
