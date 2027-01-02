/** The outcome contract a launch folder assumes when its turn passes none. */

import { deliverablesForStep } from "../invocation-schema.js";
import type { InvocationSchemaContract } from "../invocation-schema-types.js";
import {
  KERNEL_TURN_STEPS,
  kernelStepOutcomeContract,
  processStepOutcomeContract,
} from "../outcome.js";
import { kernelStepSchemaDeclared } from "../outcome-schemas.js";
import { outcomeSchema } from "../types.js";
import type { LaunchFolderSessionOptions } from "./launch-folder-types.js";

export function defaultInvocationContract(
  options: LaunchFolderSessionOptions,
): InvocationSchemaContract {
  const isTaskStep = options.identity.kind === "task";
  let resolved: ReturnType<typeof kernelStepOutcomeContract> | undefined;
  if (
    Object.hasOwn(KERNEL_TURN_STEPS, options.step) &&
    kernelStepSchemaDeclared(options.step as keyof typeof KERNEL_TURN_STEPS)
  ) {
    resolved = kernelStepOutcomeContract(
      options.step as keyof typeof KERNEL_TURN_STEPS,
    );
  } else {
    try {
      resolved = processStepOutcomeContract(
        options.step,
        options.runtime.configs.process,
      );
    } catch {
      resolved = undefined;
    }
  }
  return {
    step: options.step,
    prompt: options.promptName,
    ...(resolved?.output !== undefined
      ? { output: resolved.output }
      : { expectation: resolved?.expectation ?? "any" }),
    outcomeSchema: resolved?.schema ?? outcomeSchema,
    isTaskStep,
    ...(resolved?.taskKind !== undefined
      ? { taskKind: resolved.taskKind }
      : {}),
    extraFields: resolved?.extraFields ?? [],
    deliverables: deliverablesForStep(options.step, options.promptName),
  };
}
