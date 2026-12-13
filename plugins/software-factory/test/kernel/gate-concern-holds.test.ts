import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  concernIdentitiesForRecord,
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  GATE_LEDGER_FILE,
  readGateLedger,
} from "../../src/kernel/gate-identity-ledger.js";
import { holdsDir, readHolds } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { syncSeparateHolds } from "../../src/kernel/separate-hold.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

type LedgerShape = "routed" | "no-entry" | "none";

/** A red slow gate raised as a tester concern, with the ledger shape under test: routed to the concern, a ledger without its entry, or no ledger file. */
async function fixture(
  opts: { maxSeparateIterations?: number; ledger?: LedgerShape } = {},
) {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  runtime.configs.run.slowFastGate = {
    mode: "separate",
    ...(opts.maxSeparateIterations === undefined
      ? {}
      : { maxSeparateIterations: opts.maxSeparateIterations }),
  };
  const { store } = runtime;
  await store.appendRecord(scriptMeta(0, "slow-fast-mode"), {
    ok: true,
    slowFastMode: "separate",
  });
  const concern = {
    kind: "risk" as const,
    calibration: "architect" as const,
    text: "slow gate e2e is red",
    evidence: "e2e",
  };
  const redCheck: CheckResult = {
    name: "e2e",
    ok: false,
    summary: "1 failing: case-a",
    output: "",
    fingerprint: "fp-a",
    details: {
      findings: [
        makeFinding(
          {
            check: "e2e",
            tool: "junit",
            rule: "case-a",
            severity: "error",
            message: "boom",
          },
          "case-a",
        ),
      ],
    },
  };
  const toRoute = await evaluateTesterChecks(store, [redCheck], {
    iteration: 0,
    seq: 1,
  });
  await store.appendRecord(scriptMeta(0, "tester"), {
    ok: false,
    checks: [redCheck],
    outcome: outcome({ summary: "red", concerns: [concern] }),
  });
  const testerRecord = (await store.listRecords()).find(
    (r) => r.step === "tester",
  );
  const firstConcern = testerRecord?.outcome?.concerns?.[0];
  const gateIdentity =
    testerRecord && firstConcern
      ? (concernIdentitiesForRecord(testerRecord, firstConcern)[0] ?? "")
      : "";
  switch (opts.ledger ?? "routed") {
    case "routed":
      await commitGateLedgerRoutes(
        store,
        [
          {
            identities: toRoute.get("e2e") ?? [],
            owner: { kind: "concern", id: recordedConcernId(concern) },
          },
        ],
        { seq: 1, iteration: 0 },
      );
      break;
    case "no-entry":
      await commitGateLedgerRoutes(
        store,
        [
          {
            identities: [
              { gate: "unit", fingerprint: "fp-other", unstructured: false },
            ],
            owner: { kind: "concern", id: "unrelated-concern" },
          },
        ],
        { seq: 1, iteration: 0 },
      );
      break;
    case "none":
      break;
  }
  const rawLedger = await store.readFile(GATE_LEDGER_FILE);
  let ledgerGates: string[] = [];
  if (rawLedger !== null) {
    ledgerGates = (await readGateLedger(store)).entries.map(
      (entry) => entry.gate,
    );
  }
  const holdPath = path.join(holdsDir(store), `separate-${gateIdentity}.yaml`);
  return {
    repo,
    runtime,
    gateIdentity,
    holdPath,
    ledgerGates,
    redCheck,
    concern,
  };
}

function holdSlugs(file: string): string[] {
  const parsed = yaml.parse(fs.readFileSync(file, "utf8")) as {
    slugs?: string[];
  };
  return parsed.slugs ?? [];
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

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
