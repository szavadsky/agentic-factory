import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  loadRunConfig,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { loadConfigs } from "../../src/kernel/config/run.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { SLOW_FAST_MODE_STEP } from "../../src/kernel/slow-fast.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { RotationPolicy } from "../../src/kernel/types.js";
import {
  appendEntry,
  fixture,
  type Fixture,
  IMPL_MODEL,
  parsedTarget,
  policyOf,
  renderArgs,
  renderIn,
  run,
  write,
  writtenChild,
} from "../helpers/rotate-fixture.js";
import { makeTmp } from "../helpers/tmp.js";
import { withTmp } from "../helpers/validate.js";

describe("rotate render", () => {
  it(
    "writes a minimal child whose load deep-equals the schema-parsed target",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const res = await renderIn(f);
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      expect(res.out).toContain("impl-model: fake-plain -> other-max");

      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
      });
      const current = loadRunConfig(f.base) as unknown as {
        aliases: { implementer: Record<string, unknown> };
      };
      const target = structuredClone(current);
      Object.assign(target.aliases.implementer, {
        model: "other-model",
        effort: "max",
      });
      expect(loadRunConfig(f.out)).toEqual(
        parsedTarget(target as unknown as Record<string, unknown>),
      );
    }),
  );

  it(
    "removes a key with null",
    withTmp(async (root) => {
      const f = fixture(
        root,
        policyOf([IMPL_MODEL]),
        {},
        {
          model: "other-model",
          effort: "max",
        },
      );
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "fake-model", effort: null } },
      });
      const loaded = loadRunConfig(f.out);
      expect(loaded.aliases.implementer?.effort).toBeUndefined();
      expect(loaded.aliases.implementer?.model).toBe("fake-model");
    }),
  );

  it(
    "replaces an array whole instead of merging it",
    withTmp(async (root) => {
      const policy = policyOf([
        {
          id: "env",
          slug: "FakeEnv",
          layer: "run",
          location: "envAllowlist",
          hold: "rotate",
          values: [
            { name: "narrow", fragment: { envAllowlist: ["A"] } },
            { name: "wide", fragment: { envAllowlist: ["A", "B", "C"] } },
          ],
        },
      ]);
      const f = fixture(root, policy, { envAllowlist: ["A", "B", "C"] });
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        envAllowlist: ["A"],
      });
      expect(loadRunConfig(f.out).envAllowlist).toEqual(["A"]);
    }),
  );

  const SEMAPHORES: RotationPolicy["dimensions"] = [
    {
      id: "semaphores",
      slug: "ConfigSemaphores",
      layer: "run",
      location: "semaphores",
      hold: "rotate",
      values: [
        {
          name: "one",
          fragment: { semaphores: [{ name: "turns", max: 3 }] },
        },
        {
          name: "two",
          fragment: {
            semaphores: [
              { name: "turns", max: 3 },
              { name: "extra", max: 2 },
            ],
          },
        },
      ],
    },
  ];

  it(
    "emits only the semaphores the target appends after the base's list",
    withTmp(async (root) => {
      const f = fixture(root, policyOf(SEMAPHORES), {
        semaphores: [{ name: "turns", max: 3 }],
      });
      const res = await renderIn(f);
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        semaphores: [{ name: "extra", max: 2 }],
      });
      expect(loadRunConfig(f.out).semaphores).toEqual([
        { name: "turns", max: 3 },
        { name: "extra", max: 2 },
      ]);
    }),
  );

  it(
    "refuses a target that drops a base semaphore, naming the key, and writes nothing",
    withTmp(async (root) => {
      const f = fixture(root, policyOf(SEMAPHORES), {
        semaphores: [
          { name: "turns", max: 3 },
          { name: "extra", max: 2 },
        ],
      });
      const res = await renderIn(f);
      expect(res.code).toBe(1);
      expect(res.err).toContain("semaphores");
      expect(res.err).toContain('"extra"');
      expect(fs.readdirSync(path.dirname(f.out)).sort()).toEqual(["base.yaml"]);
    }),
  );

  it(
    "refuses a target that reorders base semaphores",
    withTmp(async (root) => {
      const reordered = policyOf([
        {
          ...SEMAPHORES[0]!,
          values: [
            {
              name: "a",
              fragment: {
                semaphores: [
                  { name: "extra", max: 2 },
                  { name: "turns", max: 3 },
                ],
              },
            },
            { name: "b", fragment: { semaphores: [] } },
          ],
        },
      ]);
      const f = fixture(root, reordered, {
        semaphores: [
          { name: "turns", max: 3 },
          { name: "extra", max: 2 },
        ],
      });
      // current matches neither value, so the first (reordered) is proposed
      const res = await renderIn(f);
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        "semaphores: target drops, changes or reorders",
      );
      expect(fs.existsSync(f.out)).toBe(false);
    }),
  );

  it(
    "writes nothing and exits non-zero for a target the validator refuses",
    withTmp(async (root) => {
      const unpriced = policyOf([
        {
          ...IMPL_MODEL,
          values: [
            IMPL_MODEL.values[0]!,
            {
              name: "unpriced",
              fragment: { aliases: { implementer: { model: "ghost-model" } } },
            },
          ],
        },
      ]);
      const f = fixture(root, unpriced);
      const res = await renderIn(f);
      expect(res.code).toBe(1);
      expect(res.err).toContain('model "ghost-model" has no price table entry');
      expect(fs.readdirSync(path.dirname(f.out)).sort()).toEqual(["base.yaml"]);

      const badSchema = policyOf([
        {
          ...IMPL_MODEL,
          values: [
            IMPL_MODEL.values[0]!,
            {
              name: "bad",
              fragment: { limits: { iterations: -1 } },
            },
          ],
        },
      ]);
      const g = fixture(makeTmp("factory-rotate-bad-"), badSchema);
      const bad = await renderIn(g);
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("invalid target config");
      expect(fs.existsSync(g.out)).toBe(false);
    }),
  );

  it(
    "keeps an existing --out intact when the render is refused",
    withTmp(async (root) => {
      const f = fixture(root, policyOf(SEMAPHORES), {
        semaphores: [
          { name: "turns", max: 3 },
          { name: "extra", max: 2 },
        ],
      });
      write(f.out, "extends: base.yaml\n");
      const res = await renderIn(f);
      expect(res.code).toBe(1);
      expect(fs.readFileSync(f.out, "utf8")).toBe("extends: base.yaml\n");
    }),
  );

  it(
    "extends the root of the chain when the current config is itself a child, keeping its earlier change",
    withTmp(async (root) => {
      const policy = policyOf([
        IMPL_MODEL,
        {
          id: "env",
          slug: "FakeEnv",
          layer: "run",
          location: "envAllowlist",
          hold: "rotate",
          values: [
            { name: "narrow", fragment: { envAllowlist: ["A"] } },
            { name: "wide", fragment: { envAllowlist: ["A", "B"] } },
          ],
        },
      ]);
      const f = fixture(root, policy, { envAllowlist: ["A"] });
      expect((await renderIn(f)).code).toBe(0);
      const previous = path.join(root, "run/previous.yaml");
      fs.renameSync(f.out, previous);
      appendEntry(f.journal, "impl-model");

      const res = await renderIn(f, previous);
      expect(res.code).toBe(0);
      expect(res.out).toContain("env: narrow -> wide");
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
        envAllowlist: ["A", "B"],
      });
    }),
  );

  it(
    "pins a recorded slow/fast mode as a scalar unless the policy delegates it",
    withTmp(async (root) => {
      const gate = (
        hold: "rotate" | "kernel",
      ): RotationPolicy["dimensions"][number] => ({
        id: "gate",
        slug: "FastSlowRotate",
        layer: "run",
        location: "slowFastGate.mode",
        hold,
        values: [
          { name: "off", fragment: { slowFastGate: { mode: "off" } } },
          { name: "steer", fragment: { slowFastGate: { mode: "steer" } } },
        ],
      });
      const f = fixture(root, policyOf([IMPL_MODEL, gate("rotate")]), {
        slowFastGate: { mode: "steer" },
      });
      // chosen dimension changes alone: the pinned scalar leaves the gate untouched
      expect((await renderIn(f)).code).toBe(0);
      expect(writtenChild(f).slowFastGate).toBeUndefined();

      appendEntry(f.journal, "impl-model");
      const second = await renderIn(f);
      expect(second.out).toContain("gate: steer -> off");
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        slowFastGate: { mode: "off" },
      });
    }),
  );
  it(
    "renders a launch-layer change as the unchanged config",
    withTmp(async (root) => {
      const launch = policyOf([
        {
          id: "repo-mode",
          slug: "MultiRepoProjectsDogFeed",
          layer: "launch",
          location: "--repo",
          hold: "rotate",
          values: [
            { name: "single", target: "." },
            { name: "multi", target: "../fake-multi" },
          ],
        },
      ]);
      const f = fixture(root, launch);
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(res.out).toContain("launch-layer change");
      expect(writtenChild(f)).toEqual({ extends: "base.yaml" });
    }),
  );

  it(
    "refuses --probe, a missing flag and an --out that would overwrite the base",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL]));
      const probe = await run([...renderArgs(f), "--probe"]);
      expect(probe.code).toBe(1);
      expect(probe.err).toContain("--probe: not implemented");
      expect(fs.existsSync(f.out)).toBe(false);

      const noOut = await run(renderArgs(f).slice(0, -2));
      expect(noOut.code).toBe(1);
      expect(noOut.err).toContain("requires --out");

      const clobber = await run([...renderArgs(f).slice(0, -1), f.base]);
      expect(clobber.code).toBe(1);
      expect(clobber.err).toContain("must not overwrite the base");
    }),
  );
});

