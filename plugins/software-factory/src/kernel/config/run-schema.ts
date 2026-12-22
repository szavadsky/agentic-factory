/** Process, fallback, alias, harness and run schemas. */

import { z } from "zod";
import { acpxConfigSchema } from "../../harness/acpx/config.js";
import { CACHE_TTLS } from "../../harness/types.js";
import { DEFAULT_POOL_RESET_MINUTES } from "../quota-pools.js";
import { DEFAULT_HIERARCHY_DEPTH } from "../types.js";
import {
  architectureOverrideSchema,
  architectureSchema,
  boundaryOverrideSchema,
  boundarySchema,
  DEFAULT_INGESTION_STEPS,
  flowSchema,
  hierarchyOverrideSchema,
  hierarchySchema,
  ingestionSchema,
  taskTypeGroupSchema,
  taskTypeSchema,
  timeoutsSchema,
} from "./flow-schema.js";
import { DEFAULT_PM_FLOW, pmSchema } from "./pm-schema.js";
import { projectTypeSchema } from "../project-types.js";
import { slowFastModeSchema } from "../slow-fast-mode.js";
import { semaphoreDeclarationsSchema } from "./semaphore-schema.js";

/** Process layer: package default deep-merged with an optional repo override. */
const processObjectSchema = z
  .object({
    flows: z.record(z.string(), flowSchema).default({}),
    /** Group name -> when to issue the group's types; config order is render order. */
    taskTypeGroups: z.record(z.string(), taskTypeGroupSchema).default({}),
    taskTypes: z.record(z.string(), taskTypeSchema).default({}),
    /** Named semaphores the process layer owns: flow steps and agents reference them. */
    semaphores: semaphoreDeclarationsSchema,
    /** Step ids whose sandboxed turns read the kernel records root read-only; others see no records. */
    recordsGrant: z.array(z.string().min(1)).default([]),
    boundary: boundarySchema,
    /** The goal-start step sequence: the branch first, the classifier, then extra steps. */
    ingestion: ingestionSchema.default(DEFAULT_INGESTION_STEPS),
    /** The plan review flow that completes before the PM derives tasks. */
    architecture: architectureSchema,
    /** The PM stage's step list: the derive ladder and any turns around it. */
    pm: pmSchema.default(DEFAULT_PM_FLOW),
    /** Depth, the epic architect's prompt and the parallel-flow flag; depth 2 is the default. */
    hierarchy: hierarchySchema.default({
      depth: DEFAULT_HIERARCHY_DEPTH,
      allowParallelArchitectFlows: false,
      subarchitect: {
        prompt: "subarchitect",
        repairPrompt: "architect-repair",
        deliverable: "epic plan edit or stop decision",
      },
    }),
    /** Repair template a step renders when it names none. */
    repairPrompt: z.string().min(1).optional(),
    reminders: z.number().int().nonnegative().default(1),
    /** Task files past which the architect prompt suggests a saga; absent renders no reminder. */
    sagaTaskCount: z.number().int().positive().optional(),
    /** Wasted turns of one cause across iterations that call for a spike; defaults to 2. */
    wasteSpikeThreshold: z.number().int().positive().optional(),
    calibration: z.string().optional(),
    projectType: projectTypeSchema.optional(),
    /**
     * Process-layer prompt overlay dir; beats shipped prompts, loses to the
     * repo's `.factory/prompts/` and the run `promptsDir`. Relative paths
     * resolve from the repo root.
     */
    promptsDir: z.string().min(1).optional(),
    presets: z
      .record(
        z.string(),
        z
          .object({
            calibration: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

/** The group map is invisible to `taskTypeSchema`, so membership is checked on the whole bundle. */
export const processConfigSchema = processObjectSchema.superRefine(
  (process, ctx) => {
    for (const [name, type] of Object.entries(process.taskTypes)) {
      if (type.group in process.taskTypeGroups) continue;
      ctx.addIssue({
        code: "custom",
        message: `task type "${name}" names group "${type.group}", which is not declared in taskTypeGroups`,
        path: ["taskTypes", name, "group"],
      });
    }
  },
);

/**
 * A repo process override on its own: every top-level block the package
 * default already supplies is optional here, and boundary entries merge one by
 * one. The merged layer parses with `processConfigSchema`, so an override that
 * leaves a boundary step out still resolves the package default.
 */
export const processOverrideSchema = processObjectSchema.extend({
  boundary: boundaryOverrideSchema.optional(),
  architecture: architectureOverrideSchema.optional(),
  pm: pmSchema.optional(),
  hierarchy: hierarchyOverrideSchema.optional(),
  ingestion: ingestionSchema.optional(),
});

/** Run layer: not tracked; aliases, price ids, limits, session store, scout pin. */
const fallbackSchema = z.union([
  z
    .object({
      /** Run-config alias whose whole ladder this tier reuses. */
      alias: z.string().min(1),
    })
    .strict(),
  z
    .object({
      /** Harness id; defaults to the alias's harness. */
      harness: z.string().min(1).optional(),
      model: z.string().min(1),
      /** Effort level; absent means the harness default. */
      effort: z.string().min(1).optional(),
      /**
       * Quota pool this tier draws on; defaults to the alias's subscription
       * only when the tier keeps the primary's harness and model.
       */
      subscription: z.string().min(1).optional(),
      /**
       * Draws on the alias's subscription although the tier changes the
       * primary's harness or model; without either declaration such a tier is
       * keyed `harness+model`.
       */
      sharesPool: z.literal(true).optional(),
    })
    .strict()
    .refine(
      (fallback) =>
        fallback.subscription === undefined ||
        fallback.sharesPool === undefined,
      "fallback names both subscription and sharesPool; declare one",
    ),
]);

const aliasSchema = z
  .object({
    harness: z.string().min(1),
    model: z.string().min(1),
    effort: z.string().min(1).optional(),
    /** Quota pool this alias draws on; every named subscription bounds turns through an implicit max-1 semaphore unless declared. */
    subscription: z.string().min(1).optional(),
    fallbacks: z.array(fallbackSchema).default([]),
    /** Run-config alias the PM ladder climbs to after this alias's tier fails. */
    escalateTo: z.string().min(1).optional(),
    /** Per-alias tier bounds; override the step's per tier. */
    timeouts: timeoutsSchema.optional(),
  })
  .strict();

/**
 * A harness entry's compaction policy. An absent policy defaults on the harness
 * entry from the acpx verified marker: verified acpx → enabled, unverified
 * acpx → off. Disabling needs a recorded reason; enabling an unverified acpx
 * agent needs a reason.
 */
export const compactionSchema = z
  .object({
    /** Absent resolves from the entry default (acpx verified marker). */
    enabled: z.boolean().optional(),
    /** Why this harness does not compact; required when `enabled` is false. */
    reason: z.string().min(1).optional(),
    /**
     * Review rounds whose ended session is compacted. Absent compacts every
     * review round; non-review steps ignore the rule. Round numbers are 1-based.
     */
    reviewIterations: z.array(z.number().int().positive()).optional(),
    /** Slash command replacing `/compact` for acpx. */
    command: z
      .string()
      .min(2)
      .regex(
        /^\//,
        "compaction command must be an adapter slash command (leading /)",
      )
      .optional(),
  })
  .strict()
  .refine(
    (compaction) =>
      compaction.enabled !== false ||
      (compaction.reason !== undefined && compaction.reason.trim() !== ""),
    "compaction.reason is required when compaction is disabled",
  );

/**
 * A harness entry binds an adapter (`acpx`), overrides the executable a native
 * adapter runs (omp), or carries opaque adapter options; at least one is needed.
 */
export const harnessEntrySchema = z
  .object({
    acpx: acpxConfigSchema.optional(),
    /**
     * Executable the factory spawns: acpx for an acpx harness (a raw agent
     * names its own executable in `acpx.agent`), omp for the native adapter.
     * Absent resolves through PATH.
     */
    binary: z.string().min(1).optional(),
    /** Semaphore this harness's live sessions hold; names are global across layers. */
    semaphore: z.string().min(1).optional(),
    /**
     * Absent or partial policies inherit `enabled` from the acpx verified
     * marker (`acpx.compact: true` → on, otherwise off); non-acpx entries must
     * declare a policy with `enabled`, and may not set `command`.
     */
    compaction: compactionSchema.optional(),
    /**
     * Adapter-specific keys, opaque to the kernel except pre-flight's shape
     * check of the acpx `args`/`env`; omp merges the rest into its launch
     * overlay.
     */
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine(
    (entry) =>
      entry.acpx !== undefined ||
      entry.binary !== undefined ||
      entry.options !== undefined,
    "harness entry needs an acpx binding, a binary override or options",
  )
  .superRefine((entry, ctx) => {
    if (entry.compaction === undefined && entry.acpx === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["compaction"],
        message:
          "compaction policy is required for a harness entry without an acpx binding",
      });
    }
    if (
      entry.acpx === undefined &&
      entry.compaction !== undefined &&
      entry.compaction.enabled === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compaction", "enabled"],
        message:
          "compaction.enabled is required for a harness entry without an acpx binding",
      });
    }
    if (
      entry.compaction?.enabled === undefined &&
      entry.acpx?.compact !== true &&
      entry.compaction?.reason !== undefined &&
      entry.compaction.reason.trim() === ""
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compaction", "reason"],
        message: "compaction.reason is required when compaction is disabled",
      });
    }
    if (entry.acpx === undefined && entry.compaction?.command !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["compaction", "command"],
        message:
          "compaction.command applies only to an acpx harness entry; remove it",
      });
    }
    if (
      entry.acpx !== undefined &&
      entry.acpx.compact !== true &&
      entry.compaction?.enabled === true &&
      (entry.compaction.reason === undefined ||
        entry.compaction.reason.trim() === "")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compaction", "reason"],
        message:
          "compaction.reason is required to enable compaction on an acpx agent without acpx.compact: true",
      });
    }
  })
  .transform((entry) => {
    const verified = entry.acpx?.compact === true;
    const enabled = entry.compaction?.enabled ?? verified;
    const compaction = {
      ...entry.compaction,
      enabled,
      ...(!enabled && entry.compaction?.reason === undefined
        ? {
            reason:
              "acpx agent is not verified to accept /compact (acpx.compact is not true)",
          }
        : {}),
    };
    const acpx =
      compaction.enabled === true &&
      entry.acpx !== undefined &&
      entry.acpx.compact !== true
        ? { ...entry.acpx, compact: true }
        : entry.acpx;
    return {
      ...entry,
      ...(acpx !== undefined ? { acpx } : {}),
      compaction,
    };
  });

