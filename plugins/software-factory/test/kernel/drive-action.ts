import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import type {
  Action,
  KernelRuntime,
  TaskFile,
  TaskState,
} from "../../src/kernel/types.js";

/** Drives one real action and returns the freshly derived state. */
export async function driveAction(
  runtime: KernelRuntime,
  file: TaskFile,
  action: Action,
): Promise<TaskState> {
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  await executeTaskAction(runtime, file, action, 1, state.tasks[file.slug]!);
  const after = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return after.tasks[file.slug]!;
}

/** Appends the terminal record for a task step. */
export async function terminalRecord(
  runtime: KernelRuntime,
  slug: string,
  step: string,
): Promise<void> {
  await runtime.store.records.append(
    { iteration: 1, step, round: 1, actor: "script", slug },
    { ok: step !== "park" },
  );
}
