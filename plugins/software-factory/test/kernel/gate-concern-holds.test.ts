import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { holdsDir, readHolds } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { syncSeparateHolds } from "../../src/kernel/separate-hold.js";
import { fixture, type Fixture } from "./gate-concern-fixtures.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function holdSlugs(file: string): string[] {
  const parsed = yaml.parse(fs.readFileSync(file, "utf8")) as {
    slugs?: string[];
  };
  return parsed.slugs ?? [];
}

async function syncHolds(runtime: Fixture["runtime"], iteration: number) {
  await syncSeparateHolds(runtime, {
    iteration,
    tasks: await runtime.store.listTasks(),
    records: await runtime.store.listRecords(),
  });
}

async function appendGreen(runtime: Fixture["runtime"], seq = 4) {
  await runtime.store.appendRecord(scriptMeta(seq, "tester"), {
    ok: true,
    checks: [
      {
        name: "e2e",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "ok",
      },
    ],
  });
}

async function appendUnresolvedGreen(runtime: Fixture["runtime"], seq = 4) {
  await runtime.store.appendRecord(scriptMeta(seq, "tester"), {
    ok: false,
    checks: [
      {
        name: "e2e",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "ok",
        details: {
          kind: "infra",
          cause: "seam cleanup unresolved: process table read failed",
          cleanup: {
            kind: "infra",
            cause: "seam cleanup unresolved: process table read failed",
          },
        },
      },
    ],
  });
}

async function appendRed(
  runtime: Fixture["runtime"],
  redCheck: CheckResult,
  concern: Fixture["concern"],
  seq = 5,
) {
  await runtime.store.appendRecord(scriptMeta(seq, "tester"), {
    ok: false,
    checks: [redCheck],
    outcome: outcome({ summary: "red", concerns: [concern] }),
  });
}

async function closeGateConcern(
  runtime: Fixture["runtime"],
  gateIdentity: string,
  reason = "the check was removed",
) {
  await runtime.store.mailbox.write(
    "holds",
    `${gateIdentity}.yaml`,
    yaml.stringify({ slugs: [], goal: false, closed: reason }),
  );
}

/** Every hold on disk. */
async function diskHolds(store: Fixture["runtime"]["store"]) {
  return (await readHolds(store)).holds;
}

function closedHoldPath(
  fixture: Pick<Fixture, "runtime" | "gateIdentity">,
): string {
  return path.join(
    holdsDir(fixture.runtime.store),
    `${fixture.gateIdentity}.yaml`,
  );
}

/** Pins the closed hold's mtime so close ordering against record timestamps is deterministic. */
function setCloseTime(
  fixture: Pick<Fixture, "runtime" | "gateIdentity">,
  mtimeMs: number,
): void {
  const time = new Date(mtimeMs);
  fs.utimesSync(closedHoldPath(fixture), time, time);
}

/** The timestamp of the first green `e2e` tester record, in epoch milliseconds. */
async function greenEndedAt(runtime: Fixture["runtime"]): Promise<number> {
  const record = (await runtime.store.listRecords()).find(
    (r) =>
      r.step === "tester" && r.checks?.some((c) => c.name === "e2e" && c.ok),
  );
  if (record === undefined) {
    throw new Error("no green e2e tester record");
  }
  return Date.parse(record.endedAt ?? record.startedAt);
}

const feature = (slug: string) =>
  task(slug, { body: `Do ${slug}.\nDone when: ${slug} works.` });

