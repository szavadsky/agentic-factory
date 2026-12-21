import { z } from "zod";

/** The `fixes` frontmatter field: concern ids a task addresses or resolves. */
export const fixesSchema = z.array(z.string().min(1)).optional();
