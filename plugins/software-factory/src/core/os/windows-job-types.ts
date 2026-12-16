/**
 * The Windows job types: the kernel32 job surface carried in a type module
 * so the implementation never declares the shape tests inject against.
 */

/** A job handle; the FFI layer passes it as a pointer. */
export type JobHandle = number;

/** The kernel32 job surface; tests inject fakes instead of the library. */
export interface WindowsJobSymbols {
  createJobObject(): JobHandle;
  setKillOnJobClose(job: JobHandle): boolean;
  /** Assigns an already-open process handle (a just-created suspended process). */
  assignHandle(job: JobHandle, processHandle: JobHandle): boolean;
  assignedPids(job: JobHandle): number[] | undefined;
  terminateJobObject(job: JobHandle): boolean;
  closeHandle(job: JobHandle): void;
  lastError(): number;
}