/** Base sandbox wrapper for harness spawns; per-turn binds follow before `--`. */
const sandboxSchema = z
  .object({
    binary: z.string().min(1),
    args: z.array(z.string()).default([]),
  })
  .strict();

/** Amends one parked slug may receive per iteration when the run config says nothing. */
export const DEFAULT_PARK_AMENDS = 1;
export const DEFAULT_EPIC_CONSULTS = 1;
export const DEFAULT_RESUME_REPAIR_TURNS = 2;

export const limitsSchema = z
  .object({
    /**
     * Semaphore every dispatch-admitted agent turn holds; script-only turns
     * hold the script semaphore instead and never the agentic counts.
     */
    overallSemaphore: z.string().min(1).optional(),
    /**
     * Semaphore every script-only turn holds; absent uses the implicit
     * `script` semaphore (max DEFAULT_SCRIPT_SEMAPHORE_MAX) unless a layer
     * declares that name.
     */
    scriptSemaphore: z.string().min(1).optional(),
    iterations: z.number().int().positive().default(1),
    /** Plan-checker rounds one consult owns; exhausted rounds consult the architect. */
    planCheckRounds: z.number().int().positive().default(2),
    /** PM repair turns a problematic resume may spend before a still-broken artifact stops the launch; absent uses DEFAULT_RESUME_REPAIR_TURNS. */
    resumeRepairTurns: z.number().int().positive().optional(),
    /** Amends one parked slug may receive per iteration; a further amend is refused. */
    parkAmends: z.number().int().nonnegative().optional(),
    /** Parallel epic consults per epic per top iteration; 0 disables; absent uses DEFAULT_EPIC_CONSULTS. */
    epicConsults: z.number().int().nonnegative().optional(),
    /** Optional drain limits for one iteration. */
    turns: z.number().int().positive().optional(),
    /** Optional launch wall bound in minutes (also bounds an iteration unless iterationMinutes is set). */
    wallMinutes: z.number().positive().optional(),
    /** Optional launch USD bound across iterations. */
    usd: z.number().positive().optional(),
    /** Optional USD brake: crossing it drains the iteration. */
    iterationUsd: z.number().positive().optional(),
    /** Optional launch bound on subscription-backed agent calls. */
    subscriptionUse: z.number().int().positive().optional(),
    turnMinutes: z.number().positive().optional(),
    /** Run-wide tier bounds; override step and alias bounds per tier. */
    timeouts: timeoutsSchema.optional(),
    iterationMinutes: z.number().positive().optional(),
    /**
     * Seconds between retries in wait-and-retry infra mode, and the non-quota
     * tier recovery cooldown; bounded to stay positive and finite in ms.
     */
    infraRetrySeconds: z
      .number()
      .min(0.001)
      .max(Number.MAX_SAFE_INTEGER / 1000)
      .optional(),
    /**
     * How long a stable inbox steer waits before it interrupts a running turn,
     * in seconds; defaults to 60. The inbox is watched every few seconds, so a
     * steer dropped during a long turn is answered well inside that turn.
     */
    steerDebounceSeconds: z.number().positive().optional(),
    minTmpFreeBytes: z.number().int().nonnegative().optional(),
  })
  .strict()
  .default(() => ({
    iterations: 1,
    planCheckRounds: 2,
    epicConsults: DEFAULT_EPIC_CONSULTS,
  }));

