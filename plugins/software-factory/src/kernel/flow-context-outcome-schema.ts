/** The lazy `outcome_schema` prompt variable: filled example narrowed to the step's fields. */

import type { FlowStep, TaskFile } from "./types.js";
import { flowStepOutcomeContract } from "./outcome.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { outcomeSchemaTakes } from "./outcome-schemas.js";
import { outputKindForName } from "./output-kind.js";
import { defineLazyPromptVar } from "./prompts.js";

/** Defines the step's filled outcome example, including the simple-upscope dismissal field when asked. */
export function defineOutcomeSchemaVar(
  vars: Record<string, string>,
  task: TaskFile,
  step: FlowStep | undefined,
  contractOf: () => ReturnType<typeof flowStepOutcomeContract>,
): void {
  defineLazyPromptVar(vars, "outcome_schema", () => {
    const contract = contractOf();
    const askFields = [
      ...contract.extraFields,
      ...(task.kind === "development" &&
      outcomeSchemaTakes(contract.schema, "cicdConcern")
        ? ["cicdConcern"]
        : []),
      ...(vars.simple_upscope !== "" ? ["concernDismissals"] : []),
    ];
    return outcomeExampleVar(
      step?.prompt ?? "implementer",
      contract.output !== undefined
        ? outputKindForName(contract.output, contract.schema)
        : (contract.expectation ?? "any"),
      contract.schema,
      askFields,
    );
  });
}