describe("rotate render slow/fast pin", () => {
  // Records slow/fast modes the way the kernel does (rotate-list.test.ts:360):
  // the CLI render resolves its target from process.cwd(), so record there.
  async function recordSlowFast(f: Fixture): Promise<void> {
    const target = resolveLaunchTarget(process.cwd());
    const configs = loadConfigs(target, { runConfigPath: f.base });
    const paths = resolveGoalPaths(configs, target, "demo-goal");
    const store = createFolderStore(
      path.join(f.root, "goal"),
      undefined,
      configs.process.taskTypes,
      undefined,
      paths.recordsDir,
    );
    await store.appendRecord(scriptMeta(0, SLOW_FAST_MODE_STEP), {
      ok: true,
      slowFastMode: "off",
    });
    await store.appendRecord(scriptMeta(0, SLOW_FAST_MODE_STEP), {
      ok: true,
      slowFastMode: "steer",
    });
  }

  it(
    "pins the kernel-recorded mode as a scalar when the base configures the gate as a list",
    withTmp(async (root) => {
      const gate: RotationPolicy["dimensions"][number] = {
        id: "gate",
        slug: "FastSlowRotate",
        layer: "run",
        location: "slowFastGate.mode",
        hold: "rotate",
        values: [
          { name: "off", fragment: { slowFastGate: { mode: "off" } } },
          { name: "steer", fragment: { slowFastGate: { mode: "steer" } } },
        ],
      };
      const f = fixture(root, policyOf([IMPL_MODEL, gate]), {
        slowFastGate: { mode: ["off", "steer", "separate"] },
      });
      await recordSlowFast(f);
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(res.out).toContain("impl-model: fake-plain -> other-max");
      // Without the pin the child would carry no slowFastGate key (the base's
      // list survives untouched); with it exactly one dimension changes.
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
        slowFastGate: { mode: "steer" },
      });
    }),
  );

  it(
    "leaves the gate unpinned when the policy holds it kernel",
    withTmp(async (root) => {
      const gate: RotationPolicy["dimensions"][number] = {
        id: "gate",
        slug: "FastSlowRotate",
        layer: "run",
        location: "slowFastGate.mode",
        hold: "kernel",
        values: [
          { name: "off", fragment: { slowFastGate: { mode: "off" } } },
          { name: "steer", fragment: { slowFastGate: { mode: "steer" } } },
        ],
      };
      const f = fixture(root, policyOf([IMPL_MODEL, gate]), {
        slowFastGate: { mode: ["off", "steer", "separate"] },
      });
      await recordSlowFast(f);
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
      });
    }),
  );
});
