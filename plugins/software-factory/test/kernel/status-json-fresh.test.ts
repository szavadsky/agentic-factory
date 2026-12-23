import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { logger } from "../../src/core/logger.js";
import { hostOs } from "../../src/core/os/index.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { DASHBOARD_REL_PATH } from "../../src/kernel/dashboard.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  STATUS_REL_PATH,
  refreshStatus,
  writeStatus,
} from "../../src/kernel/status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { RecordStart } from "../../src/kernel/types.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { cleanup, makeGoal } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { task } from "./helpers.js";

const RECORD: RecordStart = {
  iteration: 1,
  step: "implement",
  round: 1,
  actor: "agent",
  alias: "implementer",
  model: { id: "fake" },
};

describe("status --json derives fresh state", () => {
  it("ignores a stale status.json on disk and returns the derived state", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("t1", { title: "First task" }));

      // Write an initial snapshot while t1 is open at iteration 0.
      await writeStatus({
        store,
        flows: {},
        priceSource: testPriceSource(repo.dir),
      });
      const staleText = fs.readFileSync(
        path.join(goalDir, STATUS_REL_PATH),
        "utf8",
      );
      expect(
        JSON.parse(staleText).tasks.open.map((t: { slug: string }) => t.slug),
      ).toEqual(["t1"]);

      // Advance tasks and records without rewriting status.json, making it stale.
      await store.appendRecord(
        { ...RECORD, slug: "t1", step: "implement" },
        {
          ok: true,
          outcome: {
            status: "done",
            summary: "done",
            concerns: [],
            forward: [],
          },
        },
      );
      await store.appendRecord(
        {
          ...RECORD,
          actor: "script",
          alias: undefined,
          model: undefined,
          slug: "t1",
          step: "merge",
        },
        { ok: true, commit: "abc123" },
      );
      await store.writeTask(task("t2", { title: "Second task" }));

      const plain = await statusGoal(repo.dir, "demo");
      expect(plain.state.iteration).toBe(1);
      expect(plain.state.tasks.t1?.status).toBe("merged");
      expect(plain.state.tasks.t2?.status).toBe("ready");

      const jsonResult = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      const parsed = JSON.parse(jsonResult.statusJson!);
      expect(parsed.goal).toBe("demo");
      expect(parsed.status).toBe(plain.state.goal);
      expect(parsed.iteration).toBe(plain.state.iteration);
      expect(parsed.tasks.merged.map((t: { slug: string }) => t.slug)).toEqual([
        "t1",
      ]);
      expect(parsed.tasks.open.map((t: { slug: string }) => t.slug)).toEqual([
        "t2",
      ]);
      expect(parsed.distance.pending).toEqual(["t2"]);

      // CLI dispatch returns the same freshly derived state without rewriting status.json.
      const originalLog = console.log;
      const lines: string[] = [];
      console.log = (...args: unknown[]) =>
        lines.push(args.map(String).join(" "));
      let code: number;
      try {
        code = await dispatch(
          ["status", "--repo", repo.dir, "--goal", "demo", "--json"],
          { priceSource: testPriceSource(repo.dir) },
        );
      } finally {
        console.log = originalLog;
      }
      expect(code).toBe(0);
      const cliParsed = JSON.parse(lines.join("\n"));
      expect(
        cliParsed.tasks.merged.map((t: { slug: string }) => t.slug),
      ).toEqual(["t1"]);
      expect(cliParsed.tasks.open.map((t: { slug: string }) => t.slug)).toEqual(
        ["t2"],
      );
      expect(fs.readFileSync(path.join(goalDir, STATUS_REL_PATH), "utf8")).toBe(
        staleText,
      );
    } finally {
      repo.cleanup();
    }
  });

  it("derives fresh state even when status.json is missing entirely", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("t1", { title: "Only task" }));
      await store.appendRecord(
        { ...RECORD, slug: "t1", step: "implement" },
        {
          ok: true,
          outcome: {
            status: "done",
            summary: "done",
            concerns: [],
            forward: [],
          },
        },
      );

      expect(fs.existsSync(path.join(goalDir, STATUS_REL_PATH))).toBe(false);

      const plain = await statusGoal(repo.dir, "demo");
      const jsonResult = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      const parsed = JSON.parse(jsonResult.statusJson!);
      expect(parsed.status).toBe(plain.state.goal);
      expect(parsed.iteration).toBe(plain.state.iteration);
      expect(parsed.tasks.open.map((t: { slug: string }) => t.slug)).toEqual([
        "t1",
      ]);
      expect(parsed.tasks.open[0]?.turns).toBe(1);
      expect(fs.existsSync(path.join(goalDir, STATUS_REL_PATH))).toBe(false);
      expect(fs.existsSync(path.join(goalDir, DASHBOARD_REL_PATH))).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("ignores a corrupt status.json on disk and derives fresh state", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("t1", { title: "Only task" }));
      fs.writeFileSync(
        path.join(goalDir, STATUS_REL_PATH),
        "{not json",
        "utf8",
      );

      const jsonResult = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      const parsed = JSON.parse(jsonResult.statusJson!);
      expect(parsed.tasks.open.map((t: { slug: string }) => t.slug)).toEqual([
        "t1",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("retries a transient Windows rename when publishing status.json", async () => {
    const repo = createTmpRepo();
    const host = hostOs();
    const originalPlatform = host.platform;
    Object.defineProperty(host, "platform", {
      value: "windows",
      configurable: true,
    });
    const origRename = fs.promises.rename.bind(fs.promises);
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("t1", { title: "Only task" }));

      const statusPath = path.join(goalDir, STATUS_REL_PATH);
      let failures = 1;
      let renameCalls = 0;
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: Parameters<typeof fs.promises.rename>[0],
        to: Parameters<typeof fs.promises.rename>[1],
      ) => {
        if (String(to) === statusPath) {
          renameCalls += 1;
          if (failures > 0) {
            failures -= 1;
            return Promise.reject(
              Object.assign(new Error("EPERM: simulated rename"), {
                code: "EPERM",
              }),
            );
          }
        }
        return origRename(from, to);
      }) as typeof fs.promises.rename);
      try {
        await writeStatus({
          store,
          flows: {},
          priceSource: testPriceSource(repo.dir),
        });
      } finally {
        spy.mockRestore();
      }

      expect(renameCalls).toBe(2);
      const published = JSON.parse(fs.readFileSync(statusPath, "utf8"));
      expect(published.tasks.open.map((t: { slug: string }) => t.slug)).toEqual(
        ["t1"],
      );
      expect(
        fs
          .readdirSync(goalDir)
          .filter((name) => name.startsWith(`.${STATUS_REL_PATH}.tmp.`)),
      ).toEqual([]);
    } finally {
      Object.defineProperty(host, "platform", {
        value: originalPlatform,
        configurable: true,
      });
      repo.cleanup();
    }
  });

  it("keeps the last complete status when the projection cannot publish, and rebuilds it on the next refresh", async () => {
    const repo = createTmpRepo();
    const host = hostOs();
    const originalPlatform = host.platform;
    Object.defineProperty(host, "platform", {
      value: "windows",
      configurable: true,
    });
    const origRename = fs.promises.rename.bind(fs.promises);
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("t1", { title: "First task" }));
      const source = {
        store,
        flows: {},
        priceSource: testPriceSource(repo.dir),
      };
      await writeStatus(source);

      await store.writeTask(task("t2", { title: "Second task" }));

      const statusPath = path.join(goalDir, STATUS_REL_PATH);
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: Parameters<typeof fs.promises.rename>[0],
        to: Parameters<typeof fs.promises.rename>[1],
      ) => {
        if (String(to) === statusPath) {
          return Promise.reject(
            Object.assign(new Error("EPERM: simulated rename"), {
              code: "EPERM",
            }),
          );
        }
        return origRename(from, to);
      }) as typeof fs.promises.rename);
      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        await expect(
          refreshStatus(source, "record test-record"),
        ).resolves.toBeUndefined();
        expect(
          warnSpy.mock.calls.some((call) =>
            String(call[0]).includes(
              "record test-record: status refresh failed (EPERM: simulated rename)",
            ),
          ),
        ).toBe(true);
      } finally {
        spy.mockRestore();
        warnSpy.mockRestore();
      }

      expect(
        JSON.parse(fs.readFileSync(statusPath, "utf8")).tasks.open.map(
          (t: { slug: string }) => t.slug,
        ),
      ).toEqual(["t1"]);

      await refreshStatus(source, "record test-record");

      expect(
        JSON.parse(fs.readFileSync(statusPath, "utf8")).tasks.open.map(
          (t: { slug: string }) => t.slug,
        ),
      ).toEqual(["t1", "t2"]);
      expect(
        fs
          .readdirSync(goalDir)
          .filter((name) => name.startsWith(`.${STATUS_REL_PATH}.tmp.`)),
      ).toEqual([]);
    } finally {
      Object.defineProperty(host, "platform", {
        value: originalPlatform,
        configurable: true,
      });
      repo.cleanup();
    }
  });
});

