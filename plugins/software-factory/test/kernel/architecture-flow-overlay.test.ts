import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { architectureFlowForReason } from "../../src/kernel/architect-flow.js";
import { loadConfigs } from "../../src/kernel/config.js";
import type { ArchitectReason } from "../../src/kernel/types.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runValidate, validRunConfig, writeFile } from "../helpers/validate.js";

/** Loads the fixture default under a repo override of the architect flows. */
function withOverlay<T>(
  flows: unknown[],
  read: (
    steps: (reason: ArchitectReason, iteration?: number) => string[],
    process: ReturnType<typeof loadConfigs>["process"],
  ) => T,
): T {
  const root = makeTmp("factory-architecture-overlay-");
  try {
    writeFile(
      root,
      ".factory/process.yaml",
      yaml.stringify({ architecture: { flows } }),
    );
    const { process } = loadConfigs(root, {
      processDefaultPath: FIXTURE_PROCESS_DEFAULT,
    });
    return read(
      (reason, iteration = 1) =>
        architectureFlowForReason(process, reason, iteration).steps.map(
          (step) => step.id,
        ),
      process,
    );
  } finally {
    removeTreeSync(root);
  }
}

const SHIPPED = [
  "codereview",
  "deliveryreview",
  "architect",
  "planreview",
  "pm",
];
const custom = (id: string) => ({
  id,
  prompt: "implementer",
  alias: "implementer",
});

describe("architect flow overlay", () => {
  it("adds, changes and switches off steps for the reasons it names only", () => {
    withOverlay(
      [
        {
          when: ["concerns", "steer"],
          steps: [
            custom("assess"),
            { id: "codereview", alias: "reviewer" },
            { id: "deliveryreview", enabled: false },
          ],
        },
        { when: ["relaunch"], steps: [custom("audit")] },
      ],
      (steps, process) => {
        const patched = [
          "assess",
          "codereview",
          "architect",
          "planreview",
          "pm",
        ];
        expect(steps("concerns")).toEqual(patched);
        expect(steps("steer")).toEqual(patched);
        expect(steps("initial")).toEqual(SHIPPED);
        expect(steps("iteration-done")).toEqual(SHIPPED);
        // Nothing anchors `audit`, so it lands before the closing pm step.
        expect(steps("relaunch")).toEqual([
          ...SHIPPED.slice(0, -1),
          "audit",
          "pm",
        ]);
        const codereview = (reason: ArchitectReason) =>
          architectureFlowForReason(process, reason, 1).steps.find(
            (step) => step.id === "codereview",
          );
        expect(codereview("concerns")).toMatchObject({
          alias: "reviewer",
          prompt: "review-code",
        });
        expect(codereview("initial")!.alias).toBe("architect");
      },
    );
  });

  it("patches one parity and leaves the other on the shipped list", () => {
    withOverlay(
      [
        {
          when: ["concerns"],
          parity: "odd",
          steps: [{ id: "codereview", enabled: false }],
        },
      ],
      (steps) => {
        expect(steps("concerns", 1)).toEqual(SHIPPED.slice(1));
        expect(steps("concerns", 2)).toEqual(SHIPPED);
        expect(steps("steer", 1)).toEqual(SHIPPED);
      },
    );
  });

  it("takes a whole flow as written, also for the reasons that fall back to it", () => {
    withOverlay(
      [
        {
          when: ["initial"],
          steps: [
            { id: "architect" },
            {
              ...custom("codereview"),
              session: "architect",
              deliverable: "code review findings",
            },
            { id: "pm" },
          ],
        },
      ],
      (steps) => {
        const written = ["architect", "codereview", "pm"];
        expect(steps("initial")).toEqual(written);
        expect(steps("concerns")).toEqual(written);
      },
    );
  });

  it.each([
    [
      "switches off the architect",
      ["initial"],
      [{ id: "architect", enabled: false }],
      "must name exactly one architect step",
    ],
    [
      "adds a step with no prompt",
      ["initial"],
      [{ id: "codereveiw", alias: "reviewer" }],
      "needs a prompt and an alias",
    ],
    [
      "repeats a step id",
      ["initial"],
      [{ id: "codereview" }, { id: "codereview", alias: "reviewer" }],
      "must not repeat a step id",
    ],
    [
      "names an unknown reason",
      ["cheker-done"],
      [{ id: "codereview" }],
      "architecture.flows.0.when.0",
    ],
  ])("refuses an overlay that %s", (_name, when, steps, message) => {
    expect(() => withOverlay([{ when, steps }], () => {})).toThrow(message);
  });

  it("validates a repo override on its own without the unchanged steps", async () => {
    const root = makeTmp("factory-architecture-overlay-");
    try {
      writeFile(root, ".factory/run.yaml", validRunConfig());
      const check = (step: Record<string, unknown>) =>
        runValidate(
          writeFile(
            root,
            ".factory/process.yaml",
            yaml.stringify({
              architecture: {
                flows: [{ when: ["concerns"], steps: [step] }],
              },
            }),
          ),
        );
      const partial = await check({ id: "codereview", enabled: false });
      expect(partial.code, partial.err).toBe(0);
      const typo = await check({ id: "codereview", enable: false });
      expect(typo.code).toBe(1);
      expect(typo.err).toContain("enable");
    } finally {
      removeTreeSync(root);
    }
  });
});
