/** Public shapes for launch-scoped owner-only faults and disk recovery. */

export type OwnerOnlyFaultKind = "disk-full" | "auth-logged-out";

export interface OwnerOnlyFault {
  kind: OwnerOnlyFaultKind;
  /** Single operator-facing message naming what is wrong and what to do. */
  message: string;
  /** Affected filesystem path, alias, or leg summary. */
  target: string;
  /** Epoch ms when the fault was first recorded for this launch. */
  at: number;
}

export type DiskFullRecovery =
  | { recovered: true; fault?: undefined; removed: string[] }
  | { recovered: false; fault?: undefined; removed: string[] }
  | { recovered: false; fault: OwnerOnlyFault; removed: string[] };
