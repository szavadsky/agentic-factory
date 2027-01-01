/** Task type and task type group schemas. */

import { z } from "zod";

/**
 * One task type: the flow a task runs, whether it is a spike or development
 * work, the kernel output schema its turns deliver, and the one line that
 * tells a planner when the type fits. The type owns all of it so a task file
 * cannot pair a spike kind with a review-only flow, and a planner never picks a
 * type from its name alone.
 */
export const taskTypeSchema = z
  .object({
    flow: z.string().min(1),
    kind: z.enum(["spike", "development"]),
    schema: z.string().min(1),
    /**
     * The type's product may live outside git: the task may finish without a
     * commit. A spike type then never merges; a development type merges only
     * when it did commit. A normal type defaults to false.
     */
    nogit: z.boolean().default(false),
    /**
     * An operator barrier: the task runs no flow; its readiness stops the
     * launch for promotion, and the stop marks it finished for the relaunch.
     */
    promote: z.boolean().default(false),
    /**
     * Kernel-authored only: the type is a marker the kernel writes, never one a
     * planner issues, so the planner-facing type list and the front omit it.
     */
    reserved: z.boolean().optional(),
    /** The `taskTypeGroups` entry this type is rendered under; checked once the process bundle is parsed. */
    group: z.string().min(1),
    /** One line naming the work this type fits; rendered to every planner. */
    useWhen: z.string().min(1),
  })
  .strict()
  .refine((type) => !type.promote || type.kind === "spike", {
    message: "a promote task type needs kind spike: it never merges",
    path: ["promote"],
  });

/** One task type group: the line telling a planner when to issue any of its types. */
export const taskTypeGroupSchema = z
  .object({ useWhen: z.string().min(1) })
  .strict();