export const runConfigSchema = z
  .object({
    aliases: z.record(z.string(), aliasSchema).default({}),
    /** Base sandbox wrapper applied per turn to harness spawns; git and gates run unwrapped. */
    sandbox: sandboxSchema.optional(),
    /** Harness id -> adapter binding; a harness id is a config name. */
    harnesses: z.record(z.string(), harnessEntrySchema).default({}),
    /** Named semaphores the run layer owns: overall, harness and subscription limits. */
    semaphores: semaphoreDeclarationsSchema,
    /**
     * Harness model id -> OpenRouter model id, for ids matching cannot
     * resolve. Explicit wins over matching; ids across providers cannot be
     * derived, so an unmatchable live model is mapped here, not guessed.
     */
    priceIds: z.record(z.string(), z.string().min(1)).default({}),
    limits: limitsSchema,
    sessions: z
      .object({
        /** Empty resolves to <worktreeRoot>/.sessions, outside the repo. */
        dir: z.string().default(""),
        keepRuns: z.number().int().nonnegative().default(5),
        /**
         * Provider cache TTL from omp's enum. A declared sessions block must
         * state it; an absent block keeps the factory's short window.
         */
        retention: z.enum(CACHE_TTLS),
      })
      .strict()
      .default(() => ({ dir: "", keepRuns: 5, retention: "short" as const })),
    records: z
      .object({
        /** Empty resolves to <worktreeRoot>/.records, outside the repo. */
        dir: z.string().default(""),
      })
      .strict()
      .default(() => ({ dir: "" })),
    /**
     * Quota-pool cooldown. A quota stop's stated reset ("Resets in 130h") sets
     * the pool's cooldown, capped by `maxResetMinutes` when set; without a
     * stated reset the window is the pool's `perSubscription` entry, else
     * `resetMinutes` from the stop. A latch that expires buys one probe.
     */
    quota: z
      .object({
        resetMinutes: z.number().positive().default(DEFAULT_POOL_RESET_MINUTES),
        maxResetMinutes: z.number().positive().optional(),
        /** Pool key (subscription, or harness+model) -> its own retry interval. */
        perSubscription: z
          .record(z.string(), z.number().positive())
          .default({}),
      })
      .strict()
      .default(() => ({
        resetMinutes: DEFAULT_POOL_RESET_MINUTES,
        perSubscription: {},
      })),
    worktreeRoot: z.string().min(1).optional(),
    /**
     * Enable artifact LSP where the harness supports it. omp runs without
     * `--no-lsp` and installs the artifact config into each turn's cwd;
     * harnesses without an LSP surface ignore it and keep the validation
     * command.
     */
    lsp: z.boolean().default(false),
    scouts: z
      .object({
        model: z.string().min(1),
        effort: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    preset: z.string().min(1).optional(),
    /**
     * Run-layer prompt overlay dir; a same-named file wins over the repo's
     * `.factory/prompts/` and the process `promptsDir`. Relative paths resolve
     * from the repo root.
     */
    promptsDir: z.string().min(1).optional(),
    /** Directional harness edges across which a session may be resumed. */
    portability: z
      .array(
        z.object({ from: z.string().min(1), to: z.string().min(1) }).strict(),
      )
      .default([]),
    /** How a launch responds to an infrastructure stop: stop immediately, or wait and retry. */
    onInfra: z.enum(["stop", "wait-and-retry"]).default("stop"),
    /** Optional path to the graceful stop file; defaults to `<goal>/STOP`. */
    stopFile: z.string().min(1).optional(),
    /** Slow/fast gate mode: one fixed mode, or a list rotating per launch. */
    slowFastGate: z
      .object({
        mode: z
          .union([
            slowFastModeSchema,
            z
              .array(slowFastModeSchema)
              .min(1)
              .refine((modes) => new Set(modes).size === modes.length, {
                message:
                  "a rotation lists each mode once, so the entry after the last recorded one is unambiguous",
              }),
          ])
          .default("off"),
        slow: z
          .object({ prompt: z.string().min(1).optional() })
          .strict()
          .optional(),
        maxSeparateIterations: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
