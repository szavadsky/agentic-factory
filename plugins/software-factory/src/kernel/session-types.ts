/** The session policy a process config names, and the launch facts it reads. */
import type { ArchitectReason, PlanCheckOrigin } from "./types.js";

export type SessionPolicies = Record<string, SessionCondition[]>;

export interface SessionCondition {
  newIteration?: boolean;
  parity?: "even" | "odd";
  scope?: "goal" | "epic";
  reason?: ArchitectReason;
  reviewer?: string;
  origin?: PlanCheckOrigin;
  dagExhausted?: boolean;
}

export interface SessionLaunch {
  step: string;
  iteration: number;
  epic?: string;
  reason?: ArchitectReason;
  reviewer?: string;
  origin?: PlanCheckOrigin;
  dagExhausted?: boolean;
}
