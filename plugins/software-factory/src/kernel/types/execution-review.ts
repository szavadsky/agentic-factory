/** The tech lead's execution review: when it is due and what it delivers. */

import { z } from "zod";
import { outcomeSlugSchema } from "./outcome-slug.js";

/**
 * The score of events since the tech lead's last look, and the threshold that
 * calls him. Each field but `at` is the weight of one such event.
 */
export interface ExecutionReviewConfig {
  /** Score at which the review is due; 0 switches the score off. */
  at: number;
  /** A task flow that merged or finished. */
  ended: number;
  /** A task flow that parked or ended without landing. */
  parked: number;
  /** An upscope or a concern passed to the tech lead. */
  raised: number;
  /** A milestone whose last open task ended. */
  milestone: number;
  /** A PM turn that derived tasks from a new plan. */
  derived: number;
}

/**
 * The reasons for the task files the tech lead delivered, his decisions on
 * concerns, and how much of the architect he needs once nothing else can
 * start.
 */
export const executionReviewSchema = z
  .object({
    decisions: z
      .array(
        z.object({
          slug: outcomeSlugSchema,
          decision: z.enum([
            "first",
            "change",
            "hold",
            "release",
            "add",
            "cancel",
          ]),
          reason: z.string().trim().min(1),
        }),
      )
      .default([]),
    concerns: z
      .array(
        z.object({
          id: z.string().trim().min(1),
          action: z.enum(["task", "resolve", "dismiss", "architect"]),
          slug: outcomeSlugSchema.optional(),
          reason: z.string().trim().min(1),
        }),
      )
      .default([]),
    consult: z.enum(["none", "brief", "full"]),
    ask: z.string().trim().min(1).optional(),
  })
  .superRefine((review, ctx) => {
    if (review.consult !== "none" && review.ask === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `consult "${review.consult}" needs \`ask\`: the decisions the architect has to take`,
        path: ["ask"],
      });
    }
    review.concerns.forEach((concern, index) => {
      if (concern.action === "task" && concern.slug === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `concern "${concern.id}" goes into a task but names no \`slug\``,
          path: ["concerns", index, "slug"],
        });
      }
    });
  });
export type ExecutionReview = z.infer<typeof executionReviewSchema>;
