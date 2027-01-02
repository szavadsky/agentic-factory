import { describe, expect, it } from "bun:test";
import path from "node:path";
import { preflight } from "../../src/kernel/preflight.js";
import { requiredAliases } from "../../src/kernel/preflight/required-aliases.js";
import { preflightFixture, preflightRefusal } from "./preflight-helpers.js";

describe("alias completeness over merged configs", () => {
  it("refuses a dropped stopped-task-settler alias naming its flow", async () => {
    const f = await preflightFixture(
      undefined,
      undefined,
      "flows:\n  implement-review:\n    stopped-task-settler: { changeRequests: 2, alias: stopped-task-settler }\n",
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.stopped-task-settler",
        message:
          'required by flow "implement-review" step "stopped-task-settler" but missing',
        scope: "blocking",
      });
      expect(err.report).toContain(
        'flow "implement-review" step "stopped-task-settler"',
      );
      f.configs.run.aliases["stopped-task-settler"] = {
        harness: "fake",
        model: "settler",
      };
      await expect(preflight(f.input)).resolves.toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses missing alternate and follow-up aliases while warning on missing escalation", async () => {
    const processYaml = [
      "flows:",
      "  implement-review:",
      "    steps:",
      "      - id: implement",
      "        prompt: implementer",
      "        alias: implementer",
      "        alternates: [implementer-b, implementer-alt]",
      "        followUp: { mode: different-model, alias: followup-alias }",
      "      - id: review",
      "        prompt: reviewer",
      "        alias: reviewer",
      "        review: true",
      "        escalation: { afterLaunches: 2, alias: escalation-alias }",
      "",
    ].join("\n");
    const f = await preflightFixture(undefined, undefined, processYaml);
    try {
      const err = await preflightRefusal(f.input);
      const finding = (key: string) =>
        err.findings.find((item) => item.key === key);
      expect(finding("aliases.implementer-alt")).toEqual(
        expect.objectContaining({
          message:
            'required by flow "implement-review" step "implement" alternates but missing',
          scope: "blocking",
        }),
      );
      expect(finding("aliases.escalation-alias")).toBeUndefined();
      expect(finding("aliases.followup-alias")).toEqual(
        expect.objectContaining({
          message:
            'required by flow "implement-review" step "implement" follow-up but missing',
          scope: "blocking",
        }),
      );
      // With the required aliases supplied, a missing escalation alias only warns.
      f.configs.run.aliases["implementer-alt"] = {
        harness: "fake",
        model: "alt",
      };
      f.configs.run.aliases["followup-alias"] = {
        harness: "fake",
        model: "follow",
      };
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.escalation-alias",
          message:
            'required by flow "implement-review" step "review" escalation but missing',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
});

describe("config-only flows, architecture roles and ingestion aliases", () => {
  it("requires an alias a custom flow names only in .factory/process.yaml", async () => {
    const processYaml = [
      "flows:",
      "  custom-flow:",
      "    steps:",
      "      - id: work",
      "        prompt: reviewer",
      "        alias: custom-alias",
      "        review: true",
      "taskTypes:",
      "  development:",
      "    flow: custom-flow",
      "",
    ].join("\n");
    const f = await preflightFixture(undefined, undefined, processYaml);
    try {
      expect(requiredAliases(f.configs.process).has("custom-alias")).toBe(true);
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.custom-alias",
          message: 'required by flow "custom-flow" step "work" but missing',
          scope: "blocking",
        }),
      );
      f.configs.run.aliases["custom-alias"] = {
        harness: "fake",
        model: "custom",
      };
      await expect(preflight(f.input)).resolves.toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("resolves an architecture step's role override else its declared default alias", async () => {
    const processYaml = [
      "architecture:",
      "  flows:",
      "    - when: [initial]",
      "      steps:",
      "        - id: codereview",
      "          prompt: review-code",
      "          role: codereviewer",
      "          alias: pre-architect-review",
      "        - id: architect",
      "        - id: planreview",
      "        - id: pm",
      "",
    ].join("\n");
    const f = await preflightFixture(undefined, undefined, processYaml);
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pre-architect-review",
          message:
            'required by architecture flow step "codereview" but missing',
          scope: "blocking",
        }),
      );
      f.configs.run.aliases["pre-architect-review"] = {
        harness: "fake",
        model: "par",
      };
      await expect(preflight(f.input)).resolves.toBeDefined();
      f.configs.run.aliases.codereviewer = {
        harness: "fake",
        model: "code",
      };
      delete f.configs.run.aliases["pre-architect-review"];
      await expect(preflight(f.input)).resolves.toBeDefined();
      delete f.configs.run.aliases.codereviewer;
      const again = await preflightRefusal(f.input);
      expect(
        again.findings.some(
          (item) =>
            item.key === "aliases.pre-architect-review" &&
            item.scope === "blocking",
        ),
      ).toBe(true);
    } finally {
      f.repo.cleanup();
    }
  });

  it("requires a custom ingestion step alias from config, not a pm fallback", async () => {
    const processYaml = [
      "ingestion:",
      "  - id: branch",
      "  - id: front",
      "  - id: custom",
      "    prompt: scout",
      "    alias: custom-ingest",
      "",
    ].join("\n");
    const f = await preflightFixture(undefined, undefined, processYaml);
    const roleFixture = await preflightFixture(
      undefined,
      undefined,
      [
        "ingestion:",
        "  - id: branch",
        "  - id: front",
        "  - id: custom",
        "    prompt: scout",
        "    role: ingest-role",
        "",
      ].join("\n"),
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.custom-ingest",
          message: 'required by ingestion step "custom" but missing',
          scope: "blocking",
        }),
      );
      f.configs.run.aliases["custom-ingest"] = {
        harness: "fake",
        model: "ingest",
      };
      await expect(preflight(f.input)).resolves.toBeDefined();

      const roleErr = await preflightRefusal(roleFixture.input);
      expect(roleErr.findings).toContainEqual(
        expect.objectContaining({
          key: "role.ingest-role",
          message: expect.stringContaining('ingestion step "custom"'),
          scope: "blocking",
        }),
      );

      const partial = {
        flows: {},
        boundary: {},
        ingestion: [{ id: "custom", prompt: "scout" }],
      } as unknown as Parameters<typeof requiredAliases>[0];
      expect(requiredAliases(partial).size).toBe(0);
    } finally {
      f.repo.cleanup();
      roleFixture.repo.cleanup();
    }
  });
});
