import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { redStep } from "../../src/kernel/flow-steps.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp } from "../helpers/tmp.js";

function tmpRepo(): string {
  return makeTmp("factory-flow-target-");
}

function fixtureData(): Record<string, unknown> {
  return yaml.parse(fs.readFileSync(FIXTURE_PROCESS_DEFAULT, "utf8"));
}

describe("flow targets config", () => {
  it("reports a trouble target or changes.to that names no step", () => {
    const root = tmpRepo();
    try {
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      const write = (extra: string) =>
        fs.writeFileSync(
          path.join(root, ".factory/process.yaml"),
          [
            "flows:",
            "  custom:",
            "    steps:",
            "      - id: draft",
            "        prompt: implementer",
            "        alias: implementer",
            "      - id: review",
            "        prompt: reviewer",
            "        alias: reviewer",
            "        review: true",
            extra,
            "",
          ].join("\n"),
        );
      write("    on: { red: ghost }");
      expect(() => loadConfigs(root)).toThrow(/target "ghost" names no step/);
      write("        changes: { max: 1, to: ghost }");
      expect(() => loadConfigs(root)).toThrow(
        /changes\.to "ghost" names no step/,
      );
      write("        changes: { max: 1, to: review }");
      expect(() => loadConfigs(root)).toThrow(
        /changes\.to "review" names no earlier step/,
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("applies a top-level target default only to flows carrying that step", () => {
    const root = tmpRepo();
    try {
      const base = path.join(root, "process-default.yaml");
      const data: Record<string, unknown> = {
        ...fixtureData(),
        steps: { resolve: { prompt: "resolve", alias: "steward" } },
        on: { conflict: "resolve", red: "implement" },
        flows: {
          known: {
            steps: [
              { id: "implement", prompt: "implementer", alias: "implementer" },
            ],
          },
          custom: {
            steps: [
              { id: "draft", prompt: "implementer", alias: "implementer" },
            ],
          },
        },
      };
      fs.writeFileSync(base, yaml.stringify(data));
      const flows = loadConfigs(root, { processDefaultPath: base }).process
        .flows;
      expect(flows.known!.on?.red?.id).toBe("implement");
      expect(flows.custom!.on?.red).toBeUndefined();
      expect(redStep(flows.custom!)?.id).toBe("draft");
      expect(flows.custom!.on?.conflict?.id).toBe("resolve");

      data.on = { conflict: "resolve", red: "ghost" };
      fs.writeFileSync(base, yaml.stringify(data));
      expect(() => loadConfigs(root, { processDefaultPath: base })).toThrow(
        /target "ghost" names no step/,
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("merges overlay flow steps by id and retargets trouble steps", () => {
    const root = tmpRepo();
    try {
      const base = path.join(root, "process-default.yaml");
      fs.writeFileSync(
        base,
        yaml.stringify({
          ...fixtureData(),
          steps: { resolve: { prompt: "resolve", alias: "steward" } },
          on: { conflict: "resolve", red: "polish" },
          flows: {
            custom: {
              steps: [
                {
                  id: "draft",
                  prompt: "implementer",
                  alias: "implementer",
                  schema: "implement",
                },
                {
                  id: "polish",
                  prompt: "implementer",
                  alias: "implementer",
                  schema: "implement",
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  deliverable: "verdict",
                  changes: { max: 2, to: "draft" },
                },
              ],
            },
          },
        }),
      );
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/process.yaml"),
        yaml.stringify({
          flows: {
            custom: {
              steps: [
                { id: "polish", changes: { max: 1, to: "draft" } },
                {
                  id: "sync",
                  prompt: "implementer",
                  alias: "implementer",
                },
                { id: "review", changeRequests: 3 },
              ],
              on: { red: "sync" },
            },
          },
        }),
      );
      const flow = loadConfigs(root, { processDefaultPath: base }).process.flows
        .custom!;
      expect(flow.steps.map((step) => step.id)).toEqual([
        "draft",
        "polish",
        "sync",
        "review",
      ]);
      expect(flow.steps.find((step) => step.id === "polish")!.changes).toEqual({
        max: 1,
        to: "draft",
      });
      expect(flow.steps.find((step) => step.id === "review")!.changes).toEqual({
        max: 3,
        to: "draft",
      });
      expect(flow.on?.red?.id).toBe("sync");
      expect(flow.on?.conflict).toMatchObject({
        id: "resolve",
        prompt: "resolve",
        alias: "steward",
      });
    } finally {
      removeTreeSync(root);
    }
  });

  it("patches the step an object target names instead of dropping its fields", () => {
    const root = tmpRepo();
    try {
      const base = path.join(root, "process-default.yaml");
      const data = {
        ...fixtureData(),
        steps: { resolve: { prompt: "resolve", alias: "steward" } },
        flows: {
          custom: {
            steps: [
              { id: "draft", prompt: "implementer", alias: "implementer" },
              {
                id: "review",
                prompt: "reviewer",
                alias: "reviewer",
                review: true,
              },
            ],
          },
        },
      };
      fs.writeFileSync(base, yaml.stringify(data));
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/process.yaml"),
        yaml.stringify({
          flows: {
            custom: {
              on: {
                red: { id: "draft", alias: "reviewer" },
                conflict: { id: "resolve", alias: "implementer" },
              },
            },
          },
        }),
      );
      const flow = loadConfigs(root, { processDefaultPath: base }).process.flows
        .custom!;
      expect(flow.on?.red).toMatchObject({
        id: "draft",
        prompt: "implementer",
        alias: "reviewer",
      });
      expect(flow.steps[0]?.alias).toBe("reviewer");
      expect(flow.on?.conflict).toMatchObject({
        id: "resolve",
        prompt: "resolve",
        alias: "implementer",
      });
    } finally {
      removeTreeSync(root);
    }
  });

  it("rejects a read-only conflict or red target and allows a read-only stuck target", () => {
    const root = tmpRepo();
    try {
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      const write = (onLine: string, reviewExtra = "") =>
        fs.writeFileSync(
          path.join(root, ".factory/process.yaml"),
          [
            "flows:",
            "  custom:",
            "    steps:",
            "      - id: draft",
            "        prompt: implementer",
            "        alias: implementer",
            "        git: write",
            "      - id: review",
            "        prompt: reviewer",
            "        alias: reviewer",
            "        review: true",
            reviewExtra,
            `    ${onLine}`,
            "",
          ].join("\n"),
        );

      write("on: { conflict: review }");
      expect(() => loadConfigs(root)).toThrow(
        /on\.conflict target "review" is read-only/,
      );
      write("on: { red: review }");
      expect(() => loadConfigs(root)).toThrow(
        /on\.red target "review" is read-only/,
      );
      write(
        "on: { red: { id: checker, prompt: reviewer, alias: reviewer, git: read } }",
      );
      expect(() => loadConfigs(root)).toThrow(
        /on\.red target "checker" is read-only/,
      );
      write("on: { stuck: review }");
      expect(loadConfigs(root).process.flows.custom!.on?.stuck?.id).toBe(
        "review",
      );
      write("on: { conflict: review, red: review }", "        git: write");
      expect(loadConfigs(root).process.flows.custom!.on?.red?.id).toBe(
        "review",
      );
    } finally {
      removeTreeSync(root);
    }
  });
});
