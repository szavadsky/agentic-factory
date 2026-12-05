/** The repository config schema and the package root it sits beside. */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  COMMIT_MESSAGE_PARAMS,
  unknownCommitMessageParams,
} from "../commit-message.js";
import { stallDecisionSchema } from "../types/outcome.js";
import { causeKindSchema } from "../types/state.js";
import { semaphoreDeclarationsSchema } from "./semaphore-schema.js";

export const packageRoot = fileURLToPath(new URL("../../..", import.meta.url));

const identitySchema = z
  .object({ name: z.string().min(1), email: z.string().min(1) })
  .strict();
/**
 * A gate path that must stay inside its worktree. Absolute, `~` and `..`
 * paths would let two concurrent gate runs share one directory (which is what
 * `env` exists to prevent) or write and read outside the tree.
 */
function worktreePath(label: string) {
  return z
    .string()
    .min(1)
    .refine(
      (value) =>
        !path.isAbsolute(value) &&
        !value.startsWith("~") &&
        !value.split(/[\\/]/).includes(".."),
      { message: `${label} must be worktree-relative (no absolute, ~ or ..)` },
    );
}
const codingRulesPathSchema = worktreePath("coding rules file");
const gateEnvDirSchema = worktreePath("env dirs").superRefine((value, ctx) => {
  const segments = value.split(/[\\/]/);
  // Root-equivalent paths (`.`, `./`, `./.`) turn `:(exclude)<dir>` into
  // `:(exclude).`, which excludes the entire worktree when staging commits.
  if (
    !path.isAbsolute(value) &&
    segments.some((segment) => segment === ".") &&
    segments.every((segment) => segment === "" || segment === ".")
  ) {
    ctx.addIssue({
      code: "custom",
      message: `env dir "${value}" must be a subdirectory inside the worktree, not the worktree root`,
    });
  }
});
const gateJunitPathSchema = worktreePath("junit path");
const gateReportPathSchema = worktreePath("report path");
const gateRegexSchema = z
  .object({
    pattern: z.string().min(1),
    tool: z.string().min(1).optional(),
    rule: z.string().min(1).optional(),
    severity: z.enum(["error", "warning", "info"]).optional(),
  })
  .strict();
/** The gate tiers; the repo config and the infra report share this vocabulary. */
export const gateTierSchema = z.enum(["fast", "slow"]);
const gateSchema = z
  .object({
    id: z.string().min(1),
    command: z.string().min(1),
    /** Semaphores this gate holds for its command; names are global across layers. */
    semaphores: z.array(z.string().min(1)).optional(),
    /** Per-gate wall in seconds; non-positive falls back to the 900 s default. */
    timeoutSec: z.number().optional(),
    /** A red from this gate is recorded and shown, never blocking. */
    advisory: z.boolean().optional(),
    /** Absent is fast; a slow gate is skipped by task checks, merge checks and baseline. */
    tier: gateTierSchema.optional(),
    /** What the gate checks, as the slow-tier overlay prompt renders it. */
    describe: z.string().min(1).optional(),
    env: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), gateEnvDirSchema)
      .optional(),
    format: z
      .object({
        junit: gateJunitPathSchema.optional(),
        ctrf: gateReportPathSchema.optional(),
        sarif: gateReportPathSchema.optional(),
        regex: z.array(gateRegexSchema).optional(),
        noise: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .refine(
        (val) =>
          val.junit !== undefined ||
          val.ctrf !== undefined ||
          val.sarif !== undefined ||
          (val.regex !== undefined && val.regex.length > 0) ||
          (val.noise !== undefined && val.noise.length > 0),
        {
          message: "format must contain junit, ctrf, sarif, regex or noise",
        },
      )
      .optional(),
  })
  .strict();

/** One cause's default park route, as the PM's stall brief renders it. */
const parkRouteSchema = z
  .object({
    action: stallDecisionSchema,
    reason: z.string().min(1),
    exception: z.string().min(1),
  })
  .strict();

/** The backend names `gitBackEnd.name` accepts; the registry implements each. */
export const gitBackEndNames = ["repo-xml"] as const;

/** Default repo-relative artifact root for single-repo folder/same-repo stores. */
export const DEFAULT_ARTIFACT_ROOT = ".factory/artifacts";

