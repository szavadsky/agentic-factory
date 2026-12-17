import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import yaml from "yaml";
import type { GateIdentityLedger } from "../../src/kernel/gate-identity-ledger-types.js";
import {
  loadReconciledLedger,
  writeGateLedger,
} from "../../src/kernel/gate-identity-ledger-store.js";
import { type GoalMetrics, writeMetrics } from "../../src/kernel/metrics.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { rec, script } from "./helpers.js";

describe("metrics test attribution", () => {
  it("credits script gate runs to the script, not the agent", async () => {
    const root = makeTmp("factory-metrics-repro-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const records = [
        rec(1, { step: "implement", model: { id: "model-a" } }),
        script(2, { step: "checks", ok: true, testRuns: 10 }),
        script(3, { step: "merge-checks", ok: true, testRuns: 2 }),
      ];
      await writeMetrics(store, {
        iteration: 1,
        status: "in-progress",
        records,
      });
      const metrics = yaml.parse(
        (await store.readFile("metrics.yaml"))!,
      ) as GoalMetrics;
      const one = metrics.iterations[0]!;

      // Gate runs are the script's work; the implement turn keeps none.
      expect(one.roles["implementer"]!.testRuns).toBe(0);
      expect(one.models["model-a"]!.testRuns).toBe(0);
      expect(one.roles["script"]!.testRuns).toBe(12);
      expect(one.testRuns).toBe(12);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("metrics write reuse", () => {
  it("skips byte-identical reports and rebuilds missing or stale history", async () => {
    const root = makeTmp("factory-metrics-write-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const records = [
        rec(1, { step: "implement", model: { id: "model-a" } }),
        script(2, { step: "checks", ok: true, testRuns: 10 }),
        script(3, { step: "merge-checks", ok: true, testRuns: 2 }),
      ];
      const rootPath = path.join(store.goalDir, "metrics.yaml");
      const firstPath = store.iterations.path(1, "metrics.yaml");
      const outboxPath = path.join(
        store.goalDir,
        "mailbox",
        "outbox",
        "metrics.yaml",
      );
      const old = new Date(1_000_000_000);
      const age = (file: string) => {
        fs.utimesSync(file, old, old);
        return fs.statSync(file).mtimeMs;
      };

      await writeMetrics(store, {
        iteration: 1,
        status: "in-progress",
        records,
        humanInterventions: 2,
      });
      const rootText = fs.readFileSync(rootPath, "utf8");
      const firstText = fs.readFileSync(firstPath, "utf8");
      const rootMtime = age(rootPath);
      const firstMtime = age(firstPath);
      const outboxMtime = age(outboxPath);

      // Byte-identical outputs are not rewritten on an identical write.
      await writeMetrics(store, {
        iteration: 1,
        status: "in-progress",
        records,
        humanInterventions: 2,
      });
      expect(fs.readFileSync(rootPath, "utf8")).toBe(rootText);
      expect(fs.readFileSync(firstPath, "utf8")).toBe(firstText);
      expect(fs.statSync(rootPath).mtimeMs).toBe(rootMtime);
      expect(fs.statSync(firstPath).mtimeMs).toBe(firstMtime);
      expect(fs.statSync(outboxPath).mtimeMs).toBe(outboxMtime);

      // The prior iteration's status and steer count survive a later write.
      await writeMetrics(store, {
        iteration: 2,
        status: "goal-met",
        records,
        humanInterventions: 1,
      });
      let metrics = yaml.parse(
        fs.readFileSync(rootPath, "utf8"),
      ) as GoalMetrics;
      expect(
        metrics.iterations.map((i) => [i.n, i.status, i.humanInterventions]),
      ).toEqual([
        [1, "in-progress", 2],
        [2, "goal-met", 1],
      ]);
      expect(fs.statSync(firstPath).mtimeMs).toBe(firstMtime);
      expect(metrics.iterations[0]!.roles["script"]!.testRuns).toBe(12);
      expect(metrics.iterations[0]!.roles["implementer"]!.testRuns).toBe(0);

      // A missing old report is rebuilt even when the root already matches.
      fs.rmSync(firstPath);
      fs.rmSync(outboxPath);
      const rootAfterTwo = fs.statSync(rootPath).mtimeMs;
      await writeMetrics(store, {
        iteration: 2,
        status: "goal-met",
        records,
        humanInterventions: 1,
      });
      expect(fs.statSync(rootPath).mtimeMs).toBe(rootAfterTwo);
      expect(fs.readFileSync(outboxPath, "utf8")).toBe("metrics.yaml\n");
      expect(yaml.parse(fs.readFileSync(firstPath, "utf8"))).toEqual(
        metrics.iterations[0],
      );

      // A stale old report is repaired from records without rewriting root.
      fs.writeFileSync(firstPath, "stale: true\n");
      const staleMtime = age(firstPath);
      await writeMetrics(store, {
        iteration: 2,
        status: "goal-met",
        records,
        humanInterventions: 1,
      });
      expect(fs.statSync(rootPath).mtimeMs).toBe(rootAfterTwo);
      expect(fs.statSync(firstPath).mtimeMs).not.toBe(staleMtime);
      expect(yaml.parse(fs.readFileSync(firstPath, "utf8"))).toEqual(
        metrics.iterations[0],
      );

      // A historical correction updates the old report and keeps its facts.
      const corrected = records.map((record) =>
        record.seq === 2 ? { ...record, testRuns: 4 } : record,
      );
      await writeMetrics(store, {
        iteration: 2,
        status: "goal-met",
        records: corrected,
        humanInterventions: 1,
      });
      metrics = yaml.parse(fs.readFileSync(rootPath, "utf8")) as GoalMetrics;
      expect(
        metrics.iterations.map((i) => [i.n, i.status, i.humanInterventions]),
      ).toEqual([
        [1, "in-progress", 2],
        [2, "goal-met", 1],
      ]);
      expect(metrics.iterations[0]!.roles["script"]!.testRuns).toBe(6);
      expect(metrics.iterations[0]!.testRuns).toBe(6);
      expect(metrics.iterations[0]!.roles["implementer"]!.testRuns).toBe(0);
      expect(metrics.iterations[0]!.models["model-a"]!.testRuns).toBe(0);
      expect(metrics.iterations[0]!.models["model-a"]!.turns).toBe(1);
      expect(metrics.totals.humanInterventions).toBe(3);
      expect(fs.statSync(rootPath).mtimeMs).not.toBe(rootAfterTwo);
      expect(yaml.parse(fs.readFileSync(firstPath, "utf8"))).toEqual(
        metrics.iterations[0],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ledger load projections", () => {
  it("skips reconciliation context for empty or closed ledgers", async () => {
    const root = makeTmp("factory-ledger-load-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    const store = createFolderStore(
      goalDir,
      undefined,
      {},
      undefined,
      recordsDir,
    );
    try {
      await store.ensureLayout();
      // Make each reconciliation context read fail if it is attempted.
      fs.rmSync(path.join(goalDir, "tasks"), { recursive: true, force: true });
      fs.writeFileSync(path.join(goalDir, "tasks"), "not a directory\n");
      fs.rmSync(path.join(goalDir, "mailbox", "holds"), {
        recursive: true,
        force: true,
      });
      fs.writeFileSync(
        path.join(goalDir, "mailbox", "holds"),
        "not a directory\n",
      );
      fs.rmSync(recordsDir, { recursive: true, force: true });
      fs.writeFileSync(recordsDir, "not a directory\n");

      const empty = await loadReconciledLedger(store);
      expect(empty).toEqual({
        raw: { version: 1, entries: [] },
        reconciled: { version: 1, entries: [] },
      });
      expect(empty.reconciled).toBe(empty.raw);

      const closed: GateIdentityLedger = {
        version: 1,
        entries: [
          {
            gate: "e2e",
            fingerprint: "fp",
            state: "resolved",
            owner: { kind: "concern", id: "concern-x" },
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            lastSeenAt: "2026-01-01T00:00:00.000Z",
            routeCount: 1,
            seenCount: 1,
          },
        ],
      };
      await writeGateLedger(store, closed);
      const closedLoad = await loadReconciledLedger(store);
      expect(closedLoad).toEqual({ raw: closed, reconciled: closed });
      expect(closedLoad.reconciled).toBe(closedLoad.raw);

      const open: GateIdentityLedger = {
        version: 1,
        entries: [
          {
            ...closed.entries[0]!,
            state: "open",
            lastRoutedSeq: 1,
          },
        ],
      };
      await writeGateLedger(store, open);
      const active = await loadReconciledLedger(store, {
        records: [],
        tasks: [],
        holds: [],
        now: "2026-01-02T00:00:00.000Z",
      });
      expect(active.raw).toEqual(open);
      expect(active.reconciled.entries[0]).toMatchObject({
        state: "resolved",
        resolvedAt: "2026-01-02T00:00:00.000Z",
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
