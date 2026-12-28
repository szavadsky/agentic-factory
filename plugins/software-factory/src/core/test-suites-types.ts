/** One named test suite: the files it owns and their per-case hang bound. */
export interface TestSuite {
  name: string;
  /** One line: the behaviour the suite's tests pin. */
  description: string;
  /** Per-case timeout of the suite's files (test/setup/hang-bound.ts). */
  hangBoundSec: number;
  /** Package-relative, forward-slash paths of the suite's test files. */
  files: string[];
}
