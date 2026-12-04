/** The alias check's public context: the catalog probe, the live auth probe and the shared findings state. */

import type {
  AuthFault,
  AuthProbe,
  Harness,
  ModelProbe,
} from "../../harness/types.js";
import type { Finding } from "../findings.js";
import type { ConfigFiles } from "../types.js";

/** Tells pre-flight whether a harness lists a model; omitted for fake harnesses. */
export type ModelCatalog = (harness: string, model: string) => Promise<boolean>;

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
}

/** One configured leg paired with its auth verdict. */
export interface AliasLeg {
  key: string;
  harness: string;
  model: string;
  auth?: LegAuth;
}

/** One alias's literal fallback legs and the alias ladders its fallbacks name. */
export interface FallbackScan {
  legs: AliasLeg[];
  refs: string[];
}

export interface AliasContext {
  findings: Finding[];
  files: ConfigFiles;
  harnesses: ReadonlyMap<string, Harness>;
  catalog?: ModelCatalog;
  unavailable: ReadonlySet<string>;
  modelCache: Map<string, Promise<boolean>>;
  probeCache: Map<string, Promise<ModelProbe>>;
  authCache: Map<string, Promise<AuthProbe>>;
}
