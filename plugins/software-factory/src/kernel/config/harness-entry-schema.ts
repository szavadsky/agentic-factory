/** The harness entry of a run config, and the profile files entries build on. */

import { z } from "zod";
import { acpxConfigSchema } from "../../harness/acpx/config.js";
import { configTokens } from "../../harness/local-config.js";

/** A regular expression source; an unparsable one is refused at load. */
const patternSchema = z
  .string()
  .min(1)
  .refine((source) => {
    try {
      new RegExp(source, "m");
      return true;
    } catch {
      return false;
    }
  }, "not a valid regular expression");

/**
 * How a harness that reports no ACP compaction event says what `/compact` did.
 * Patterns match its reply or error text, line by line.
 */
const compactionVerdictSchema = z
  .object({
    /** The session was compacted; `before`/`after` groups carry its token counts. */
    done: patternSchema.optional(),
    /** Nothing to compact; the session stays as it is. */
    noop: patternSchema.optional(),
    failed: patternSchema.optional(),
    /** The harness compacts without saying so; the next turn's context size is the proof. */
    silent: z.literal(true).optional(),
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
    verdict: compactionVerdictSchema.optional(),
  })
  .strict()
  .refine(
    (compaction) =>
      compaction.enabled !== false ||
      (compaction.reason !== undefined && compaction.reason.trim() !== ""),
    "compaction.reason is required when compaction is disabled",
  );

/** Whether `file` is a plain `a/b.c` path: inside its base directory on any host, and no git pattern. */
function isPlainPath(file: string): boolean {
  return file
    .split("/")
    .every(
      (segment) =>
        !/^\.{0,2}$/.test(segment) && !/[\\:*?[\]!#\s]/.test(segment),
    );
}

/** One harness config file, declared as opaque data (`HarnessConfigFile`). */
const harnessConfigFileSchema = z
  .object({
    /**
     * Installed at this path under each turn's cwd and git-ignored there.
     * Absent renders the file into the factory's state directory, named by
     * `{config.<name>}` in `acpx.agent`, `options.args` or `options.env`.
     */
    path: z
      .string()
      .refine(
        isPlainPath,
        "must be a plain path relative to the turn's cwd, such as `.tool/lsp.json`",
      )
      .optional(),
    format: z.enum(["yaml", "json"]),
    /** Passed to the harness as is; `{retention}` becomes `sessions.retention`. */
    content: z.record(z.string(), z.unknown()).optional(),
    /** Adds the artifact language servers while `lsp` is on. */
    lsp: z
      .object({
        /** Dotted content key holding the harness's server map. */
        at: z.string().min(1),
        /** One server entry; `{command}`, `{args}`, `{fileTypes}` and `{settings}` are filled in. */
        server: z.record(z.string(), z.unknown()),
      })
      .strict()
      .optional(),
  })
  .strict();

const harnessEntryObjectSchema = z
  .object({
    /**
     * Harness profile this entry builds on: `config/harness/<name>.yaml` in the
     * package, overlaid by `.factory/harness/<name>.yaml`. Absent uses the
     * profile named like the harness id, when there is one.
     */
    profile: z.string().min(1).optional(),
    acpx: acpxConfigSchema.optional(),
    /**
     * acpx executable the factory spawns; a raw agent names its own in
     * `acpx.agent`. Absent resolves through PATH.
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
    /** The harness's own config files, by name; their content is opaque to the factory. */
    config: z
      .record(z.string().regex(/^[A-Za-z0-9_-]+$/), harnessConfigFileSchema)
      .optional(),
    /** acpx process options: `args`, `env` and `envAppend`. */
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

type HarnessEntryInput = z.infer<typeof harnessEntryObjectSchema>;

/** A profile file: a harness entry another entry builds on. */
export const harnessProfileSchema = harnessEntryObjectSchema.omit({
  profile: true,
});

/** Rendered config files nothing names, and names without a rendered file. */
function configTokenProblems(entry: HarnessEntryInput): string[] {
  const rendered = Object.entries(entry.config ?? {})
    .filter(([, file]) => file.path === undefined)
    .map(([name]) => name);
  const used = configTokens(
    JSON.stringify([
      entry.acpx?.agent,
      entry.acpx?.aliases?.known,
      entry.options ?? {},
    ]),
  );
  return [
    ...used
      .filter((name) => !rendered.includes(name))
      .map((name) => `"{config.${name}}" names no config file without a path`),
    ...rendered
      .filter((name) => !used.includes(name))
      .map(
        (name) =>
          `config "${name}" reaches no harness: name it as "{config.${name}}" or give it a path`,
      ),
  ];
}

/** A harness entry binds an acpx agent, its process options and its config files. */
export const harnessEntrySchema = harnessEntryObjectSchema
  .refine(
    (entry) =>
      entry.acpx !== undefined ||
      entry.binary !== undefined ||
      entry.options !== undefined,
    "harness entry needs an acpx binding, a binary override or options",
  )
  .superRefine((entry, ctx) => {
    for (const message of configTokenProblems(entry)) {
      ctx.addIssue({ code: "custom", path: ["config"], message });
    }
    if (entry.acpx?.aliases && entry.acpx.raw !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["acpx", "aliases"],
        message:
          "acpx.aliases needs `raw: true`: only a raw agent command takes the arguments that start a model name",
      });
    }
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

/**
 * The run's harness entries. Turns of different harnesses share a worktree, so
 * two entries may install a config at one path only with the same content.
 */
export const harnessEntriesSchema = z
  .record(z.string(), harnessEntrySchema)
  .superRefine((entries, ctx) => {
    const installed = new Map<string, { harness: string; file: unknown }>();
    for (const [harness, entry] of Object.entries(entries)) {
      for (const [name, file] of Object.entries(entry.config ?? {})) {
        if (file.path === undefined) continue;
        const target = file.path.toLowerCase();
        const other = installed.get(target);
        installed.set(target, { harness, file });
        if (!other || Bun.deepEquals(other.file, file)) continue;
        ctx.addIssue({
          code: "custom",
          path: [harness, "config", name],
          message: `installs other content at "${file.path}" than harness "${other.harness}"; their turns share a worktree`,
        });
      }
    }
  });
