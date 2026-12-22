import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runCli } from "../helpers/run-cli.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { scriptKernelRoleFallbacks } from "../kernel/fake-defaults.js";

function runYaml(base: string): string {
  return [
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
    "limits: { iterations: 2 }",
    `worktreeRoot: ../${base}-wt`,
    `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
    "onInfra: stop",
    "",
  ].join("\n");
}

let repo: TmpRepo;

beforeAll(() => {
  repo = createTmpRepo();
  const base = path.basename(repo.dir);
  repo.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      gates: [{ id: "ok", command: "true" }],
    }),
  );
  repo.writeFile(".factory/run.yaml", runYaml(base));
  repo.commit("factory config");
});

afterAll(() => {
  repo.cleanup();
});

function makeGoal(name: string, classified: boolean): string {
  const goalDir = path.join(repo.dir, ".factory/artifacts", name);
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "intent.md"), "# Goal\n\nStop.\n");
  if (classified) {
    fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
  }
  return goalDir;
}

function scriptInfraStop(
  harness: FakeHarness,
  step: string,
  cause: "auth" | "crash",
): void {
  harness.script(
    (req) =>
      fakeTurnResult(req, {
        stop: {
          kind: "infra",
          cause,
          details: cause === "auth" ? "token outage" : "boom",
        },
      }),
    {
      when: (req) => fakeTurnIdentity(req).step === step,
      fallback: true,
    },
  );
}

describe("CLI crash retry bound", () => {
  it("stops without waiting when the boundary ends on a crash", async () => {
    makeGoal("infra-crash-stop", true);
    {
      const harness = new FakeHarness({ id: "fake" });
      // The boundary retries its architect turn once de novo after an infra
      // death; both deaths crash, so the launch ends as infra.
      scriptInfraStop(harness, "architect", "crash");
      scriptKernelRoleFallbacks(harness);

      const sleeps: number[] = [];
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "infra-crash-stop",
          "--on-infra",
          "wait-and-retry",
        ],
        harness,
        repo.dir,
        async (ms) => {
          sleeps.push(ms);
        },
      );
      expect(res.code).toBe(1);
      expect(res.out).toContain("stop=infra");
      expect(sleeps).toHaveLength(0);
    }
  }, 180_000);

  it("stops without waiting when the front ends on a crash", async () => {
    makeGoal("infra-front-crash", false);
    {
      const harness = new FakeHarness({ id: "fake" });
      scriptInfraStop(harness, "front", "crash");
      scriptKernelRoleFallbacks(harness);

      const sleeps: number[] = [];
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "infra-front-crash",
          "--on-infra",
          "wait-and-retry",
        ],
        harness,
        repo.dir,
        async (ms) => {
          sleeps.push(ms);
        },
      );
      expect(res.code).toBe(1);
      expect(res.out).toContain("stop=infra");
      expect(sleeps).toHaveLength(0);
      expect(
        harness.calls.some((call) => fakeTurnIdentity(call).step === "front"),
      ).toBe(true);
    }
  }, 180_000);

  it("still waits when an ingestion step ends on auth and stops cleanly if STOP appears while waiting", async () => {
    const goalDir = makeGoal("infra-ingestion-auth", true);
    {
      const harness = new FakeHarness({ id: "fake" });
      scriptInfraStop(harness, "infra", "auth");
      scriptKernelRoleFallbacks(harness);

      const sleeps: number[] = [];
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "infra-ingestion-auth",
          "--on-infra",
          "wait-and-retry",
        ],
        harness,
        repo.dir,
        async (ms) => {
          sleeps.push(ms);
          fs.writeFileSync(path.join(goalDir, "STOP"), "stop waiting\n");
        },
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("stop=stop-file");
      expect(sleeps).toHaveLength(1);
      expect(
        harness.calls.some((call) => fakeTurnIdentity(call).step === "infra"),
      ).toBe(true);
    }
  }, 180_000);

  it("still waits when the front ends on auth and stops cleanly if STOP appears while waiting", async () => {
    const goalDir = makeGoal("infra-front-auth", false);
    {
      const harness = new FakeHarness({ id: "fake" });
      scriptInfraStop(harness, "front", "auth");
      scriptKernelRoleFallbacks(harness);

      const sleeps: number[] = [];
      const res = await runCli(
        [
          "run",
          "--repo",
          repo.dir,
          "--goal",
          "infra-front-auth",
          "--on-infra",
          "wait-and-retry",
        ],
        harness,
        repo.dir,
        async (ms) => {
          sleeps.push(ms);
          fs.writeFileSync(path.join(goalDir, "STOP"), "stop waiting\n");
        },
      );
      expect(res.code).toBe(3);
      expect(res.out).toContain("stop=stop-file");
      expect(sleeps).toHaveLength(1);
    }
  }, 180_000);
});
