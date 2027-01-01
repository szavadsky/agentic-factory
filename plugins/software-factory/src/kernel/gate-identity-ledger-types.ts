import { z } from "zod";
import type { CicdSkipEntry } from "./cicd-repair-types.js";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import type { Hold } from "./mailbox.js";
import type { FlowDefinition, StepRecord, TaskFile } from "./types.js";

/** File name in `goalDir` persisting the failure-identity ledger across launches. */
export const GATE_LEDGER_FILE = "gate-identity-ledger.json";

/** Owner id prefix for dev-raised CI/CD concerns routed to the architect. */
export const CICD_CONCERN_OWNER_PREFIX = "cicd:";

/** Red→green rerun flips at/after which an identity is quarantined as flaky. Moved from flaky.ts. */
export const FLIP_QUARANTINE_THRESHOLD = 2;

export function cicdConcernOwnerId(concernSeq: number): string {
  return `${CICD_CONCERN_OWNER_PREFIX}${concernSeq}`;
}

const gateLedgerOwnerKindSchema = z.enum([
  "concern",
  "task",
  "debt",
  "hold",
  "baseline",
]);

const gateLedgerOwnerSchema = z.object({
  kind: gateLedgerOwnerKindSchema,
  id: z.string().min(1),
});
export type GateLedgerOwner = z.infer<typeof gateLedgerOwnerSchema>;

const gateLedgerStateSchema = z.enum(["open", "resolved"]);

const gateLedgerEntrySchema = z.object({
  gate: z.string().min(1),
  fingerprint: z.string().min(1),
  repo: z.string().optional(),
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
  /** True when quarantined as flaky after reaching FLIP_QUARANTINE_THRESHOLD flips. */
  flaky: z.boolean().optional(),
  /** flipCount at the start of the current flip episode, used to count flips within the episode. */
  flipEpisodeBase: z.number().int().nonnegative().optional(),
  /** Monotonic number of the current flip episode for this identity. */
  flipEpisode: z.number().int().nonnegative().optional(),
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
  repo?: string;
  unstructured: boolean;
  label?: string;
}

export interface ReconcileLedgerContext {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  holds: readonly Hold[];
  skips: readonly CicdSkipEntry[];
  /** Repo gate catalog for derivation; without it incident derivation applies no matching-green closure. */
  gateCatalog?: DevCicdGateCatalog;
  flows?: Record<string, FlowDefinition>;
  now?: string;
}
