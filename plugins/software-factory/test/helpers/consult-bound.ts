/** Dispatch options with an unlimited per-epic consult bound, for tests that do not exercise the bound. */
export const noBound = {
  consultBound: { hasUnit: () => true, spend: () => {} },
};
