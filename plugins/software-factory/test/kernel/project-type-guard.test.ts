import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";
import { validProjectTypes } from "../../src/kernel/project-types.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { runValidate, validRunConfig, writeFile } from "../helpers/validate.js";

const TEST_TIMEOUT_MS = 300_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

let root: string;

beforeEach(() => {
  root = makeTmp("factory-project-type-");
});

afterEach(() => {
  removeTree(root);
});

async function runDryRunPrompts(repo: string): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  };
  try {
    const code = await dispatch(["prompts", "--dry-run", "--repo", repo]);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function renderSection(out: string, name: string): string {
  const marker = `===== ${name} =====`;
  const start = out.indexOf(marker);
  if (start === -1) {
    throw new Error(`missing render marker: ${marker}`);
  }
  const bodyStart = out.indexOf("\n", start + marker.length);
  if (bodyStart === -1) return "";
  const next = out.indexOf("\n===== ", bodyStart);
  return out.slice(bodyStart + 1, next === -1 ? out.length : next);
}

describe("projectType guard", () => {
  it("fails factory validate on projectType: softwre", async () => {
    const file = writeFile(root, "process.yaml", "projectType: softwre\n");
    const result = await runValidate(file);
    expect(result.code).toBe(1);
    expect(result.err).toContain('unknown projectType "softwre"');
    expect(result.err).toContain("software");
  });

  it("rejects non-project-type architect fragment names and accepts software or empty override", async () => {
    writeFile(root, ".factory/run.yaml", validRunConfig());
    const bad = writeFile(
      root,
      ".factory/process.yaml",
      "projectType: bounds\n",
    );
    const badResult = await runValidate(bad);
    expect(badResult.code).toBe(1);
    expect(badResult.err).toContain('unknown projectType "bounds"');

    const cleared = writeFile(
      root,
      ".factory/process.yaml",
      'projectType: ""\n',
    );
    const clearedResult = await runValidate(cleared);
    expect(clearedResult.code).toBe(0);
    expect(clearedResult.out).toContain(": valid");

    const software = writeFile(
      root,
      ".factory/process.yaml",
      "projectType: software\n",
    );
    const softwareResult = await runValidate(software);
    expect(softwareResult.code).toBe(0);
    expect(softwareResult.out).toContain(": valid");
  });

  it("discovers only fragment-backed project types and rejects unbacked values in loadConfigs", () => {
    expect(validProjectTypes()).toEqual(["software"]);

    const promptsDir = path.join(root, "prompts");
    fs.mkdirSync(path.join(promptsDir, "include/architect"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(promptsDir, "include/author/architect"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(promptsDir, "include/architect/bounds.md"),
      "bounds\n",
    );
    fs.writeFileSync(
      path.join(promptsDir, "include/author/architect/body.md"),
      "body\n",
    );
    expect(validProjectTypes(promptsDir)).toEqual([]);

    fs.mkdirSync(path.join(promptsDir, "include/project-type"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(promptsDir, "include/project-type/hardware.md"),
      "hardware\n",
    );
    expect(validProjectTypes(promptsDir)).toEqual(["hardware"]);

    for (const bad of ["softwre", "bounds", "   "]) {
      writeFile(
        root,
        ".factory/process.yaml",
        `projectType: ${JSON.stringify(bad)}\n`,
      );
      expect(() => loadConfigs(root)).toThrow(ConfigError);
    }
    writeFile(root, ".factory/process.yaml", 'projectType: ""\n');
    expect(loadConfigs(root).process.projectType).toBe("");
  });

  it(
    "renders domain-neutral architect prompts without software terms when projectType is empty",
    async () => {
      writeFile(root, ".factory/process.yaml", 'projectType: ""\n');
      const result = await runDryRunPrompts(root);

      expect(result.code, result.err).toBe(0);
      for (const role of ["architect", "subarchitect", "review-architect"]) {
        const rendered = renderSection(result.out, role);
        expect(rendered).not.toContain("## Software responsibilities");
        expect(rendered).not.toContain("clean-code");
      }
    },
    TEST_TIMEOUT_MS,
  );

  it("includes project-type/<project_type> dynamically by project_type name", () => {
    writeFile(
      root,
      ".factory/prompts/include/project-type/hardware.md",
      "## Hardware responsibilities\n- Verify timing closure.\n",
    );
    const configs = loadConfigs(root, {
      processDefaultPath: FIXTURE_PROCESS_DEFAULT,
    });
    const library = loadPrompts(
      { ...configs.process, projectType: "hardware" },
      root,
    );
    const rendered = library.render("include/author/architect/body", {});
    expect(rendered).toContain("## Hardware responsibilities");
    expect(rendered).toContain("Verify timing closure.");
    expect(rendered).not.toContain("## Software responsibilities");
  });
});
