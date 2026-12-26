/**
 * The Windows kill types: the native tree-kill binding carried in a type
 * module so the implementation never declares the shape tests inject
 * against.
 */

/** The native tree-kill binding; tests inject fakes instead of the library. */
export interface WindowsKillSymbols {
  /**
   * Terminates `pid` only while its creation FILETIME still equals
   * `createTicks`; zero ticks is unknown and terminates unconditionally.
   */
  terminateProcess(pid: number, createTicks: bigint): boolean;
}
