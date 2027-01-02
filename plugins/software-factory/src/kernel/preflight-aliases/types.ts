/** The alias check's public context: the live model and auth probes and their leg verdicts. */
import type {
  AuthFault,
  AuthProbe,
  Harness,
  ModelProbe,
  ProbeAnswers,
} from "../../harness/types.js";
import type { Finding } from "../findings.js";
import type { ConfigFiles } from "../types.js";

/** Verdict of a leg's live credential probe. */
export type LegAuth =
  | { status: "live" }
  | { status: "unprobed" }
  | { status: "failed"; message: string; fault: AuthFault };

/** A non-fatal probe failure: the launch proceeds on the configured chain. */
export interface PreflightWarning {
  alias: string;
  /** The config key of the leg, e.g. `aliases.pm` or `aliases.pm.fallbacks.0`. */
  leg: string;
  primary: boolean;
  message: string;
  /** Auth fault classification when this warning came from an auth probe. */
  fault?: AuthFault;
  /** Harness id of the warned leg when available. */
  harness?: string;
  /** Model id of the warned leg when available. */
  model?: string;
}

/** One confirmed-dead or uncertain outcome on a leg. */
export interface LegIssue {
  kind: "dead" | "uncertain";
  /** The config key the issue is reported against. */
  key: string;
  message: string;
  /** Whether this issue is reported as its own warning finding. */
  warn: boolean;
}

/** One configured leg paired with its probe verdict. */
export interface AliasLeg {
  key: string;
  harness: string;
  model: string;
  auth?: LegAuth;
  issues: LegIssue[];
}

/** A fallback tier that reuses another alias's whole ladder. */
export interface FallbackRef {
  alias: string;
  key: string;
}

/** One alias's literal fallback legs and the alias ladders its fallbacks name. */
export interface FallbackScan {
  legs: AliasLeg[];
  refs: FallbackRef[];
}

export interface AliasContext {
  files: ConfigFiles;
  harnesses: ReadonlyMap<string, Harness>;
  unavailable: ReadonlySet<string>;
  probeCache: Map<string, Promise<ModelProbe>>;
  authCache: Map<string, Promise<AuthProbe>>;
  legProbeCache: Map<string, Promise<ProbeAnswers>>;
}

/** The findings and non-fatal warnings produced while resolving an alias. */
export interface AliasResolution {
  /** Findings raised by the alias check. */
  findings: Finding[];
  /** Non-fatal probe failures that still allow the launch to proceed. */
  warnings: PreflightWarning[];
}

/** The outcome of checking a configured model and its effort support. */
export interface CheckedModel {
  /** Whether the model passed the check. */
  ok: boolean;
  /** The effort levels the model supports, when known (`null` when unsupported). */
  effort?: readonly string[] | null;
  /** The model-specific effort value, when present. */
  modelEffort?: string;
  /** The leg issue explaining a failed check, when present. */
  issue?: LegIssue;
}
