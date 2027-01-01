/** Process, fallback, alias, harness and run schemas. */

import { z } from "zod";
import { harnessEntriesSchema } from "./harness-entry-schema.js";
import { DEFAULT_POOL_RESET_MINUTES } from "../quota-pools.js";
import {
  DEFAULT_HIERARCHY_DEPTH,
  type AliasConfig,
  type AliasRef,
} from "../types.js";
import {
  architectureSchema,
  boundaryOverrideSchema,
  boundarySchema,
  DEFAULT_INGESTION_STEPS,
  flowSchema,
  hierarchySchema,
  ingestionSchema,
  timeoutsSchema,
} from "./flow-schema.js";
import {
  architectureOverrideSchema,
  flowOverrideSchema,
  hierarchyOverrideSchema,
  stepOverrideSchema,
  targetsOverrideSchema,
} from "./flow-override-schema.js";
import { taskTypeGroupSchema, taskTypeSchema } from "./task-type-schema.js";
import { mergeProcessData } from "./flow-merge.js";
import { normalizeProcessData } from "./flow-normalize.js";
import { DEFAULT_PM_FLOW, pmSchema } from "./pm-schema.js";
import { dashboardConfigSchema } from "./dashboard-schema.js";
import { sessionsConfigSchema } from "./sessions-schema.js";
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
    /** Step ids whose launch folders and prompts may name the kernel records root; others get it withheld. */
    recordsGrant: z.array(z.string().min(1)).default([]),
    boundary: boundarySchema,
    /** The goal-start step sequence: the branch first, the classifier, then extra steps. */
    ingestion: ingestionSchema.default(DEFAULT_INGESTION_STEPS),
    /** The plan review flow that completes before the PM derives tasks. */
    architecture: architectureSchema,
    /** The PM stage's step list: the derive ladder and any turns around it. */
    pm: pmSchema.default(DEFAULT_PM_FLOW),
    /** Depth and the epic architect's prompt; depth 2 is the default. */
    hierarchy: hierarchySchema.default({
      depth: DEFAULT_HIERARCHY_DEPTH,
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

const processConfigBase = processObjectSchema.superRefine((process, ctx) => {
  for (const [name, type] of Object.entries(process.taskTypes)) {
    if (type.group in process.taskTypeGroups) continue;
    ctx.addIssue({
      code: "custom",
      message: `task type "${name}" names group "${type.group}", which is not declared in taskTypeGroups`,
      path: ["taskTypes", name, "group"],
    });
  }
});

/** The group map is invisible to `taskTypeSchema`, so membership is checked on the whole bundle. */
export const processConfigSchema = z.preprocess(
  normalizeProcessData,
  processConfigBase,
);

export { mergeProcessData };

/**
 * A repo process override on its own: every top-level block the package
 * default already supplies is optional here, and boundary entries merge one by
 * one. The merged layer parses with `processConfigSchema`, so an override that
 * leaves a boundary step out still resolves the package default.
 */
export const processOverrideSchema = processObjectSchema.extend({
  flows: z.record(z.string(), flowOverrideSchema).optional(),
  steps: z.record(z.string(), stepOverrideSchema).optional(),
  on: targetsOverrideSchema.optional(),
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
    /** Run-config alias whose whole ladder this entry reuses; cannot be combined with tier fields. */
    alias: z.string().min(1).optional(),
    harness: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    /** Quota pool this alias draws on; every named subscription bounds turns through an implicit max-1 semaphore unless declared. */
    subscription: z.string().min(1).optional(),
    fallbacks: z.array(fallbackSchema).optional(),
    /** Run-config alias the PM ladder climbs to after this alias's tier fails. */
    escalateTo: z.string().min(1).optional(),
    /** Per-alias tier bounds; override the step's per tier. */
    timeouts: timeoutsSchema.optional(),
  })
  .strict()
  .superRefine((alias, ctx) => {
    if (alias.alias !== undefined) {
      for (const field of [
        "harness",
        "model",
        "effort",
        "subscription",
        "fallbacks",
        "escalateTo",
        "timeouts",
      ] as const) {
        if (alias[field] !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: `alias reference "${alias.alias}" cannot also declare ${field}`,
            path: [field],
          });
        }
      }
      return;
    }
    if (alias.harness === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "alias requires harness unless it names another alias",
        path: ["harness"],
      });
    }
    if (alias.model === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "alias requires model unless it names another alias",
        path: ["model"],
      });
    }
  })
  .transform((alias): AliasConfig | AliasRef => {
    if (alias.alias !== undefined) {
      return { alias: alias.alias };
    }
    if (alias.harness === undefined || alias.model === undefined) {
      throw new Error(
        "alias requires harness and model unless it names another alias",
      );
    }
    const {
      harness,
      model,
      fallbacks = [],
      effort,
      subscription,
      escalateTo,
      timeouts,
    } = alias;
    return {
      harness,
      model,
      fallbacks,
      ...(effort !== undefined ? { effort } : {}),
      ...(subscription !== undefined ? { subscription } : {}),
      ...(escalateTo !== undefined ? { escalateTo } : {}),
      ...(timeouts !== undefined ? { timeouts } : {}),
    };
  });

