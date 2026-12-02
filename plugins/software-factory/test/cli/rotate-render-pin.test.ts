import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfigs } from "../../src/kernel/config/run.js";
import {
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { resolveRotationList } from "../../src/kernel/rotation-list.js";
import { SLOW_FAST_MODE_STEP } from "../../src/kernel/slow-fast.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { RotationPolicy } from "../../src/kernel/types.js";
import {
  type Fixture,
  fixture,
  IMPL_MODEL,
  policyOf,
  renderIn,
  write,
  writtenChild,
} from "../helpers/rotate-fixture.js";
import { makeTmp } from "../helpers/tmp.js";
import { withTmp } from "../helpers/validate.js";

describe("rotate render slow/fast pin", () => {
  // Records slow/fast modes the way the kernel does (rotate-list.test.ts:360):
  // the CLI render resolves its target from process.cwd(), so record there.
  async function recordSlowFast(
    f: Fixture,
    modes: readonly string[] = ["off", "steer"],
  ): Promise<void> {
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
    for (const mode of modes) {
      await store.appendRecord(scriptMeta(0, SLOW_FAST_MODE_STEP), {
        ok: true,
        slowFastMode: mode as never,
      });
    }
  }

  const gateDim = (
    hold: "rotate" | "kernel" = "rotate",
    values: RotationPolicy["dimensions"][number]["values"] = [
      { name: "off", fragment: { slowFastGate: { mode: "off" } } },
      { name: "steer", fragment: { slowFastGate: { mode: "steer" } } },
    ],
  ): RotationPolicy["dimensions"][number] => ({
    id: "gate",
    slug: "FastSlowRotate",
    layer: "run",
    location: "slowFastGate.mode",
    hold,
    values,
  });

  it(
    "pins the kernel-recorded mode as a scalar when the base configures the gate as a list",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL, gateDim()]), {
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
    "pins a list base with no record to the list's first entry as a scalar",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL, gateDim()]), {
        slowFastGate: { mode: ["steer", "separate"] },
      });
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(res.out).toContain("impl-model: fake-plain -> other-max");
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
        slowFastGate: { mode: "steer" },
      });

      const child = write(path.join(root, "run/child-in.yaml"), {
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
      });
      const fromChild = await renderIn(f, child);
      expect(fromChild.code).toBe(0);
      expect(fromChild.out).toContain("impl-model: other-max -> fake-plain");
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        slowFastGate: { mode: "steer" },
      });
    }),
  );

  it(
    "pins a recorded mode outside the policy values as that raw mode string",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL, gateDim()]), {
        slowFastGate: { mode: ["off", "steer", "separate"] },
      });
      await recordSlowFast(f, ["off", "separate"]);
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
        slowFastGate: { mode: "separate" },
      });

      const renamed = fixture(
        makeTmp("factory-rotate-renamed-"),
        policyOf([
          IMPL_MODEL,
          gateDim("rotate", [
            { name: "mode-off", fragment: { slowFastGate: { mode: "off" } } },
            {
              name: "mode-steer",
              fragment: { slowFastGate: { mode: "steer" } },
            },
          ]),
        ]),
        { slowFastGate: { mode: ["off", "steer", "separate"] } },
      );
      await recordSlowFast(renamed, ["steer"]);
      const renamedRes = await renderIn(renamed);
      expect(renamedRes.code).toBe(0);
      expect(writtenChild(renamed)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
        slowFastGate: { mode: "steer" },
      });

      const omitted = fixture(
        makeTmp("factory-rotate-omitted-"),
        policyOf([IMPL_MODEL]),
        { slowFastGate: { mode: ["off", "steer", "separate"] } },
      );
      await recordSlowFast(omitted, ["separate"]);
      const omittedRes = await renderIn(omitted);
      expect(omittedRes.code).toBe(0);
      expect(writtenChild(omitted)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
        slowFastGate: { mode: "separate" },
      });
    }),
  );

  it(
    "leaves the gate unpinned when the policy holds it kernel",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL, gateDim("kernel")]), {
        slowFastGate: { mode: ["off", "steer", "separate"] },
      });
      await recordSlowFast(f);
      const res = await renderIn(f);
      expect(res.code).toBe(0);
      expect(writtenChild(f)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
      });

      const noRecord = fixture(
        makeTmp("factory-rotate-kernel-empty-"),
        policyOf([IMPL_MODEL, gateDim("kernel")]),
        { slowFastGate: { mode: ["off", "steer", "separate"] } },
      );
      const noRecordRes = await renderIn(noRecord);
      expect(noRecordRes.code).toBe(0);
      expect(writtenChild(noRecord)).toEqual({
        extends: "base.yaml",
        aliases: { implementer: { model: "other-model", effort: "max" } },
      });
    }),
  );

  it(
    "refuses with a named reason when the recorded mode is not a valid mode",
    withTmp(async (root) => {
      const f = fixture(root, policyOf([IMPL_MODEL, gateDim()]), {
        slowFastGate: { mode: ["off", "steer", "separate"] },
      });
      await recordSlowFast(f, ["bogus"]);
      await expect(
        resolveRotationList({
          policyPath: f.policy,
          runConfigPath: f.base,
        }),
      ).rejects.toThrow('invalid recorded slowFastMode "bogus"');

      const res = await renderIn(f);
      expect(res.code).toBe(1);
      expect(res.err).toContain('invalid recorded slowFastMode "bogus"');
      expect(fs.existsSync(f.out)).toBe(false);

      const omitted = fixture(
        makeTmp("factory-rotate-invalid-omitted-"),
        policyOf([IMPL_MODEL]),
        { slowFastGate: { mode: ["off", "steer", "separate"] } },
      );
      await recordSlowFast(omitted, ["bogus"]);
      const omittedRes = await renderIn(omitted);
      expect(omittedRes.code).toBe(1);
      expect(omittedRes.err).toContain('invalid recorded slowFastMode "bogus"');
      expect(fs.existsSync(omitted.out)).toBe(false);
    }),
  );
});
