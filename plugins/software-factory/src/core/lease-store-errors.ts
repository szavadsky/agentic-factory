/** Error classes raised by `acquireLease`. */

import { formatWaitReasons } from "./lease-resources.js";
import type {
  LeaseStoreStatus,
  UnmeetableMinimum,
} from "./lease-store-types.js";

type WaitingForReason = NonNullable<
  LeaseStoreStatus["waiting"][number]["waitingFor"]
>[number];

/** Raised when `acquireLease` is cancelled via `AbortSignal` while waiting. */
export class LeaseAbortedError extends Error {
  constructor() {
    super("lease wait aborted");
    this.name = "LeaseAbortedError";
  }
}

/** Raised when a requested resource minimum exceeds this machine's total capacity. */
export class LeaseImpossibleMinimumError extends Error {
  readonly issues: readonly UnmeetableMinimum[];

  constructor(issues: readonly UnmeetableMinimum[]) {
    super(
      `lease resource minimum cannot be met on this machine: ${issues
        .map((issue) => issue.message)
        .join("; ")}`,
    );
    this.name = "LeaseImpossibleMinimumError";
    this.issues = issues;
  }
}

/** Raised when `acquireLease` exceeds `waitLimitMs` while waiting in the queue. */
export class LeaseWaitTimeoutError extends Error {
  readonly waitLimitMs: number;
  readonly status: LeaseStoreStatus;
  readonly waitingFor: readonly WaitingForReason[];

  constructor(waitLimitMs: number, status: LeaseStoreStatus, leaseId?: number) {
    const conflicts = status.conflicts
      .map(
        (c) =>
          `${c.scope}:${c.name} effective max ${c.effectiveMax} (${c.declarations
            .map((d) => `${d.max} in ${d.declaredIn}`)
            .join(", ")})`,
      )
      .join("; ");
    const entry =
      leaseId !== undefined
        ? status.waiting.find((w) => w.id === leaseId)
        : status.waiting[0];
    const waitingFor: WaitingForReason[] = [...(entry?.waitingFor ?? [])];
    const waiting =
      waitingFor.length > 0
        ? `; waiting for: ${formatWaitReasons(waitingFor)}`
        : "";
    const conflictSuffix =
      conflicts.length > 0 ? `; conflicts: ${conflicts}` : "";
    super(
      `lease wait timed out after ${waitLimitMs}ms${waiting}${conflictSuffix}`,
    );
    this.name = "LeaseWaitTimeoutError";
    this.waitLimitMs = waitLimitMs;
    this.status = status;
    this.waitingFor = waitingFor;
  }
}

/** Raised when a held lease's store row disappears before release. */
export class LeaseLostError extends Error {
  readonly leaseId: number;

  constructor(leaseId: number, detail = "row vanished from the lease store") {
    super(`lease ${leaseId} lost: ${detail}`);
    this.name = "LeaseLostError";
    this.leaseId = leaseId;
  }
}
