/** Types for the host-fault fingerprint epoch (see infra-fingerprint). */
import type { InfraHandling, InfraIncident } from "./infra-types.js";

/** One host fault's verdict in this launch's epoch, and the handling it spent. */
export interface HostFaultVerdict {
  fingerprint: string;
  incident: InfraIncident;
  /** The effective handling the first application decided; absent until applied. */
  handling?: InfraHandling;
  reason?: string;
  /** Whether an escalation concern was already forwarded for this fingerprint. */
  concernForwarded?: boolean;
}
