import { z } from "zod";

/** Effort as a live acpx session config option plus optional model-id suffix split. */
const acpxEffortSchema = z
  .object({
    configId: z.string().min(1),
    /** Base model ids whose `-<level>` suffix splits to effort. */
    modelBases: z.record(z.string(), z.array(z.string().min(1))).optional(),
  })
  .strict();

/** Token field aliases on the prompt result usage object. */
export const acpxUsageFieldsSchema = z
  .object({
    input: z.array(z.string().min(1)).optional(),
    cacheRead: z.array(z.string().min(1)).optional(),
    cacheWrite: z.array(z.string().min(1)).optional(),
    output: z.array(z.string().min(1)).optional(),
    thought: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** Model names the harness resolves itself, such as its own role names. */
const acpxAliasesSchema = z
  .object({
    /** Leading text that marks a configured model id as such a name. */
    prefix: z.string().min(1),
    /** Arguments that start the agent on the name; `{model}` is the configured id. */
    args: z.array(z.string().min(1)).min(1),
    /**
     * Command printing the names the harness knows as JSON. Required because a
     * harness may serve its default model for a name it does not know.
     */
    known: z
      .object({
        command: z.array(z.string().min(1)).min(1),
        /** Dotted key of the object or list holding the names without the prefix. */
        at: z.string().min(1).optional(),
      })
      .strict(),
  })
  .strict();

const acpxUsageSchema = z
  .object({
    cache: z.boolean().optional(),
    fields: acpxUsageFieldsSchema.optional(),
    /**
     * Adapter slash command whose reply carries the session's cumulative token
     * totals. Agents whose prompt result has no usage need `/session` here
     * (acpx-verify.md §1).
     */
    command: z
      .string()
      .min(2)
      .regex(
        /^\//,
        "usage command must be an adapter slash command (leading /)",
      )
      .optional(),
  })
  .strict();

/**
 * One acpx harness binding from the run config, no code. `agent` is the
 * positional subcommand, or the raw `--agent` command when `raw` is set;
 * process `args`/`env` ride the harness entry's opaque `options`.
 * Justification: the owner's no-code rule.
 */
export const acpxConfigSchema = z
  .object({
    agent: z.string().min(1),
    raw: z.boolean().optional(),
    /**
     * npm packages by the executable they ship. A raw agent whose executable is
     * listed here and not installed runs from the package's latest release
     * through `bun x`.
     */
    packages: z.record(z.string(), z.string().min(1)).optional(),
    /**
     * The agent accepts `/compact` as a slash command. Declared per harness
     * because ACP reports compaction but has no request for it; the verified
     * set is recorded in config/acpx-verify.md.
     */
    compact: z.boolean().optional(),
    /**
     * A loaded session accepts a model switch. Defaults true; `false` only
     * where a probe found the agent refuses it (config/acpx-verify.md).
     */
    resumeAcrossModels: z.boolean().optional(),
    effort: acpxEffortSchema.optional(),
    aliases: acpxAliasesSchema.optional(),
    /**
     * The agent answers a steer while a tool call runs. Absent, a silent open
     * tool call is never probed: the agent would read the question only after
     * the call, when it can end the turn on the stale answer.
     */
    answersDuringTools: z.boolean().optional(),
    usage: acpxUsageSchema.optional(),
    /** Extra writable state directories this agent needs inside a sandbox. */
    stateDirs: z.array(z.string().min(1)).optional(),
  })
  .strict();

export type {
  AcpxConfig,
  AcpxRunConfig,
  AcpxTurnOpaque,
  AcpxUsageFields,
} from "./config-types.js";