describe("status projection failure at launch", () => {
  it("a final status projection failure does not lose the launch result", async () => {
    const goal = makeGoal({
      onInfra: "stop",
      runYaml: [
        "aliases:",
        "  architect: { harness: fake, model: fake-architect }",
        "  pm: { harness: fake, model: fake-pm }",
        "  digest: { harness: fake, model: fake-digest }",
        "  implementer: { harness: fake, model: fake-impl }",
        "  implementer-b: { harness: fake, model: fake-impl-b }",
        "  researcher: { harness: fake, model: fake-research }",
        "  reviewer: { harness: fake, model: fake-review }",
        "  qa: { harness: fake, model: fake-qa }",
        "  steward: { harness: fake, model: fake-steward }",
        "  plan-checker: { harness: fake, model: fake-check }",
        "  intent: { harness: fake, model: fake-intent }",
        "  plan-reviewer: { harness: fake, model: fake-plan-review }",
        "  pack-preparer: { harness: fake, model: fake-pack-prep }",
        "lsp: true",
        "limits: { iterations: 1 }",
        "",
      ].join("\n"),
    });
    const origRename = fs.promises.rename.bind(fs.promises);
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    const renameSpy = spyOn(fs.promises, "rename").mockImplementation(((
      from: Parameters<typeof fs.promises.rename>[0],
      to: Parameters<typeof fs.promises.rename>[1],
    ) => {
      if (String(to).endsWith(`${path.sep}status.json`)) {
        return Promise.reject(
          Object.assign(new Error("EPERM: simulated rename"), {
            code: "EPERM",
          }),
        );
      }
      return origRename(from, to);
    }) as typeof fs.promises.rename);
    try {
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "auth" } }),
        { fallback: true },
      );
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("infra");
      expect(
        warnSpy.mock.calls.some((call) => {
          const message = call.map((arg) => String(arg)).join(" ");
          return (
            message.includes("status refresh failed") &&
            message.includes("EPERM: simulated rename")
          );
        }),
      ).toBe(true);
    } finally {
      renameSpy.mockRestore();
      warnSpy.mockRestore();
      cleanup(goal);
    }
  }, 120_000);
});
