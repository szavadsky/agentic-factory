/** The named-semaphore declaration shape shared by the three config layers. */

import { z } from "zod";

/** One backpressure rule: queued waiters on the owning semaphore slow `target`'s new starts. */
export const semaphoreBackpressureSchema = z
  .object({
    target: z.string().min(1),
    triggerAt: z.number().int().positive(),
    releaseAt: z.number().int().nonnegative(),
    limit: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.releaseAt >= rule.triggerAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `backpressure releaseAt (${rule.releaseAt}) must be strictly lower than triggerAt (${rule.triggerAt})`,
        path: ["releaseAt"],
      });
    }
  });

/**
 * `{name, max, tier?, backpressure?}` declarations. Names are global across layers,
 * so a name may be declared again elsewhere; within one layer a repeat is a
 * typo, refused here.
 */
export const semaphoreDeclarationsSchema = z
  .array(
    z
      .object({
        name: z.string().min(1),
        max: z.number().int().positive(),
        tier: z.number().int().nonnegative().optional(),
        backpressure: z.array(semaphoreBackpressureSchema).optional(),
      })
      .strict()
      .superRefine((declaration, ctx) => {
        const targets = new Set<string>();
        for (const [index, rule] of (
          declaration.backpressure ?? []
        ).entries()) {
          if (rule.target === declaration.name) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `semaphore "${declaration.name}" cannot apply backpressure to itself`,
              path: ["backpressure", index, "target"],
            });
          }
          if (targets.has(rule.target)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `semaphore "${declaration.name}" declares backpressure on "${rule.target}" twice`,
              path: ["backpressure", index, "target"],
            });
          }
          targets.add(rule.target);
        }
      }),
  )
  .default([])
  .superRefine((declarations, ctx) => {
    const seen = new Set<string>();
    for (const [index, declaration] of declarations.entries()) {
      if (seen.has(declaration.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `semaphore "${declaration.name}" is declared twice in this layer`,
          path: [index, "name"],
        });
      }
      seen.add(declaration.name);
    }
  });
