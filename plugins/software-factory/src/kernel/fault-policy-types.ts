/** Public shapes for the unified launch-scoped fault policy. */

export type FaultKind = "turn" | "gate" | "setup" | "probe";

export interface FaultTarget {
  kind: FaultKind;
  /** Identifies the failing leg, gate, setup step, or probe within the launch. */
  target: string;
  /** Raw fault evidence; normalised before consecutive-fault comparison. */
  signature: string;
}

export type FaultConsultOutcome = "fixed" | "down" | "cancelled";

export type FaultAction =
  | {
      action: "retry";
      delayMs: number;
      attempt: number;
      key: string;
    }
  | {
      action: "consult-infra";
      key: string;
      attempt: number;
    }
  | {
      action: "wait";
      key: string;
      attempt: number;
    }
  | {
      action: "mark-down";
      key: string;
      notify: boolean;
      reason: string;
    };

export interface MarkedDownFault {
  kind: FaultKind;
  target: string;
  signature: string;
  reason: string;
  at: number;
}

export interface EmptyDeliveryResult {
  count: number;
  replaced: boolean;
  notified: boolean;
}
