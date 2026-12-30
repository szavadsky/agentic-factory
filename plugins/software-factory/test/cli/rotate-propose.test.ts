import { describe, expect, it } from "bun:test";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { loadRunConfig } from "../../src/kernel/config.js";
import { quotaPoolsPath } from "../../src/kernel/quota-pools.js";
import { proposeRotation } from "../../src/kernel/rotation-propose.js";
import type { RotationPolicy } from "../../src/kernel/types.js";
import {
  appendEntry,
  entry,
  type Fixture,
  fixture,
  NOW,
  policyOf,
  renderIn,
  run,
  write,
} from "../helpers/rotate-fixture.js";
import { makeTmp } from "../helpers/tmp.js";
import { withTmp } from "../helpers/validate.js";

describe("rotate propose", () => {
  function dim(
    id: string,
    hold: RotationPolicy["dimensions"][number]["hold"],
    values: string[] = ["x", "y"],
    key = id,
  ): RotationPolicy["dimensions"][number] {
    return {
      id,
      slug: "Fake",
      layer: "run",
      location: `priceIds.${key}`,
      hold,
      values: values.map((name) => ({
        name,
        fragment: { priceIds: { [key]: name } },
      })),
    };
  }

  const ORDERED = policyOf([
    dim("a", "rotate"),
    dim("b", "on-evidence"),
    dim("c", "rotate"),
    dim("d", "kernel"),
    dim("e", "fixed", ["only"]),
    {
      id: "f",
      slug: "Fake",
      layer: "process",
      location: "unconfigured",
      hold: "unconfigurable",
      values: [],
    },
    dim("q", "while-pool-exhausted", ["normal", "pool-exhausted"]),
  ]);

  async function propose(f: Fixture, now = NOW) {
    return await proposeRotation({
      policyPath: f.policy,
      runConfigPath: f.base,
      journalPath: f.journal,
      repo: f.repo,
      now: () => now,
    });
  }

  it(
    "starts at the first order entry on an empty journal, then walks past the last changed and skips held holds",
    withTmp(async (root) => {
      const f = fixture(root, ORDERED, { priceIds: { a: "x", c: "x" } });
      expect(await propose(f)).toMatchObject({
        dimensionId: "a",
        from: "x",
        to: "y",
      });
      appendEntry(f.journal, "a");
      // b is on-evidence: c is next
      expect(await propose(f)).toMatchObject({
        dimensionId: "c",
        from: "x",
        to: "y",
      });
      appendEntry(f.journal, "c");
      // d kernel, e fixed, f unconfigurable, q with no exhausted pool: wraps to a
      expect((await propose(f)).dimensionId).toBe("a");
    }),
  );

  it(
    "uses only the last journal entry and treats changed: null as a fresh start",
    withTmp(async (root) => {
      const f = fixture(root, ORDERED, { priceIds: { a: "x", c: "x" } });
      appendEntry(f.journal, "c");
      appendEntry(f.journal, "a");
      expect((await propose(f)).dimensionId).toBe("c");
      appendEntry(f.journal, null);
      expect((await propose(f)).dimensionId).toBe("a");
    }),
  );

  it(
    "takes the value after the current one, wrapping, and the first when current is custom",
    withTmp(async (root) => {
      const three = policyOf([dim("a", "rotate", ["x", "y", "z"])]);
      const atLast = fixture(root, three, { priceIds: { a: "z" } });
      expect(await propose(atLast)).toMatchObject({ from: "z", to: "x" });
      const custom = fixture(makeTmp("factory-rotate-c-"), three, {
        priceIds: { a: "other" },
      });
      expect(await propose(custom)).toMatchObject({ from: "custom", to: "x" });
    }),
  );

  it(
    "takes while-pool-exhausted only while a pool is exhausted and the config is not already on its fallback",
    withTmp(async (root) => {
      const f = fixture(root, ORDERED, {
        priceIds: { a: "x", c: "x", q: "normal" },
      });
      write(quotaPoolsPath({ sessionsDir: path.join(root, "sessions") }), {
        pools: { "pool-a": { resetAt: new Date(NOW + 60_000).toISOString() } },
      });
      appendEntry(f.journal, "c");
      expect(await propose(f)).toMatchObject({
        dimensionId: "q",
        from: "normal",
        to: "pool-exhausted",
      });
      // the pool recovered
      expect((await propose(f, NOW + 120_000)).dimensionId).toBe("a");

      const alreadyFallback = fixture(makeTmp("factory-rotate-q-"), ORDERED, {
        priceIds: { a: "x", c: "x", q: "pool-exhausted" },
      });
      write(
        quotaPoolsPath({
          sessionsDir: path.join(
            path.dirname(alreadyFallback.base),
            "..",
            "sessions",
          ),
        }),
        {
          pools: {
            "pool-a": { resetAt: new Date(NOW + 60_000).toISOString() },
          },
        },
      );
      appendEntry(alreadyFallback.journal, "c");
      expect((await propose(alreadyFallback)).dimensionId).toBe("a");
    }),
  );

  describe("pool recovery revert", () => {
    const POOL: RotationPolicy["dimensions"][number] = {
      id: "q",
      slug: "Fake",
      layer: "run",
      location: "priceIds",
      hold: "while-pool-exhausted",
      values: [
        { name: "normal", fragment: { priceIds: { m: "n", k: "n" } } },
        { name: "pool-exhausted", fragment: { priceIds: { m: "f", k: "f" } } },
      ],
    };
    const POLICY = policyOf([POOL, dim("a", "rotate")]);

    function exhaustPool(root: string): void {
      write(quotaPoolsPath({ sessionsDir: path.join(root, "sessions") }), {
        pools: { "pool-a": { resetAt: new Date(NOW + 60_000).toISOString() } },
      });
    }

    it(
      "proposes values[0] for a recovered pool on the fallback and renders every fallback key",
      withTmp(async (root) => {
        const f = fixture(root, POLICY, {
          priceIds: { m: "f", k: "f", a: "x" },
        });
        exhaustPool(root);
        // exhausted and already on the fallback: the walk moves on
        expect((await propose(f)).dimensionId).toBe("a");
        expect(await propose(f, NOW + 120_000)).toMatchObject({
          dimensionId: "q",
          from: "pool-exhausted",
          to: "normal",
        });
        // the render CLI reads the real clock, long past the reset
        const res = await renderIn(f);
        expect(res.err).toBe("");
        expect(res.code).toBe(0);
        expect(loadRunConfig(f.out).priceIds).toEqual({
          m: "n",
          k: "n",
          a: "x",
        });
      }),
    );

    it(
      "returns the revert ahead of the order walk even when a rotate dimension comes first",
      withTmp(async (root) => {
        const policy = policyOf([dim("a", "rotate"), POOL]);
        const f = fixture(root, policy, {
          priceIds: { m: "f", k: "f", a: "x" },
        });
        expect(await propose(f, NOW + 120_000)).toMatchObject({
          dimensionId: "q",
          to: "normal",
        });
        // once the config is back on values[0], the walk resumes from the journal
        const reverted = fixture(makeTmp("factory-rotate-v-"), policy, {
          priceIds: { m: "n", k: "n", a: "x" },
        });
        appendEntry(reverted.journal, "q");
        expect((await propose(reverted, NOW + 120_000)).dimensionId).toBe("a");
      }),
    );

    it(
      "falls through for a recovered pool whose config matches no value, or already sits at values[0]",
      withTmp(async (root) => {
        const custom = fixture(root, POLICY, {
          priceIds: { m: "f", k: "other", a: "x" },
        });
        expect((await propose(custom, NOW + 120_000)).dimensionId).toBe("a");

        const atNormal = fixture(makeTmp("factory-rotate-r-"), POLICY, {
          priceIds: { m: "n", k: "n", a: "x" },
        });
        expect((await propose(atNormal, NOW + 120_000)).dimensionId).toBe("a");
      }),
    );

    it(
      "still proposes the fallback while a pool is exhausted and the config is on normal",
      withTmp(async (root) => {
        const f = fixture(root, POLICY, {
          priceIds: { m: "n", k: "n", a: "x" },
        });
        exhaustPool(root);
        expect(await propose(f)).toMatchObject({
          dimensionId: "q",
          from: "normal",
          to: "pool-exhausted",
        });
      }),
    );
  });

  it(
    "fails loudly on a missing journal, an unknown changed id and a policy with nothing to rotate",
    withTmp(async (root) => {
      const f = fixture(root, ORDERED, { priceIds: { a: "x", c: "x" } });
      removeFileSync(f.journal);
      await expect(propose(f)).rejects.toThrow("journal not found");

      write(f.journal, entry("nope"));
      await expect(propose(f)).rejects.toThrow('"nope" is not in the policy');

      write(f.journal, "```rotation\nlaunch: r1\n```\n");
      await expect(propose(f)).rejects.toThrow('needs "changed"');

      const none = fixture(
        makeTmp("factory-rotate-n-"),
        policyOf([dim("b", "on-evidence"), dim("d", "kernel")]),
      );
      await expect(propose(none)).rejects.toThrow("no eligible dimension");
    }),
  );

  it(
    "prints the proposal from the CLI and reports missing flags",
    withTmp(async (root) => {
      const f = fixture(root, ORDERED, { priceIds: { a: "x", c: "x" } });
      const res = await run([
        "propose",
        "--policy",
        f.policy,
        "--run-config",
        f.base,
        "--journal",
        f.journal,
      ]);
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      expect(res.out).toContain("a: x -> y");

      const noJournal = await run([
        "propose",
        "--policy",
        f.policy,
        "--run-config",
        f.base,
      ]);
      expect(noJournal.code).toBe(1);
      expect(noJournal.err).toContain("requires --journal");
    }),
  );
});
