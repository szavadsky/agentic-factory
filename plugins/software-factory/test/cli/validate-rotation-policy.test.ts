import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import {
  ROTATION_HOLDS,
  ROTATION_LAYERS,
  rotationPolicySchema,
} from "../../src/kernel/config.js";
import type {
  RotationDimension,
  RotationDimensionValue,
  RotationHold,
  RotationLayer,
  RotationPolicy,
} from "../../src/kernel/types.js";
import { runValidate, withTmp, writeFile } from "../helpers/validate.js";

function validPolicyObject(): RotationPolicy {
  return {
    dimensions: [
      {
        id: "impl-harness",
        slug: "FakeHarnesses",
        layer: "run",
        location: "aliases.implementer.harness",
        hold: "rotate",
        values: [
          {
            name: "fake-a",
            fragment: {
              aliases: { implementer: { harness: "fake-a", model: "fake/m1" } },
            },
          },
          {
            name: "fake-b",
            fragment: {
              aliases: { implementer: { harness: "fake-b", model: "fake/m2" } },
            },
          },
        ],
      },
      {
        id: "sandbox",
        slug: "FakeSandbox",
        layer: "run",
        location: "sandbox",
        hold: "on-evidence",
        values: [
          {
            name: "present",
            fragment: { sandbox: { binary: "/usr/bin/fake-box", args: [] } },
          },
          {
            name: "absent",
            fragment: { sandbox: null },
          },
        ],
      },
      {
        id: "quota",
        slug: "FakeQuota",
        layer: "run",
        location: "aliases.*.subscription",
        hold: "while-pool-exhausted",
        values: [
          {
            name: "normal",
            fragment: { aliases: { implementer: { subscription: null } } },
          },
          {
            name: "exhausted",
            fragment: { aliases: { implementer: { subscription: "pool-b" } } },
          },
        ],
      },
      {
        id: "arch-flow",
        slug: "FakeArchFlow",
        layer: "process",
        location: "architecture.flows",
        hold: "kernel",
        values: [{ name: "even" }, { name: "odd" }],
      },
      {
        id: "repo-gate-mode",
        slug: "FakeRepoSetting",
        layer: "repo",
        location: "requireGates",
        hold: "fixed",
        values: [{ name: "required" }],
      },
      {
        id: "repo-mode",
        slug: "FakeRepoMode",
        layer: "launch",
        location: "--repo",
        hold: "rotate",
        values: [
          { name: "single", target: "." },
          { name: "multi", target: "../fake-multi" },
        ],
      },
      {
        id: "warm-starts",
        slug: "FakeWarmStarts",
        layer: "process",
        location: "unconfigured",
        hold: "unconfigurable",
        note: "Not yet configurable",
        values: [],
      },
    ],
    order: ["impl-harness", "repo-mode", "quota"],
    relativeCost: {
      architect: 50,
      implementer: 2,
      reviewer: 1,
    },
  };
}

function registerPolicyPassCases(): void {
  it("exports the expected layers and holds", () => {
    const layers: readonly RotationLayer[] = ROTATION_LAYERS;
    const holds: readonly RotationHold[] = ROTATION_HOLDS;
    expect(layers).toEqual(["run", "process", "repo", "launch"]);
    expect(holds).toEqual([
      "rotate",
      "while-pool-exhausted",
      "on-evidence",
      "fixed",
      "kernel",
      "unconfigurable",
    ]);
    const policy = validPolicyObject();
    const firstDim: RotationDimension | undefined = policy.dimensions[0];
    const firstVal: RotationDimensionValue | undefined = firstDim?.values[0];
    expect(firstVal?.name).toBe("fake-a");
    expect(rotationPolicySchema.safeParse(policy).success).toBe(true);
  });

  it(
    "passes factory validate on policy.yaml, rotation-policy.yaml and --policy",
    withTmp(async (root) => {
      const content = yaml.stringify(validPolicyObject());
      for (const rel of ["policy.yaml", "rotation-policy.yaml"]) {
        const file = writeFile(root, rel, content);
        const res = await runValidate(file);
        expect(res.code).toBe(0);
        expect(res.err).toBe("");
        expect(res.out).toContain(": valid");
      }

      const custom = writeFile(root, "custom-name.yaml", content);
      const viaFlag = await runValidate(undefined, ["--policy", custom]);
      expect(viaFlag.code).toBe(0);
      expect(viaFlag.err).toBe("");
      expect(viaFlag.out).toContain(`${custom}: valid`);
    }),
  );
}

function dimAt(policy: RotationPolicy, index: number): RotationDimension {
  const dim = policy.dimensions[index];
  if (!dim) throw new Error(`missing fixture dimension at ${index}`);
  return dim;
}