/** `.factory/repo.yaml` — the tracked layer: branches, paths, gates. */
export const repoConfigSchema = z
  .object({
    baseBranch: z.string().min(1).default("main"),
    /**
     * The project layout: absent or `git` is this repo alone; an object selects
     * a registered backend and its repo-relative layout file.
     */
    gitBackEnd: z
      .union(
        [
          z.literal("git"),
          z.strictObject({
            name: z.string().min(1),
            layout: worktreePath("git backend layout"),
          }),
        ],
        { error: "gitBackEnd must be git or { name, layout }" },
      )
      .superRefine((value, ctx) => {
        if (typeof value === "string") return;
        if ((gitBackEndNames as readonly string[]).includes(value.name)) return;
        ctx.addIssue({
          code: "custom",
          path: ["name"],
          message:
            value.name === "grove"
              ? 'gitBackEnd "grove" is retired; use repo-xml'
              : `unknown git backend "${value.name}"; known: ${gitBackEndNames.join(", ")}`,
        });
      })
      .optional(),
    /** Retired: multirepo is selected, not inferred. */
    manifest: z
      .never({
        message:
          "manifest is retired; set gitBackEnd: git for one repo or gitBackEnd: { name: repo-xml, layout: <repo-relative path> }",
      })
      .optional(),
    artifactRoot: z.string().min(1).default(DEFAULT_ARTIFACT_ROOT),
    /** Artifact backend by name; absent keeps the plain gitignored folder. */
    artifacts: z
      .object({
        backend: z.enum(["folder", "same-repo", "git-repo"]).default("folder"),
        root: z.string().min(1).optional(),
        remote: z.string().min(1).optional(),
      })
      .strict()
      .refine(
        (value) => value.remote === undefined || value.backend === "git-repo",
        {
          message: "remote is only valid for the git-repo backend",
          path: ["remote"],
        },
      )
      .optional(),
    identity: identitySchema.optional(),
    setup: z.array(z.string().min(1)).default([]),
    /**
     * Commands run on a dev-raised goal-branch CI/CD concern; absent, the
     * kernel re-runs the concern in the raising worktree (confirming named
     * tests by kind and skipping+repairing confirmed ones) and stops loudly if
     * the worktree or fast tests gate is missing.
     */
    devPipeline: z
      .union([
        z
          .string()
          .min(1)
          .transform((command) => [command]),
        z.array(z.string().min(1)),
      ])
      .optional(),
    gates: z.array(gateSchema).default([]),
    /** Named semaphores the repo layer owns: gate and CI-step limits. */
    semaphores: semaphoreDeclarationsSchema,
    /** A launch that resolves no gate stops before dispatch unless this is false. */
    requireGates: z.boolean().default(true),
    codingRules: codingRulesPathSchema.optional(),
    /**
     * Per-cause defaults for the PM's park decision, keyed by the closed cause
     * vocabulary; a cause the repo names no route for is the architect's.
     */
    parkRoutes: z.partialRecord(causeKindSchema, parkRouteSchema).optional(),
    cleanliness: z
      .object({
        maxFileSizeBytes: z.number().int().positive().optional(),
        allowedExtensions: z.array(z.string().min(1)).optional(),
        allowedFiles: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    containment: z
      .object({
        ignore: z.array(z.string().min(1)).optional(),
        ignoreDefaults: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /**
     * Landing squash commit message template; absent keeps `factory: merge {{taskSlug}}`.
     * Only the manifest repo's `repo.yaml` is read; sibling `repo.yaml` files are ignored.
     */
    commitMessageTemplate: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0, {
        message: "commitMessageTemplate must not be blank",
      })
      .superRefine((value, ctx) => {
        const unknown = unknownCommitMessageParams(value);
        if (unknown.length === 0) return;
        ctx.addIssue({
          code: "custom",
          message: `unknown commitMessageTemplate parameter(s): ${unknown.map((name) => `{{${name}}}`).join(", ")}; known: ${COMMIT_MESSAGE_PARAMS.map((name) => `{{${name}}}`).join(", ")}`,
        });
      })
      .optional()
      .describe(
        "Template for landing squash commit messages; absent keeps `factory: merge {{taskSlug}}`. Supported params: {{taskSlug}}, {{taskShortDescription}}, {{shortAgenticDescriptionOfChanges}}, {{relatedIntentSlugs}} (comma-separated); \\n escapes become newlines. Only the manifest repo's repo.yaml is read.",
      ),
  })
  .strict();
