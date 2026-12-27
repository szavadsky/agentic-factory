/**
 * The acpx run-config shapes, inferred from the zod schemas the config module
 * declares, so the schema stays the one source of truth.
 */

import type { z } from "zod";
import type { acpxConfigSchema, acpxUsageFieldsSchema } from "./config.js";

export type AcpxUsageFields = z.infer<typeof acpxUsageFieldsSchema>;
export type AcpxConfig = z.infer<typeof acpxConfigSchema>;

/**
 * Effective config after the harness entry's opaque `options` are merged in:
 * `args` run before the agent selection, `env` is added to the acpx children,
 * and each `envAppend` entry's values are appended to the named env var.
 */
export type AcpxRunConfig = AcpxConfig & {
  args?: string[];
  env?: Record<string, string>;
  envAppend?: Record<string, string[]>;
  /** Rendered harness config files by name, for `{config.<name>}` in the agent command. */
  configPaths?: Record<string, string>;
  /** Arguments after the raw agent command, passed on as they are. */
  agentArgs?: readonly string[];
};

/** Harness configuration carried through `TurnRequest.opaque`. */
export type AcpxTurnOpaque = AcpxConfig;

/** What a raw agent command is resolved from. */
export type RawAgent = Pick<AcpxRunConfig, "agent" | "agentArgs" | "packages">;
