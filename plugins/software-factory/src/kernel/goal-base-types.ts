/** Whether a branch exists: found, confirmed missing, or an unreadable probe. */

export type BaseBranchProbe =
  | { kind: "found"; commit: string }
  | { kind: "missing" }
  | { kind: "unknown"; reason: string };