describe("gate concern exits", () => {
  it("keeps the hold across an architect turn, releases it on the fix merge, and closes the concern only on green", async () => {
    const { repo, runtime, gateIdentity, holdPath } = await fixture();
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await runtime.store.writeTask(task("fix-a", { fixes: [gateIdentity] }));
      const records = () => runtime.store.listRecords();
      const tasks = () => runtime.store.listTasks();
      await syncSeparateHolds(runtime, {
        iteration: 1,
        tasks: await tasks(),
        records: await records(),
      });
      // The fix runs under the hold; the feature waits.
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);

      await runtime.store.appendRecord(
        { ...scriptMeta(2, "architect"), actor: "agent" },
        { ok: true, outcome: outcome({ summary: "keep the hold" }) },
      );
      await syncSeparateHolds(runtime, {
        iteration: 2,
        tasks: await tasks(),
        records: await records(),
      });
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);
      expect(
        undisposedConcerns(await records(), await tasks()).map((c) => c.id),
      ).toContain(gateIdentity);

      // The fix task's merge lifts the hold; the concern stays open.
      await runtime.store.appendRecord(
        scriptMeta(3, "merge", { slug: "fix-a" }),
        { ok: true },
      );
      await syncSeparateHolds(runtime, {
        iteration: 3,
        tasks: await tasks(),
        records: await records(),
      });
      expect(fs.existsSync(holdPath)).toBe(false);
      expect(
        undisposedConcerns(await records(), await tasks()).map((c) => c.id),
      ).toContain(gateIdentity);

      // Green on the goal head addresses the concern mechanically.
      await runtime.store.appendRecord(scriptMeta(4, "tester"), {
        ok: true,
        checks: [
          {
            name: "e2e",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "ok",
          },
        ],
      });
      const green = await records();
      expect(
        undisposedConcerns(green, await tasks()).map((c) => c.id),
      ).not.toContain(gateIdentity);
      expect(
        deriveConcerns(green).dispositions.get(gateIdentity),
      ).toMatchObject({ kind: "addressed", mechanical: true });
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it.each(["routed", "no-entry", "none"] as const)(
    "dismisses the concern and releases its hold on a PM close with a reason (ledger: %s)",
    async (ledger) => {
      const { repo, runtime, gateIdentity, holdPath, ledgerGates } =
        await fixture({ ledger });
      try {
        expect(ledgerGates.includes("e2e")).toBe(ledger === "routed");
        await runtime.store.writeTask(feature("feat-a"));
        await syncSeparateHolds(runtime, {
          iteration: 1,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        // A missing ledger entry alone never releases the hold.
        expect(fs.existsSync(holdPath)).toBe(true);

        await runtime.store.mailbox.write(
          "holds",
          `${gateIdentity}.yaml`,
          yaml.stringify({
            slugs: [],
            goal: false,
            closed: "the check was removed",
          }),
        );
        await syncSeparateHolds(runtime, {
          iteration: 2,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(fs.existsSync(holdPath)).toBe(false);

        const records = await runtime.store.listRecords();
        const holds = [
          { steer: gateIdentity, closed: "the check was removed" },
        ];
        expect(
          undisposedConcerns(records, await runtime.store.listTasks(), holds),
        ).toEqual([]);
        expect(
          deriveConcerns(records, { holds }).dispositions.get(gateIdentity),
        ).toMatchObject({ kind: "dismissed", reason: "the check was removed" });
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    60_000,
  );

  it("reopens a PM-closed gate concern after a green and a new red, and re-holds non-fix work", async () => {
    const f = await fixture();
    const { repo, runtime, gateIdentity, holdPath, redCheck, concern } = f;
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await syncHolds(runtime, 1);
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);

      await closeGateConcern(runtime, gateIdentity);
      await syncHolds(runtime, 2);
      expect(fs.existsSync(holdPath)).toBe(false);
      expect(
        undisposedConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).not.toContain(gateIdentity);

      await appendGreen(runtime);
      await syncHolds(runtime, 3);
      expect(fs.existsSync(closedHoldPath(f))).toBe(false);
      expect(
        (await diskHolds(runtime.store)).map((h) => h.steer),
      ).not.toContain(gateIdentity);

      await appendRed(runtime, redCheck, concern);
      await syncHolds(runtime, 4);
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);
      expect(
        undisposedConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).toContain(gateIdentity);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps a PM-closed gate concern dismissed on a red with no green between", async () => {
    const f = await fixture();
    const { repo, runtime, gateIdentity, holdPath, redCheck, concern } = f;
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await syncHolds(runtime, 1);
      await closeGateConcern(runtime, gateIdentity);
      await syncHolds(runtime, 2);
      await appendRed(runtime, redCheck, concern);
      await syncHolds(runtime, 3);

      expect(fs.existsSync(holdPath)).toBe(false);
      expect(fs.existsSync(closedHoldPath(f))).toBe(true);
      expect((await diskHolds(runtime.store)).map((h) => h.steer)).toContain(
        gateIdentity,
      );

      const records = await runtime.store.listRecords();
      expect(
        undisposedConcerns(
          records,
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).not.toContain(gateIdentity);
      expect(
        deriveConcerns(records, {
          holds: await diskHolds(runtime.store),
        }).dispositions.get(gateIdentity),
      ).toMatchObject({ kind: "dismissed", reason: "the check was removed" });
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("ends a PM close on a green recorded after the close even when a red lands before the next sync", async () => {
    const f = await fixture();
    const { repo, runtime, gateIdentity, holdPath, redCheck, concern } = f;
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await syncHolds(runtime, 1);
      await closeGateConcern(runtime, gateIdentity);
      await appendGreen(runtime);
      setCloseTime(f, (await greenEndedAt(runtime)) - 1000);
      await appendRed(runtime, redCheck, concern);
      await syncHolds(runtime, 2);

      expect(fs.existsSync(closedHoldPath(f))).toBe(false);
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);
      expect(
        undisposedConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).toContain(gateIdentity);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("does not let a green recorded before a PM close end that close", async () => {
    const f = await fixture();
    const { repo, runtime, gateIdentity, holdPath, redCheck, concern } = f;
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await appendGreen(runtime, 4);
      await syncHolds(runtime, 1);
      await closeGateConcern(runtime, gateIdentity);
      setCloseTime(f, (await greenEndedAt(runtime)) + 1);
      await syncHolds(runtime, 2);
      expect(fs.existsSync(closedHoldPath(f))).toBe(true);
      expect(fs.existsSync(holdPath)).toBe(false);

      await appendRed(runtime, redCheck, concern, 5);
      await syncHolds(runtime, 3);
      expect(fs.existsSync(closedHoldPath(f))).toBe(true);
      expect(fs.existsSync(holdPath)).toBe(false);
      expect(
        undisposedConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).not.toContain(gateIdentity);

      await appendGreen(runtime, 6);
      await appendRed(runtime, redCheck, concern, 7);
      await syncHolds(runtime, 4);

      expect(fs.existsSync(closedHoldPath(f))).toBe(false);
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);
      expect(
        undisposedConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).toContain(gateIdentity);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("gate concern exits: cleanup-unresolved pass", () => {
  it("does not let a cleanup-unresolved pass end a PM close, but a settled pass does", async () => {
    const f = await fixture();
    const { repo, runtime, gateIdentity, holdPath, redCheck, concern } = f;
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await syncHolds(runtime, 1);
      await closeGateConcern(runtime, gateIdentity);
      await appendUnresolvedGreen(runtime, 4);
      setCloseTime(f, (await greenEndedAt(runtime)) - 1000);
      await syncHolds(runtime, 2);
      expect(fs.existsSync(closedHoldPath(f))).toBe(true);
      expect(fs.existsSync(holdPath)).toBe(false);

      await appendGreen(runtime, 6);
      await syncHolds(runtime, 3);
      expect(fs.existsSync(closedHoldPath(f))).toBe(false);
      expect(fs.existsSync(holdPath)).toBe(false);

      await appendRed(runtime, redCheck, concern, 7);
      await syncHolds(runtime, 4);
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);
});

describe("gate concern exits", () => {
  it("keeps a PM close after a post-green red dismissed", async () => {
    const f = await fixture();
    const { repo, runtime, gateIdentity, holdPath, redCheck, concern } = f;
    try {
      await runtime.store.writeTask(feature("feat-a"));
      await syncHolds(runtime, 1);
      await appendGreen(runtime);
      await syncHolds(runtime, 2);
      await appendRed(runtime, redCheck, concern);
      await syncHolds(runtime, 3);
      expect(holdSlugs(holdPath)).toEqual(["feat-a"]);

      await closeGateConcern(runtime, gateIdentity);
      await syncHolds(runtime, 4);
      expect(fs.existsSync(holdPath)).toBe(false);
      expect(fs.existsSync(closedHoldPath(f))).toBe(true);
      expect((await diskHolds(runtime.store)).map((h) => h.steer)).toContain(
        gateIdentity,
      );
      expect(
        undisposedConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
          await diskHolds(runtime.store),
        ).map((c) => c.id),
      ).not.toContain(gateIdentity);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("lifts the hold at the cap with its architect concern while leaving the gate concern open", async () => {
    const { repo, runtime, gateIdentity, holdPath } = await fixture({
      maxSeparateIterations: 2,
    });
    try {
      await runtime.store.writeTask(feature("feat-a"));
      for (const iteration of [1, 2]) {
        await syncSeparateHolds(runtime, {
          iteration,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(fs.existsSync(holdPath)).toBe(true);
      }

      await syncSeparateHolds(runtime, {
        iteration: 3,
        tasks: await runtime.store.listTasks(),
        records: await runtime.store.listRecords(),
      });
      expect(fs.existsSync(holdPath)).toBe(false);
      const records = await runtime.store.listRecords();
      const capRecords = records.filter((r) => r.step === "separate-cap");
      expect(capRecords).toHaveLength(1);
      const capConcerns = capRecords.flatMap((r) => r.outcome?.concerns ?? []);
      expect(capConcerns).toHaveLength(1);
      expect(capConcerns[0]?.evidence).toBe(gateIdentity);
      expect(
        undisposedConcerns(records, await runtime.store.listTasks()).map(
          (c) => c.id,
        ),
      ).toContain(gateIdentity);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
