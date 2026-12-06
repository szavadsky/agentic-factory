import { z } from "zod";
import type { CicdSkipEntry } from "./cicd-repair-types.js";
import type { Hold } from "./mailbox.js";
import type { FlowDefinition, StepRecord, TaskFile } from "./types.js";

/** File name in `goalDir` persisting the failure-identity ledger across launches. */
export const GATE_LEDGER_FILE = "gate-identity-ledger.json";

/** Owner id prefix for dev-raised CI/CD concerns routed to the architect. */
export const CICD_CONCERN_OWNER_PREFIX = "cicd:";

export function cicdConcernOwnerId(concernSeq: number): string {
  return `${CICD_CONCERN_OWNER_PREFIX}${concernSeq}`;
}

export const gateLedgerOwnerKindSchema = z.enum([
  "concern",
  "task",
  "debt",
  "hold",
  "baseline",
]);

export const gateLedgerOwnerSchema = z.object({
  kind: gateLedgerOwnerKindSchema,
  id: z.string().min(1),
});
export type GateLedgerOwner = z.infer<typeof gateLedgerOwnerSchema>;

export const gateLedgerStateSchema = z.enum(["open", "resolved"]);

export const gateLedgerEntrySchema = z.object({
  gate: z.string().min(1),
  fingerprint: z.string().min(1),
  state: gateLedgerStateSchema,
  owner: gateLedgerOwnerSchema.optional(),
  /** True when derived from unstructured output/message rather than a stable rule or testId. */
  unstructured: z.boolean().optional(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  lastRoutedAt: z.string().optional(),
  resolvedAt: z.string().optional(),
  routeCount: z.number().int().nonnegative(),
  seenCount: z.number().int().nonnegative(),
  /** Red→green rerun flips observed for this identity; quarantine at FLIP_QUARANTINE_THRESHOLD. */
  flipCount: z.number().int().nonnegative().optional(),
  lastFlipAt: z.string().optional(),
  lastRoutedSeq: z.number().int().nonnegative().optional(),
  lastRoutedIteration: z.number().int().nonnegative().optional(),
  resolvedSeq: z.number().int().nonnegative().optional(),
  /** True when resolved because the gate passed cleanly, rather than superseded by another red line. */
  resolvedByPass: z.boolean().optional(),
  label: z.string().optional(),
});
export type GateLedgerEntry = z.infer<typeof gateLedgerEntrySchema>;

export const gateIdentityLedgerSchema = z.object({
  version: z.literal(1),
  entries: z.array(gateLedgerEntrySchema),
});
export type GateIdentityLedger = z.infer<typeof gateIdentityLedgerSchema>;

export interface GateFailureIdentity {
  gate: string;
  fingerprint: string;
  unstructured: boolean;
  label?: string;
}

export interface ReconcileLedgerContext {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  holds: readonly Hold[];
  skips: readonly CicdSkipEntry[];
  flows?: Record<string, FlowDefinition>;
  now?: string;
}