/** An alias-reference problem, with a path relative to the `aliases` map. */
type AliasIssue = { path: string[]; message: string };

/**
 * Follows `{ alias }` entries recursively to their underlying `AliasConfig`,
 * reporting dangling targets and reference cycles. Every resolved entry is a
 * clone, so chained aliases do not share state with their target or each other.
 */
function resolveAliasRefs(aliases: Record<string, AliasConfig | AliasRef>): {
  aliases: Record<string, AliasConfig>;
  issues: AliasIssue[];
} {
  const resolved: Record<string, AliasConfig> = {};
  const issues: AliasIssue[] = [];
  const failed = new Set<string>();
  const own = (obj: object, key: string) =>
    Object.prototype.hasOwnProperty.call(obj, key);

  const resolve = (name: string, chain: string[]): AliasConfig | undefined => {
    if (own(resolved, name)) return resolved[name];
    if (failed.has(name)) return undefined;
    const entry = own(aliases, name) ? aliases[name] : undefined;
    if (entry === undefined) {
      issues.push({
        path: [name, "alias"],
        message: `alias "${name}" names no run-config alias`,
      });
      failed.add(name);
      return undefined;
    }
    if (!("alias" in entry)) {
      const config = structuredClone(entry);
      resolved[name] = config;
      return config;
    }
    const target = entry.alias;
    const start = chain.indexOf(target);
    if (start !== -1) {
      issues.push({
        path: [name, "alias"],
        message: `alias reference chain forms a cycle: ${[
          ...chain.slice(start),
          target,
        ].join(" -> ")}`,
      });
      failed.add(name);
      return undefined;
    }
    if (!own(aliases, target)) {
      issues.push({
        path: [name, "alias"],
        message: `alias "${target}" names no run-config alias`,
      });
      failed.add(name);
      return undefined;
    }
    const config = resolve(target, [...chain, target]);
    if (config === undefined) {
      failed.add(name);
      return undefined;
    }
    const clone = structuredClone(config);
    resolved[name] = clone;
    return clone;
  };

  for (const name of Object.keys(aliases)) {
    resolve(name, [name]);
  }
  return { aliases: resolved, issues };
}

/** Alias map that resolves `{ alias }` refs and rejects broken ones. */
const aliasMapSchema = z
  .record(z.string(), aliasSchema)
  .superRefine((aliases, ctx) => {
    for (const issue of resolveAliasRefs(aliases).issues) {
      ctx.addIssue({ code: "custom", ...issue });
    }
  })
  .transform((aliases) => resolveAliasRefs(aliases).aliases);

/** The whole-run process wrapper; `args` precede the command after `--`. */
const sandboxSchema = z
  .object({
    binary: z.string().min(1),
    args: z.array(z.string()).default([]),
  })
  .strict();

/** Amends one parked slug may receive per iteration when the run config says nothing. */
export const DEFAULT_PARK_AMENDS = 1;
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
    /** Optional drain limits for one iteration. */
    turns: z.number().int().positive().optional(),
    /** Optional launch wall bound in minutes. */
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
    /** Optional per-iteration wall bound in minutes. */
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
     * Total seconds one launch may spend waiting out infrastructure outages
     * across all wait-and-retry pauses; past it the launch ends resumable.
     */
    infraWaitSeconds: z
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
  }));

export const runConfigSchema = z
  .object({
    aliases: aliasMapSchema.default({}),
    /** One process-level wrapper for every child this launch starts. */
    sandbox: sandboxSchema.optional(),
    /** Harness id -> adapter binding; a harness id is a config name. */
    harnesses: harnessEntriesSchema.default({}),
    /** Named semaphores the run layer owns: overall, harness and subscription limits. */
    semaphores: semaphoreDeclarationsSchema,
    /**
     * Harness model id -> OpenRouter model id, for ids matching cannot
     * resolve. Explicit wins over matching; ids across providers cannot be
     * derived, so an unmatchable live model is mapped here, not guessed.
     */
    priceIds: z.record(z.string(), z.string().min(1)).default({}),
    limits: limitsSchema,
    sessions: sessionsConfigSchema,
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
     * Installs the artifact language servers where a harness entry's `config`
     * has an `lsp` block; other harnesses keep the validation command.
     */
    lsp: z.boolean().default(false),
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
    /** How a launch responds to an infrastructure stop: stop immediately, or wait and retry (the default). */
    onInfra: z.enum(["stop", "wait-and-retry"]).default("wait-and-retry"),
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
    /** Optional dashboard server settings; absent binds loopback on ports 4340-4399. */
    dashboard: dashboardConfigSchema.optional(),
  })
  .strict();
