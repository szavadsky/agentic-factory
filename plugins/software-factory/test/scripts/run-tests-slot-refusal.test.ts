import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import {
  SLOT_REFUSAL_KIND,
  slotRefusalHolders,
} from "../../scripts/run-tests-cached-core.js";
import { cached, miniPackage } from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");
const REFUSAL_REL = ".cache/suite/fast.slot-refusal.json";

/** A well-formed refusal record naming a dead holder pid. */
const FORGED_RECORD = `${JSON.stringify({
  kind: SLOT_REFUSAL_KIND,
  timeoutMs: 1000,
  holders: ["slot-0 held by pid 999999"],
})}\n`;

/** Hold every slot of a one-slot pool in this process until released. */
async function occupySlot(slotDir: string): Promise<() => void> {
  const release = await acquireTestSlot({
    dir: slotDir,
    slots: 1,
    hostOs: hostOs(),
  });
  expect(release).toBeDefined();
  return release as () => void;
}

/** Run `body` with a one-slot pool and a one-second slot wait, then restore. */
async function withForcedSlotWait<T>(body: () => T): Promise<T> {
  const slots = process.env.FACTORY_TEST_SLOTS;
  const wait = process.env.FACTORY_SLOT_WAIT_SEC;
  process.env.FACTORY_TEST_SLOTS = "1";
  process.env.FACTORY_SLOT_WAIT_SEC = "1";
  try {
    return await body();
  } finally {
    if (slots === undefined) delete process.env.FACTORY_TEST_SLOTS;
    else process.env.FACTORY_TEST_SLOTS = slots;
    if (wait === undefined) delete process.env.FACTORY_SLOT_WAIT_SEC;
    else process.env.FACTORY_SLOT_WAIT_SEC = wait;
  }
}

describe("slot refusal record", () => {
  it("parses only a well-formed refusal record", () => {
    expect(slotRefusalHolders(FORGED_RECORD)).toEqual([
      "slot-0 held by pid 999999",
    ]);
    expect(
      slotRefusalHolders(
        JSON.stringify({ kind: SLOT_REFUSAL_KIND, holders: [] }),
      ),
    ).toEqual([]);
    expect(slotRefusalHolders("not json")).toBeUndefined();
    expect(slotRefusalHolders("[]")).toBeUndefined();
    expect(slotRefusalHolders("null")).toBeUndefined();
    expect(
      slotRefusalHolders(JSON.stringify({ kind: "other", holders: [] })),
    ).toBeUndefined();
    expect(
      slotRefusalHolders(JSON.stringify({ kind: SLOT_REFUSAL_KIND })),
    ).toBeUndefined();
    expect(
      slotRefusalHolders(
        JSON.stringify({ kind: SLOT_REFUSAL_KIND, holders: [42] }),
      ),
    ).toBeUndefined();
  });

  it("the runner records a fresh refusal and exits 126 when the slot wait times out", async () => {
    const dir = makeTmp("run-tests-slot-refusal-");
    const slotDir = path.join(dir, "slots");
    const record = path.join(dir, "refusal.json");
    fs.writeFileSync(
      path.join(dir, "green.test.ts"),
      'import { it } from "bun:test";\nit("green", () => {});\n',
    );
    // A leftover record must not pass for this run's refusal.
    fs.writeFileSync(record, "stale\n");
    const release = await occupySlot(slotDir);
    try {
      const env = { ...process.env };
      delete env.FACTORY_TEST_SLOT_HELD;
      delete env.FACTORY_JUNIT_PATH;
      delete env.FACTORY_SLOT_REFUSAL_PATH;
      const result = spawnSync(process.execPath, [RUNNER, "green.test.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...env,
          FACTORY_TEST_SLOTS: "1",
          FACTORY_SLOT_WAIT_SEC: "1",
          FACTORY_TEST_SLOT_DIR: slotDir,
          FACTORY_SLOT_REFUSAL_PATH: record,
        },
      });
      expect(result.status).toBe(126);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(
        (output.split(/\r?\n/)[0] ?? "").startsWith(
          "tests gate: test slot wait exceeded:",
        ),
      ).toBe(true);
      const holders = slotRefusalHolders(fs.readFileSync(record, "utf8"));
      expect(holders).toHaveLength(1);
      expect(holders?.[0]).toContain(`held by pid ${process.pid}`);
    } finally {
      release();
    }
  }, 60_000);

  it("a forced miss against occupied slots records infra through turbo despite absent JUnit", async () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const slotDir = path.join(makeTmp("slots-"), "pool");
    const release = await occupySlot(slotDir);
    try {
      const result = await withForcedSlotWait(() =>
        cached(pkg, "fast", cache, junit, undefined, slotDir),
      );
      // Temporary diagnostic: log result.output when code is not 126 (revert after diagnosis).
      if (result.code !== 126) console.log(result.output);
      expect(result.code).toBe(126);
      expect(result.output).toContain(
        `suite fast: host test slot refusal (infra):`,
      );
      expect(result.output).toContain(`held by pid ${process.pid}`);
      expect(fs.existsSync(junit)).toBe(false);
    } finally {
      release();
    }
  }, 300_000);

  it("stale refusal evidence cannot impersonate admission failure on a green run", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const record = path.join(pkg, REFUSAL_REL);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, FORGED_RECORD);
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("host test slot refusal (infra)");
  }, 300_000);

  it("a red test that forges a refusal record beside its report stays a red run", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    fs.writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'it("forges a refusal", () => {',
        `  const record = path.join(import.meta.dir, "../${REFUSAL_REL}");`,
        "  fs.mkdirSync(path.dirname(record), { recursive: true });",
        `  fs.writeFileSync(record, ${JSON.stringify(FORGED_RECORD)});`,
        "  expect(1).toBe(2);",
        "});",
        "",
      ].join("\n"),
    );
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("host test slot refusal (infra)");
    expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
  }, 300_000);
});
