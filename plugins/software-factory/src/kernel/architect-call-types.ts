/** The tech lead's call for the architect. */

export interface PendingCall {
  consult: "brief" | "full";
  ask: string;
  /** Concerns he left to the architect, each with his reason. */
  concerns: readonly { id: string; reason: string }[];
}