function registerPolicyRejectionCases(): void {
  it(
    "rejects an unknown hold",
    withTmp(async (root) => {
      const policy = validPolicyObject();
      (dimAt(policy, 0) as unknown as Record<string, unknown>).hold =
        "sometimes";
      const file = writeFile(
        root,
        "rotation-policy.yaml",
        yaml.stringify(policy),
      );
      const res = await runValidate(file);
      expect(res.code).toBe(1);
      expect(res.err).toContain("dimensions.0.hold");
    }),
  );

  it(
    "rejects a run dimension missing fragments or declaring empty values",
    withTmp(async (root) => {
      const missingFrag = validPolicyObject();
      const val = dimAt(missingFrag, 0).values[1];
      if (!val) throw new Error("missing fixture value");
      delete val.fragment;
      const file1 = writeFile(root, "policy.yaml", yaml.stringify(missingFrag));
      const res1 = await runValidate(file1);
      expect(res1.code).toBe(1);
      expect(res1.err).toContain("is missing fragment");

      const emptyValues = validPolicyObject();
      dimAt(emptyValues, 0).values = [];
      const file2 = writeFile(root, "policy.yaml", yaml.stringify(emptyValues));
      const res2 = await runValidate(file2);
      expect(res2.code).toBe(1);
      expect(res2.err).toContain(
        "must declare at least one value with a fragment",
      );

      const nonObjectFrag = validPolicyObject();
      const targetVal = dimAt(nonObjectFrag, 0).values[0] as unknown as Record<
        string,
        unknown
      >;
      targetVal.fragment = ["not", "an", "object"];
      const file3 = writeFile(
        root,
        "policy.yaml",
        yaml.stringify(nonObjectFrag),
      );
      const res3 = await runValidate(file3);
      expect(res3.code).toBe(1);
      expect(res3.err).toContain("dimensions.0.values.0.fragment");
    }),
  );

  it(
    "rejects a while-pool-exhausted dimension whose values[0] misses a fallback key, naming it",
    withTmp(async (root) => {
      const policy = validPolicyObject();
      const quota = dimAt(policy, 2);
      const exhausted = quota.values[1];
      if (!exhausted) throw new Error("missing fixture value");
      exhausted.fragment = {
        aliases: {
          pm: { model: "fake/m3" },
          implementer: { subscription: "pool-b", effort: "high" },
        },
      };
      const file = writeFile(root, "policy.yaml", yaml.stringify(policy));
      const res = await runValidate(file);
      expect(res.code).toBe(1);
      expect(res.err).toContain('misses key "aliases.pm.model"');
      expect(res.err).toContain('misses key "aliases.implementer.effort"');
      expect(res.err).not.toContain("aliases.implementer.subscription");
    }),
  );

  it(
    "rejects a values[0] empty-object prefix that leaves a nested fallback key unset",
    withTmp(async (root) => {
      const policy = validPolicyObject();
      const quota = dimAt(policy, 2);
      const [normal, exhausted] = quota.values;
      if (!normal || !exhausted) throw new Error("missing fixture value");
      normal.fragment = { aliases: { pm: {} } };
      exhausted.fragment = { aliases: { pm: { model: "fake/m3" } } };
      const file = writeFile(root, "policy.yaml", yaml.stringify(policy));
      const res = await runValidate(file);
      expect(res.code).toBe(1);
      expect(res.err).toContain('misses key "aliases.pm.model"');
    }),
  );

  it(
    "rejects duplicate dimension ids and duplicate value names",
    withTmp(async (root) => {
      const dupDim = validPolicyObject();
      dupDim.dimensions.push({ ...dimAt(dupDim, 3) });
      const file1 = writeFile(
        root,
        "rotation-policy.yaml",
        yaml.stringify(dupDim),
      );
      const res1 = await runValidate(file1);
      expect(res1.code).toBe(1);
      expect(res1.err).toContain('duplicate dimension id "arch-flow"');

      const dupVal = validPolicyObject();
      dimAt(dupVal, 3).values.push({ name: "even" });
      const file2 = writeFile(
        root,
        "rotation-policy.yaml",
        yaml.stringify(dupVal),
      );
      const res2 = await runValidate(file2);
      expect(res2.code).toBe(1);
      expect(res2.err).toContain('declares duplicate value "even"');
    }),
  );

  it(
    "rejects order naming an unknown id or repeating an id",
    withTmp(async (root) => {
      const unknownOrder = validPolicyObject();
      unknownOrder.order.push("ghost-dimension");
      const file1 = writeFile(
        root,
        "rotation-policy.yaml",
        yaml.stringify(unknownOrder),
      );
      const res1 = await runValidate(file1);
      expect(res1.code).toBe(1);
      expect(res1.err).toContain(
        'order names unknown dimension id "ghost-dimension"',
      );

      const repeatOrder = validPolicyObject();
      repeatOrder.order.push("impl-harness");
      const file2 = writeFile(
        root,
        "rotation-policy.yaml",
        yaml.stringify(repeatOrder),
      );
      const res2 = await runValidate(file2);
      expect(res2.code).toBe(1);
      expect(res2.err).toContain(
        'order lists dimension id "impl-harness" more than once',
      );
    }),
  );

  it(
    "rejects unknown top-level keys, negative relativeCost, and invalid YAML",
    withTmp(async (root) => {
      const extraKey = { ...validPolicyObject(), extra: true };
      const file1 = writeFile(root, "policy.yaml", yaml.stringify(extraKey));
      const res1 = await runValidate(file1);
      expect(res1.code).toBe(1);
      expect(res1.err).toContain("Unrecognized key");

      const negCost = validPolicyObject();
      negCost.relativeCost.implementer = -1;
      const file2 = writeFile(root, "policy.yaml", yaml.stringify(negCost));
      const res2 = await runValidate(file2);
      expect(res2.code).toBe(1);
      expect(res2.err).toContain("relativeCost.implementer");

      const file3 = writeFile(root, "policy.yaml", "dimensions: [\n");
      const res3 = await runValidate(file3);
      expect(res3.code).toBe(1);
      expect(res3.err).toContain("invalid YAML");
    }),
  );
}

describe("factory validate: rotation policy", () => {
  registerPolicyPassCases();
  registerPolicyRejectionCases();
});
