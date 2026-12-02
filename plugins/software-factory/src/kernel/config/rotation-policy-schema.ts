/** Rotation policy schema: dimension table, value fragments/targets, holds and order. */

import { z } from "zod";
import type {
  RotationHold,
  RotationLayer,
  RotationPolicy,
} from "./rotation-policy-types.js";

export const ROTATION_LAYERS = [
  "run",
  "process",
  "repo",
  "launch",
] as const satisfies readonly RotationLayer[];

export const ROTATION_HOLDS = [
  "rotate",
  "while-pool-exhausted",
  "on-evidence",
  "fixed",
  "kernel",
  "unconfigurable",
] as const satisfies readonly RotationHold[];

const rotationLayerSchema = z.enum(ROTATION_LAYERS);

const rotationHoldSchema = z.enum(ROTATION_HOLDS);

const rotationDimensionValueSchema = z
  .object({
    name: z.string().min(1),
    fragment: z.record(z.string(), z.unknown()).optional(),
    target: z.string().min(1).optional(),
  })
  .strict();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Paths to every leaf a fragment sets; null, scalars, arrays and empty objects are leaves. */
function fragmentKeyPaths(
  fragment: unknown,
  prefix: string[] = [],
): string[][] {
  if (!isPlainRecord(fragment) || Object.keys(fragment).length === 0) {
    return [prefix];
  }
  return Object.entries(fragment).flatMap(([key, value]) =>
    fragmentKeyPaths(value, [...prefix, key]),
  );
}

/** Whether the fragment sets the path, directly or through a leaf at one of its prefixes. */
function fragmentCovers(fragment: unknown, keyPath: string[]): boolean {
  let node: unknown = fragment;
  for (const key of keyPath) {
    // An empty object merges as a no-op, so only a non-object leaf replaces the whole subtree.
    if (!isPlainRecord(node)) return true;
    if (!(key in node)) return false;
    node = node[key];
  }
  return true;
}

const rotationDimensionSchema = z
  .object({
    id: z.string().min(1),
    slug: z.string().min(1),
    layer: rotationLayerSchema,
    location: z.string().min(1),
    values: z.array(rotationDimensionValueSchema),
    hold: rotationHoldSchema,
    note: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((dim, ctx) => {
    const seenValues = new Set<string>();
    for (const [index, value] of dim.values.entries()) {
      if (seenValues.has(value.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["values", index, "name"],
          message: `dimension "${dim.id}" declares duplicate value "${value.name}"`,
        });
      }
      seenValues.add(value.name);
    }
    if (dim.layer !== "run") return;
    if (dim.values.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["values"],
        message: `run dimension "${dim.id}" must declare at least one value with a fragment`,
      });
      return;
    }
    for (const [index, value] of dim.values.entries()) {
      if (value.fragment === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["values", index, "fragment"],
          message: `run dimension "${dim.id}" value "${value.name}" is missing fragment`,
        });
      }
    }
    if (dim.hold !== "while-pool-exhausted") return;
    const normal = dim.values[0];
    if (normal?.fragment === undefined) return;
    // A revert renders values[0] alone, so it must overwrite every key a fallback sets.
    for (const other of dim.values.slice(1)) {
      if (other.fragment === undefined) continue;
      for (const keyPath of fragmentKeyPaths(other.fragment)) {
        if (!fragmentCovers(normal.fragment, keyPath)) {
          ctx.addIssue({
            code: "custom",
            path: ["values", 0, "fragment"],
            message: `dimension "${dim.id}" values[0] "${normal.name}" fragment misses key "${keyPath.join(".")}" set by value "${other.name}"`,
          });
        }
      }
    }
  });

export const rotationPolicySchema: z.ZodType<RotationPolicy> = z
  .object({
    dimensions: z.array(rotationDimensionSchema),
    order: z.array(z.string().min(1)),
    relativeCost: z.record(z.string().min(1), z.number().nonnegative()),
  })
  .strict()
  .superRefine((policy, ctx) => {
    const ids = new Set<string>();
    for (const [index, dim] of policy.dimensions.entries()) {
      if (ids.has(dim.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["dimensions", index, "id"],
          message: `duplicate dimension id "${dim.id}"`,
        });
      }
      ids.add(dim.id);
    }
    const seenOrder = new Set<string>();
    for (const [index, id] of policy.order.entries()) {
      if (!ids.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["order", index],
          message: `order names unknown dimension id "${id}"`,
        });
        continue;
      }
      if (seenOrder.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["order", index],
          message: `order lists dimension id "${id}" more than once`,
        });
      }
      seenOrder.add(id);
    }
  });
