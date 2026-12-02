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
    const exhausted = exhaustedQuotaValue(dim);
    if (exhausted?.fragment === undefined) return undefined;
    // The reported current follows pool state, so the config decides whether the change is already made.
    if ((state.exhaustedPools ?? []).length === 0) return undefined;
    return matchesFragment(runConfig, exhausted.fragment)
      ? undefined
      : exhausted;
  }
  return undefined;
}

/** A recovered pool's dimension whose config still sits on the exhausted fragment: values[0] is the normal value. A config on neither fragment is the operator's own choice. */
function revertValue(
  dim: RotationDimension,
  state: RotationDimensionState,
  runConfig: ReturnType<typeof loadRunConfig>,
): RotationDimension["values"][number] | undefined {
  if (dim.layer !== "run" || dim.hold !== "while-pool-exhausted") {
    return undefined;
  }
  if ((state.exhaustedPools ?? []).length > 0) return undefined;
  const exhausted = exhaustedQuotaValue(dim);
  if (exhausted?.fragment === undefined) return undefined;
  return matchesFragment(runConfig, exhausted.fragment)
    ? dim.values[0]
    : undefined;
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

/** Reverts a recovered pool's fallback ahead of the walk; otherwise walks policy `order` from the dimension after the journal's last `changed`, the first eligible dimension winning. */
export async function selectRotation(
  opts: RotationProposeOptions,
): Promise<RotationSelection> {
  const policy = loadRotationPolicy(opts.policyPath);
  const last = readLastRotationEntry(opts.journalPath);
  const report = await resolveRotationList(opts);
  const runConfigPath = path.resolve(opts.runConfigPath);
  const runConfig = loadRunConfig(runConfigPath);
  const start = startIndex(policy.order, last?.changed ?? null);
  const entries = policy.order.map((id) => {
    const dimension = policy.dimensions.find((dim) => dim.id === id);
    const state = report.dimensions.find((dim) => dim.id === id);
    if (!dimension || !state) {
      throw new Error(`policy order names unknown dimension "${id}"`);
    }
    return { id, dimension, state };
  });
  const select = (
    { id, dimension, state }: (typeof entries)[number],
    value: RotationDimension["values"][number],
  ): RotationSelection => {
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
  };
  for (const entry of entries) {
    const value = revertValue(entry.dimension, entry.state, runConfig);
    if (value) return select(entry, value);
  }
  for (let step = 0; step < entries.length; step++) {
    const entry = entries[
      (start + step) % entries.length
    ] as (typeof entries)[number];
    if (entry.dimension.layer !== "run" && entry.dimension.layer !== "launch") {
      continue;
    }
    const value = pickValue(entry.dimension, entry.state, runConfig);
    if (value) return select(entry, value);
  }
  throw new Error("no eligible dimension to rotate");
}

export async function proposeRotation(
  opts: RotationProposeOptions,
): Promise<RotationProposal> {
  return (await selectRotation(opts)).proposal;
}
