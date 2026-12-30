import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  COMMIT_MESSAGE_PARAMS,
  renderCommitMessage,
  unknownCommitMessageParams,
} from "../../src/kernel/commit-message.js";
import {
  ConfigError,
  loadConfigs,
  repoConfigSchema,
} from "../../src/kernel/config.js";
import { makeTmp } from "../helpers/tmp.js";

function withRepoYaml(yamlText: string, run: (root: string) => void): void {
  const root = makeTmp("factory-commit-template-");
  fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(root, ".factory", "repo.yaml"), yamlText, "utf8");
  try {
    run(root);
  } finally {
    removeTreeSync(root);
  }
}

describe("renderCommitMessage", () => {
  it("renders all four named parameters and converts \\n escapes to newlines", () => {
    const template =
      "ABCD {{taskSlug}}: {{taskShortDescription}}\\n\\n{{shortAgenticDescriptionOfChanges}}\\n\\nRelated reqs: {{relatedIntentSlugs}}";
    expect(
      renderCommitMessage(template, {
        taskSlug: "auth.login",
        taskShortDescription: "Add OAuth login handler",
        shortAgenticDescriptionOfChanges: "Added callback route and tests",
        relatedIntentSlugs: ["AuthLogin", "SessionCookie"],
      }),
    ).toBe(
      "ABCD auth.login: Add OAuth login handler\n\nAdded callback route and tests\n\nRelated reqs: AuthLogin, SessionCookie",
    );
  });

  it("renders empty relatedIntentSlugs as empty string and keeps literal \\n inside values", () => {
    expect(
      renderCommitMessage(
        "{{taskSlug}}: {{taskShortDescription}}\\n{{relatedIntentSlugs}}",
        {
          taskSlug: "chore",
          taskShortDescription: "Keep literal \\n in title",
          shortAgenticDescriptionOfChanges: "Summary with {{unknown}} literal",
          relatedIntentSlugs: [],
        },
      ),
    ).toBe("chore: Keep literal \\n in title\n");
  });

  it("does not re-interpolate placeholders inside variable values", () => {
    expect(
      renderCommitMessage(
        "{{taskSlug}} | {{shortAgenticDescriptionOfChanges}}",
        {
          taskSlug: "alpha",
          taskShortDescription: "ignored",
          shortAgenticDescriptionOfChanges: "mentions {{bogus}} literally",
          relatedIntentSlugs: [],
        },
      ),
    ).toBe("alpha | mentions {{bogus}} literally");
  });

  it("throws when given an unknown placeholder", () => {
    expect(() =>
      renderCommitMessage("{{taskSlug}} {{nope}}", {
        taskSlug: "alpha",
        taskShortDescription: "t",
        shortAgenticDescriptionOfChanges: "s",
        relatedIntentSlugs: [],
      }),
    ).toThrow(/\{\{nope\}\}/);
  });
});

describe("commitMessageTemplate repo config validation", () => {
  it("loads a valid template and preserves absent default", () => {
    withRepoYaml("baseBranch: main\n", (root) => {
      expect(loadConfigs(root).repo.commitMessageTemplate).toBeUndefined();
    });

    const template =
      "ABCD {{taskSlug}}: {{taskShortDescription}}\\n\\n{{shortAgenticDescriptionOfChanges}}\\n\\nRelated reqs: {{relatedIntentSlugs}}";
    withRepoYaml(
      `baseBranch: main\ncommitMessageTemplate: '${template}'\n`,
      (root) => {
        expect(loadConfigs(root).repo.commitMessageTemplate).toBe(template);
      },
    );
  });

  it("fails repo-config load on an unknown {{param}}", () => {
    for (const bad of ["{{unknownParam}}", "{{}}", "{{ taskSlug }}"]) {
      withRepoYaml(
        `baseBranch: main\ncommitMessageTemplate: "prefix ${bad}"\n`,
        (root) => {
          let caught: unknown;
          try {
            loadConfigs(root);
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(ConfigError);
          expect((caught as ConfigError).report).toContain(
            "commitMessageTemplate",
          );
        },
      );
    }
    expect(
      unknownCommitMessageParams("{{a}} {{taskSlug}} {{a}} {{b}}"),
    ).toEqual(["a", "b"]);
  });

  it("rejects empty or whitespace-only templates", () => {
    for (const bad of ["", "   \n  "]) {
      const result = repoConfigSchema.safeParse({ commitMessageTemplate: bad });
      expect(result.success).toBe(false);
    }
  });

  it("documents all four template parameters in the JSON Schema description", () => {
    const jsonSchema = z.toJSONSchema(repoConfigSchema, { io: "input" }) as {
      properties?: Record<string, { description?: string }>;
    };
    const description =
      jsonSchema.properties?.commitMessageTemplate?.description ?? "";
    for (const param of COMMIT_MESSAGE_PARAMS) {
      expect(description).toContain(`{{${param}}}`);
    }
  });
});
