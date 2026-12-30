/** The flows of all three legs from config: a step library with `extends`, and lists of steps. */
import { z } from "zod";
import { OUTPUTS, type Output } from "./contract.js";

const stepFields = {
  id: z.string(),
  /** An agent step names its prompt and alias, a kernel step what the kernel runs. */
  prompt: z.string().optional(),
  alias: z.string().optional(),
  run: z.enum(["tasks"]).optional(),
  alternates: z.array(z.string()).optional(),
  escalation: z
    .object({ afterLaunches: z.number().int(), alias: z.string() })
    .strict()
    .optional(),
  /** `write`: the kernel commits what the turn leaves. `read`, the default: it drops it. */
  git: z.enum(["read", "write"]).optional(),
  /** A kernel output schema by name. */
  output: z.enum(Object.keys(OUTPUTS) as [string, ...string[]]),
  /** Files the turn must leave in its launch folder. */
  files: z.array(z.string()).optional(),
  /** Change requests this step may issue, and the step that answers them. */
  changes: z
    .object({ max: z.number().int().min(0), to: z.string().optional() })
    .strict()
    .optional(),
  /** Skip the step unless an earlier step reported findings. */
  when: z.literal("findings").optional(),
  /** The step that answers red gates, and change requests that name no `to`; else the first one. */
  repairs: z.boolean().optional(),
  /** A step that cannot deliver is skipped and shown as not run. */
  optional: z.boolean().optional(),
};
const stepSchema = z.object(stepFields).strict();
const partialStepSchema = z
  .object({
    ...stepFields,
    changes: stepFields.changes.unwrap().partial(),
    extends: z.string(),
  })
  .partial()
  .strict();
type PartialStep = z.output<typeof partialStepSchema>;

const flowConfigSchema = z
  .object({
    steps: z.record(z.string(), partialStepSchema),
    /** Repair turns for red gates before a judge, or at landing the settler, takes them. */
    tries: z.number().int().min(0),
    /** Who handles trouble in a flow that writes code: a step of its order, or one outside it. */
    on: z.object({ conflict: z.string(), stuck: z.string() }).strict(),
    /** The steps of a flow in order. */
    flows: z.record(
      z.string(),
      z.array(z.union([z.string(), partialStepSchema])).min(1),
    ),
  })
  .strict();

export type Step = Omit<z.output<typeof stepSchema>, "output"> & {
  output: Output;
};

export interface Flow {
  name: string;
  /** The steps in order, then those for trouble. */
  steps: Step[];
  /** How many of `steps` are the flow's order. */
  length: number;
  tries: number;
  /** Index of the step that repairs, and of the steps for a conflict and a stuck flow. */
  repairer: number;
  conflict?: number;
  stuck?: number;
  /** A flow that writes code ends in a merge. */
  lands: boolean;
}

/** The step with everything it inherits; own keys win, `changes` merges by key. */
function resolve(
  library: Record<string, PartialStep>,
  step: PartialStep,
  seen: readonly string[] = [],
): PartialStep {
  const { extends: parent, ...own } = step;
  if (parent === undefined) return own;
  const base = library[parent];
  if (!base) throw new Error(`step extends unknown step "${parent}"`);
  if (seen.includes(parent)) throw new Error(`step "${parent}" extends itself`);
  const inherited = resolve(library, base, [...seen, parent]);
  return {
    ...inherited,
    id: parent,
    ...own,
    ...(own.changes && { changes: { ...inherited.changes, ...own.changes } }),
  };
}

function check(flow: Flow): Flow {
  for (const [i, step] of flow.steps.entries()) {
    const before = flow.steps.slice(0, i);
    const refuse = (bad: boolean, why: string): void => {
      if (bad)
        throw new Error(`flow "${flow.name}", step "${step.id}": ${why}`);
    };
    const to = step.changes?.to;
    refuse(
      before.some((s) => s.id === step.id),
      "duplicate step id",
    );
    refuse(
      step.output.judges !== (step.changes !== undefined),
      "`changes` goes with an output that judges, and only with it",
    );
    refuse(
      to !== undefined && !before.some((s) => s.id === to),
      `changes.to "${to}" is not an earlier step`,
    );
    refuse(
      flow.lands &&
        before.find((s) => s.id === to)?.git !== "write" &&
        to !== undefined,
      `changes.to "${to}" cannot write`,
    );
    refuse(
      step.when === "findings" && !before.some((s) => s.output.reports),
      "`when: findings` needs an earlier step that reports findings",
    );
    refuse(
      (step.run === undefined) !==
        (step.prompt !== undefined && step.alias !== undefined),
      "a step names a prompt and an alias, or what the kernel runs",
    );
  }
  return flow;
}

export function loadFlows(raw: unknown): Record<string, Flow> {
  const config = flowConfigSchema.parse(raw);
  const load = (entry: string | PartialStep): Step => {
    const ref = typeof entry === "string" ? { extends: entry } : entry;
    const step = stepSchema.parse(resolve(config.steps, ref));
    return { ...step, output: OUTPUTS[step.output]! };
  };
  return Object.fromEntries(
    Object.entries(config.flows).map(([name, entries]) => {
      const order = entries.map(load);
      const { length } = order;
      const lands = order.some((step) => step.git === "write");
      const steps = [...order];
      // A step the flow already has, or one that runs only for trouble.
      const handler = (step: string): number => {
        const known = steps.findIndex(({ id }) => id === step);
        return known < 0 ? steps.push(load(step)) - 1 : known;
      };
      const flow: Flow = {
        name,
        steps,
        length,
        tries: config.tries,
        repairer: Math.max(
          0,
          order.findIndex((step) => step.repairs),
        ),
        ...(lands && {
          conflict: handler(config.on.conflict),
          stuck: handler(config.on.stuck),
        }),
        lands,
      };
      return [name, check(flow)];
    }),
  );
}
