/**
 * The epic-drain roster record: a later dispatch that drained nothing must
 * supersede an earlier drained roster of its iteration, and an iteration that
 * never drained must leave no roster at all.
 */

import { describe, expect, it } from "bun:test";
import path from "node:path";
import { makeCause } from "../../src/kernel/cause.js";
import type { DrainedEpic } from "../../src/kernel/dispatch-types.js";
import {
  recordEpicDrains,
  recordedEpicDrains,
} from "../../src/kernel/epic-drain-roster.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { ArtifactStore } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

const ALPHA: DrainedEpic = {
  epic: "alpha",
  cause: makeCause("boundary", "alpha.build (missing): alpha gap"),
};

const BETA: DrainedEpic = {
  epic: "beta",
  cause: makeCause("budget", "beta.build (missing): beta gap"),
};

function makeStore(): ArtifactStore {
  const root = makeTmp("factory-epic-roster-");
  return createFolderStore(
    path.join(root, "goal"),
    undefined,
    {},
    undefined,
    path.join(root, "records"),
  );
}

async function rosterRecords(
  store: ArtifactStore,
): Promise<(DrainedEpic[] | undefined)[]> {
  return (await store.listRecords())
    .filter((record) => record.step === "epic-drains")
    .map((record) => record.drainedEpics);
}

describe("epic drain roster", () => {
  it("supersedes an earlier drained roster when a later dispatch ends undrained", async () => {
    const store = makeStore();
    await recordEpicDrains(store, 1, [ALPHA]);
    await recordEpicDrains(store, 1, []);

    expect(await rosterRecords(store)).toEqual([[ALPHA], []]);
    expect(recordedEpicDrains(await store.listRecords(), 1)).toEqual([]);
  });

  it("keeps the single superseder when another undrained dispatch ends", async () => {
    const store = makeStore();
    await recordEpicDrains(store, 1, [ALPHA]);
    await recordEpicDrains(store, 1, []);
    await recordEpicDrains(store, 1, []);

    expect(await rosterRecords(store)).toEqual([[ALPHA], []]);
    expect(recordedEpicDrains(await store.listRecords(), 1)).toEqual([]);
  });

  it("writes no roster when the iteration never drained", async () => {
    const store = makeStore();
    await recordEpicDrains(store, 1, []);

    expect(await rosterRecords(store)).toEqual([]);
    expect(recordedEpicDrains(await store.listRecords(), 1)).toEqual([]);
  });

  it("leaves another iteration's roster unsuperseded", async () => {
    const store = makeStore();
    await recordEpicDrains(store, 1, [ALPHA]);
    await recordEpicDrains(store, 2, []);

    expect(await rosterRecords(store)).toEqual([[ALPHA]]);
    expect(recordedEpicDrains(await store.listRecords(), 1)).toEqual([ALPHA]);
    expect(recordedEpicDrains(await store.listRecords(), 2)).toEqual([]);
  });

  it("keeps the newest non-empty roster newest", async () => {
    const store = makeStore();
    await recordEpicDrains(store, 1, [ALPHA]);
    await recordEpicDrains(store, 1, [BETA]);

    expect(recordedEpicDrains(await store.listRecords(), 1)).toEqual([BETA]);
  });
});
