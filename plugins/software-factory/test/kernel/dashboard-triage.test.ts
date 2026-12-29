import { expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { makeTmp } from "../helpers/tmp.js";
import { offlinePrices } from "../helpers/price-source.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { createFolderStore, recordDirName } from "../../src/kernel/store.js";
import { writeStatus } from "../../src/kernel/status.js";
import type { Outcome } from "../../src/kernel/types.js";

function outcome(patch: Partial<Outcome> = {}): Outcome {
  return {
    status: "done",
    summary: "ok",
    concerns: [],
    forward: [],
    ...patch,
  } as Outcome;
}

function taskOutcome(patch: Partial<Outcome> = {}): Outcome {
  return {
    ending: { ending: "integrate" },
    summary: "ok",
    concerns: [],
    forward: [],
    ...patch,
  } as Outcome;
}

type TriageStore = ReturnType<typeof createFolderStore>;

const TRIAGE_AGENT = {
  iteration: 1,
  round: 1,
  actor: "agent" as const,
  alias: "fake",
  model: { id: "fake" },
};

const TRIAGE_STOP = {
  reason: "infra" as const,
  cause:
    "infrastructure stop during iteration 1: task: auth: provider.no-route",
};

interface TriageFixture {
  root: string;
  store: TriageStore;
  architectRecord: string;
}

/** Records open and filtered concerns; returns the architect record's directory. */
async function writeTriageConcerns(store: TriageStore): Promise<string> {
  const architect = await store.appendRecord(
    { ...TRIAGE_AGENT, step: "architect" },
    {
      ok: true,
      outcome: outcome({
        remarkables: ["FYI note <hidden>"],
        concerns: [
          {
            kind: "risk",
            text: "Open risk <shown>",
            evidence: "plan.md",
          },
          {
            kind: "uncertainty",
            text: "Answered risk <gone>",
          },
          {
            kind: "risk",
            text: "Closed hold <gone>",
          },
        ],
      }),
    },
  );
  const implement = await store.appendRecord(
    { ...TRIAGE_AGENT, step: "implement", slug: "task" },
    {
      ok: true,
      outcome: taskOutcome({
        concerns: [
          {
            kind: "debt",
            text: "Open debt <shown>",
            evidence: "src/a.ts",
          },
          {
            kind: "debt",
            text: "Closed debt <gone>",
          },
        ],
      }),
    },
  );
  const closedId = `${recordDirName(implement.seq, implement)}#2`;
  await store.appendRecord(
    { ...TRIAGE_AGENT, step: "architect", shownConcerns: [] },
    {
      ok: true,
      outcome: outcome({ debtClosed: [{ id: closedId, reason: "removed" }] }),
    },
  );
  await store.appendRecord(
    { ...TRIAGE_AGENT, step: "plan-check" },
    {
      ok: true,
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [],
          concerns: [
            {
              id: recordedConcernId({
                kind: "uncertainty",
                text: "Answered risk <gone>",
              }),
              action: "resolve",
              reason: "checked",
            },
          ],
        },
      }),
    },
  );
  const holdId = recordedConcernId({
    kind: "risk",
    text: "Closed hold <gone>",
  });
  fs.mkdirSync(holdsDir(store), { recursive: true });
  fs.writeFileSync(
    path.join(holdsDir(store), holdId + ".yaml"),
    yaml.stringify({ slugs: [], goal: false, closed: "stale on head" }),
    "utf8",
  );
  return recordDirName(architect.seq, architect);
}

/** One waiting, one processed, one routed and one answered steer. */
async function writeTriageSteers(store: TriageStore): Promise<void> {
  await store.mailbox.publish("s-waiting.md", "wait\n");
  await store.mailbox.publish("s-processed.md", "processed\n");
  await store.mailbox.move(
    "inbox",
    "s-processed.md",
    "processed",
    "s-processed.md",
  );
  await store.appendRecord(
    { ...TRIAGE_AGENT, step: "steer-routes", actor: "script" },
    {
      ok: true,
      outcome: outcome({
        steerRoutes: [
          { steer: "s-answered", route: "task", answer: "Filed <as> & done" },
          { steer: "s-routed", route: "architect" },
        ],
      }),
    },
  );
}

/** A goal store with the triage records, mailbox and one launch stop. */
async function triageFixture(): Promise<TriageFixture> {
  const root = makeTmp("factory-dashboard-");
  const store = createFolderStore(path.join(root, "goal"), undefined, {});
  await store.ensureLayout();
  const architectRecord = await writeTriageConcerns(store);
  await writeTriageSteers(store);
  await writeStatus(
    { store, flows: {}, priceSource: offlinePrices(root) },
    TRIAGE_STOP,
  );
  return { root, store, architectRecord };
}

interface StoredTriageStatus {
  recordedConcerns: number;
  openConcerns: { text: string; record?: string }[];
  steers: { id: string; state: string; answer?: string }[];
  stop?: typeof TRIAGE_STOP;
}

async function triageStored(store: TriageStore): Promise<StoredTriageStatus> {
  return JSON.parse(
    (await store.readFile("status.json"))!,
  ) as StoredTriageStatus;
}

it("lists the store's open non-FYI concerns with their record links", async () => {
  const found = await triageFixture();
  try {
    const stored = await triageStored(found.store);
    expect(stored.openConcerns.map((concern) => concern.text).sort()).toEqual([
      "Open debt <shown>",
      "Open risk <shown>",
    ]);
    expect(stored.recordedConcerns).toBe(5);
    expect(stored.openConcerns.every((concern) => concern.record)).toBe(true);
    expect(
      stored.openConcerns.some(
        (concern) => concern.record === `records/${found.architectRecord}`,
      ),
    ).toBe(true);
    expect(stored.openConcerns.map((concern) => concern.text)).not.toContain(
      "FYI note <hidden>",
    );
    expect(stored.openConcerns.map((concern) => concern.text)).not.toContain(
      "Answered risk <gone>",
    );
    expect(stored.openConcerns.map((concern) => concern.text)).not.toContain(
      "Closed hold <gone>",
    );
    expect(stored.openConcerns.map((concern) => concern.text)).not.toContain(
      "Closed debt <gone>",
    );
  } finally {
    fs.rmSync(found.root, { recursive: true, force: true });
  }
});

it("shows the mailbox steers with state and answer", async () => {
  const found = await triageFixture();
  try {
    const stored = await triageStored(found.store);
    expect(stored.steers.map((steer) => [steer.id, steer.state])).toEqual([
      ["s-answered", "answered"],
      ["s-processed", "processed"],
      ["s-routed", "routed"],
      ["s-waiting", "waiting"],
    ]);
    expect(
      stored.steers.find((steer) => steer.id === "s-answered")?.answer,
    ).toBe("Filed <as> & done");
  } finally {
    fs.rmSync(found.root, { recursive: true, force: true });
  }
});

it("shows the launch stop reason in the header badge", async () => {
  const found = await triageFixture();
  try {
    expect((await triageStored(found.store)).stop).toEqual(TRIAGE_STOP);
  } finally {
    fs.rmSync(found.root, { recursive: true, force: true });
  }
});
