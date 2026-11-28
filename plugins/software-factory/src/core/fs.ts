/** Filesystem error predicates shared by the store, run log and records code. */

/** Whether a thrown error is a path that does not exist. */
export function isENOENT(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}
