/** Chooses the next launch's single dimension change from the policy and journal. */

import path from "node:path";
import type { RotationDimension } from "./config/rotation-policy-types.js";
import { loadRunConfig } from "./config.js";
import { readLastRotationEntry } from "./rotation-journal.js";
import {
  exhaustedQuotaValue,
  loadRotationPolicy,
  matchesFragment,
  resolveRotationList,
} from "./rotation-list.js";
import type {
  RotationDimensionState,
  RotationProposal,
  RotationProposeOptions,
  RotationSelection,
} from "./rotation-types.js";

/** Walk start: the dimension after the last `changed`, or the first. */
function startIndex(order: readonly string[], changed: string | null): number {
  if (changed === null) return 0;
  const index = order.indexOf(changed);
  if (index === -1) {
    throw new Error(
      `journal's last changed dimension "${changed}" is not in the policy order`,
    );
  }
  return (index + 1) % order.length;
}

/** The value after the current one, wrapping; the first when current is not a policy value. */
function nextValueIndex(dim: RotationDimension, current: string): number {
  const index = dim.values.findIndex((value) => value.name === current);
  return (index + 1) % dim.values.length;
}

function pickValue(
  dim: RotationDimension,
  state: RotationDimensionState,
  runConfig: ReturnType<typeof loadRunConfig>,
): RotationDimension["values"][number] | undefined {
  if (dim.hold === "rotate") {
    if (dim.values.length < 2) return undefined;
    return dim.values[nextValueIndex(dim, state.current)];
  }
  if (dim.hold === "while-pool-exhausted") {
    if ((state.exhaustedPools ?? []).length === 0) return undefined;
    const exhausted = exhaustedQuotaValue(dim);
    if (exhausted?.fragment === undefined) return undefined;
    // The reported current follows pool state, so the config decides whether the change is already made.
    return matchesFragment(runConfig, exhausted.fragment)
      ? undefined
      : exhausted;
  }
  return undefined;
}

/** The value the run config itself is on, matched against the dimension's fragments. */
function configCurrent(
  dim: RotationDimension,
  runConfig: ReturnType<typeof loadRunConfig>,
): string {
  return (
    dim.values.find(
      (value) =>
        value.fragment !== undefined &&
        matchesFragment(runConfig, value.fragment),
    )?.name ?? "custom"
  );
}

/** Walks policy `order` from the dimension after the journal's last `changed`; the first eligible dimension wins. */
export async function selectRotation(
  opts: RotationProposeOptions,
): Promise<RotationSelection> {
  const policy = loadRotationPolicy(opts.policyPath);
  const last = readLastRotationEntry(opts.journalPath);
  const report = await resolveRotationList(opts);
  const runConfigPath = path.resolve(opts.runConfigPath);
  const runConfig = loadRunConfig(runConfigPath);
  const start = startIndex(policy.order, last?.changed ?? null);
  for (let step = 0; step < policy.order.length; step++) {
    const id = policy.order[(start + step) % policy.order.length] as string;
    const dimension = policy.dimensions.find((dim) => dim.id === id);
    const state = report.dimensions.find((dim) => dim.id === id);
    if (!dimension || !state) {
      throw new Error(`policy order names unknown dimension "${id}"`);
    }
    if (dimension.layer !== "run" && dimension.layer !== "launch") continue;
    const value = pickValue(dimension, state, runConfig);
    if (!value) continue;
    if (dimension.layer === "run" && value.fragment === undefined) {
      throw new Error(
        `dimension "${id}" value "${value.name}" has no fragment to render`,
      );
    }
    return {
      proposal: {
        dimensionId: id,
        layer: dimension.layer,
        // Pool state already reports the exhausted value, so a
        // while-pool-exhausted proposal must name the config's value as `from`.
        from:
          dimension.hold === "while-pool-exhausted"
            ? configCurrent(dimension, runConfig)
            : state.current,
        to: value.name,
      },
      dimension,
      value,
      policy,
      report,
    };
  }
  throw new Error("no eligible dimension to rotate");
}

export async function proposeRotation(
  opts: RotationProposeOptions,
): Promise<RotationProposal> {
  return (await selectRotation(opts)).proposal;
}
