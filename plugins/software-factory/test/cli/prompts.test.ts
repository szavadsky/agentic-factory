import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { loadConfigs, resolveRoots } from "../../src/kernel/config.js";
import { makeTmp } from "../helpers/tmp.js";

let root: string;

async function runPrompts(args: string[]): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  };
  try {
    const code = await dispatch(["prompts", ...args]);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function render(out: string, name: string): string {
  const marker = `===== ${name} =====`;
  const start = out.indexOf(marker);
  if (start === -1) {
    throw new Error(`missing render marker: ${marker}`);
  }
  const bodyStart = out.indexOf("\n", start + marker.length);
  if (bodyStart === -1) {
    return "";
  }
  const next = out.indexOf("\n===== ", bodyStart);
  return out.slice(bodyStart + 1, next === -1 ? out.length : next);
}

function write(relative: string, text: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function shadowImplementer(): void {
  write(
    ".factory/prompts/top/initial/implementer.md",
    "shadowed implementer for {{task_path}}\n",
  );
}

const CONFIGURED_PROMPTS = [
  "architect",
  "architect-repair",
  "architect-review-return",
  "architect-subarchitects",
  "bootstrap-assignment",
  "browser-qa",
  "codereview",
  "delivery-repair",
  "digest",
  "digest-steer",
  "front",
  "front-type",
  "gate-last-call",
  "implementer",
  "intent",
  "merge-conflict",
  "pack-preparer",
  "plan-checker",
  "pm",
  "pm-ladder",
  "pm-steer-inject",
  "qa",
  "resolve",
  "resume",
  "review-architect",
  "reviewer",
  "saga-reminder",
  "standalone-upscope",
  "steward",
  "subarchitect",
  "subarchitect-agent",
  "subarchitect-host",
  "tester",
  "turn-map",
  "turn-map-instruction",
  "unfinished-turn",
];

/** Bare names with a shipped `top/resumed/` variant; dry-run renders those too. */
const RESUMED_PROMPTS = [
  "architect",
  "architect-review-return",
  "browser-qa",
  "codereview",
  "decider",
  "front-type",
  "implementer",
  "pm",
  "qa",
  "reviewer",
  "resolve",
  "steward",
  "subarchitect",
  "subarchitect-host",
];

beforeEach(() => {
  root = makeTmp("factory-prompts-test-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("factory prompts --dry-run", () => {
  it("renders every configured prompt and honours a repo shadow", async () => {
    shadowImplementer();

    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    for (const name of CONFIGURED_PROMPTS) {
      expect(result.out).toContain(`===== ${name} =====`);
    }
    expect(result.out).toContain("shadowed implementer for ");
    expect(result.out).not.toContain("{%");
    expect(result.out).not.toContain("{{");
  });

  it("writes one file per render under --out", async () => {
    shadowImplementer();
    const out = path.join(root, "renders");

    const result = await runPrompts([
      "--dry-run",
      "--repo",
      root,
      "--out",
      out,
    ]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(fs.readdirSync(out).sort()).toEqual(
      [...CONFIGURED_PROMPTS.map((name) => `${name}.md`), "top"].sort(),
    );
    expect(fs.readdirSync(path.join(out, "top", "resumed")).sort()).toEqual(
      RESUMED_PROMPTS.map((name) => `${name}.md`).sort(),
    );
    expect(fs.readFileSync(path.join(out, "implementer.md"), "utf8")).toContain(
      "shadowed implementer for ",
    );
    expect(result.out).toContain(
      `prompts: ${CONFIGURED_PROMPTS.length + RESUMED_PROMPTS.length} render(s)`,
    );
  });

  it("maps turn prompts and renders raw messages, partials and the subagent definition as-is", async () => {
    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code).toBe(0);
    for (const name of [
      "delivery-repair",
      "front-type",
      "implementer",
      "subarchitect-host",
      "top/resumed/decider",
      "top/resumed/implementer",
    ]) {
      const mapped = render(result.out, name);
      expect(mapped).toContain("Context map prepared for you:");
      expect(mapped).toContain("# Turn context map");
    }
    for (const name of [
      "architect-subarchitects",
      "bootstrap-assignment",
      "digest-steer",
      "gate-last-call",
      "merge-conflict",
      "pm-ladder",
      "pm-steer-inject",
      "resume",
      "saga-reminder",
      "standalone-upscope",
      "subarchitect-agent",
    ]) {
      const raw = render(result.out, name);
      expect(raw).not.toContain("Context map prepared for you:");
      expect(raw).not.toContain("# Turn context map");
    }
    expect(render(result.out, "turn-map-instruction")).toContain(
      "Context map prepared for you:",
    );
    const map = render(result.out, "turn-map");
    expect(map).toContain("# Turn context map");
    expect(map).toContain("## Sections");
  });

  it("honours overlays on both turn-map layers without writing a map", async () => {
    write(
      ".factory/prompts/top/messages/turn-map-instruction.md",
      "CUSTOM-INSTRUCTION `{{context_map_path}}` §{{context_map_instruction_section}}\n",
    );
    write(
      ".factory/prompts/top/messages/turn-map.md",
      "CUSTOM-MAP-BODY\n{{context_map_sections}}\n",
    );

    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code).toBe(0);
    const implementer = render(result.out, "implementer");
    expect(implementer).toContain("CUSTOM-INSTRUCTION");
    expect(implementer).toContain("CUSTOM-MAP-BODY");
    expect(implementer).toContain("## instruction");
    expect(render(result.out, "turn-map-instruction")).toContain(
      "CUSTOM-INSTRUCTION",
    );
    expect(render(result.out, "turn-map")).toContain("CUSTOM-MAP-BODY");
    expect(fs.existsSync(path.join(root, ".factory/artifacts/dry-run"))).toBe(
      false,
    );
  });

  it("requires --dry-run", async () => {
    const result = await runPrompts(["--repo", root]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("prompts requires --dry-run");
  });
});

describe("architect prompt sections", () => {
  it("renders the software responsibilities section under the shipped config", async () => {
    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code, result.err).toBe(0);
    const architect = render(result.out, "architect");
    expect(architect).toContain("## Software responsibilities");
  });
});

describe("factory prompts records paths", () => {
  it("keeps the dry-run's records outside the artifact tree", async () => {
    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code).toBe(0);
    const records = path.join(
      resolveRoots(loadConfigs(root), root).recordsRoot,
      "dry-run",
    );
    expect(path.isAbsolute(records)).toBe(true);
    expect(render(result.out, "digest")).toContain(records);
    expect(records.startsWith(`${root}/`)).toBe(false);
    expect(records.startsWith(`${root}/.factory/artifacts/`)).toBe(false);

    const gate = path.join(records, "dry-run-checks");
    expect(render(result.out, "plan-checker")).toContain(gate);
  });

  it("renders a records-granted step against the records root", async () => {
    write(
      ".factory/process.yaml",
      [
        "recordsGrant: [assess]",
        "architecture:",
        "  flows:",
        "    - when: [initial]",
        "      steps:",
        "        - id: architect",
        "        - id: planreview",
        "        - id: pm",
        "    - when: [concerns, iteration-done, steer, relaunch]",
        "      steps:",
        "        - id: assess",
        "          prompt: assess-run",
        "          alias: assess",
        '          deliverable: "previous-run assessment"',
        "          preparesPack: true",
        "        - id: architect",
        "        - id: planreview",
        "        - id: pm",
        "",
      ].join("\n"),
    );
    write(
      ".factory/prompts/top/initial/assess-run.md",
      "- records: `{{records_dir}}`\n",
    );

    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code, result.err).toBe(0);
    const assessRun = render(result.out, "assess-run");
    const records = assessRun.match(/- records: `([^`]+)`/)?.[1] ?? "";

    expect(records).toBe(
      path.join(resolveRoots(loadConfigs(root), root).recordsRoot, "dry-run"),
    );
    expect(assessRun).not.toContain("`records/");
  });
});

describe("factory prompts custom templates", () => {
  it("renders a custom template with a custom value", async () => {
    write(
      ".factory/prompts/top/initial/implementer.md",
      "custom {{custom_value}}\n",
    );

    const result = await runPrompts(["--dry-run", "--repo", root]);

    expect(result.code).toBe(0);
    expect(result.out).toContain("custom dry-run custom_value");
  });
});

/** The documented prompts commands, hardcoded: stdout render and `--out` render. */
function configGuideArgv(repo: string): string[][] {
  return [
    ["bun", "bin/factory.ts", "prompts", "--dry-run", "--repo", repo],
    [
      "bun",
      "bin/factory.ts",
      "prompts",
      "--dry-run",
      "--repo",
      repo,
      "--out",
      `${repo}/.factory/prompt-renders`,
    ],
  ];
}

/** Runs the documented prompts commands. */
async function runConfigGuide(repo: string): Promise<string[]> {
  const renders: string[] = [];
  for (const argv of configGuideArgv(repo)) {
    expect(argv.slice(0, 3)).toEqual(["bun", "bin/factory.ts", "prompts"]);
    const result = await runPrompts(argv.slice(3));
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    renders.push(result.out);
  }
  return renders;
}

describe("factory prompts config guide", () => {
  const PROCESS_SHADOW = "process dir implementer for {{task_path}}\n";
  const REPO_SHADOW = "repo shadow implementer for {{task_path}}\n";
  const RENDERS = ".factory/prompt-renders";

  it("runs each documented command and prefers the repo shadow over the process promptsDir", async () => {
    write(".factory/process.yaml", "promptsDir: custom-prompts\n");
    write("custom-prompts/top/initial/implementer.md", PROCESS_SHADOW);
    write(".factory/prompts/top/initial/implementer.md", REPO_SHADOW);

    const [stdoutRenders, writtenRenders] = await runConfigGuide(root);

    expect(stdoutRenders).toContain("===== implementer =====");
    expect(stdoutRenders).toContain("repo shadow implementer for ");
    expect(stdoutRenders).not.toContain("process dir implementer for ");
    expect(writtenRenders).toContain(
      `prompts: ${CONFIGURED_PROMPTS.length + RESUMED_PROMPTS.length} render(s)`,
    );
    const out = path.join(root, RENDERS);
    expect(fs.readdirSync(out).sort()).toEqual(
      [...CONFIGURED_PROMPTS.map((name) => `${name}.md`), "top"].sort(),
    );
    expect(fs.readFileSync(path.join(out, "implementer.md"), "utf8")).toContain(
      "repo shadow implementer for ",
    );
  });

  it("uses the automatic .factory/prompts shadow when no promptsDir is configured", async () => {
    write(".factory/prompts/top/initial/implementer.md", REPO_SHADOW);

    const [stdoutRenders] = await runConfigGuide(root);

    expect(stdoutRenders).toContain("===== implementer =====");
    expect(stdoutRenders).toContain("repo shadow implementer for ");
    expect(
      fs.readFileSync(path.join(root, RENDERS, "implementer.md"), "utf8"),
    ).toContain("repo shadow implementer for ");
  });

  it("renders the repo codingRules over promptsDir and .factory/prompts clean-code shadows", async () => {
    const CODING_RULES = "CUSTOM REPO CODING RULES MARKER\n";
    write(
      ".factory/repo.yaml",
      "baseBranch: main\ncodingRules: rules/custom.md\n",
    );
    write("rules/custom.md", CODING_RULES);
    write(".factory/process.yaml", "promptsDir: custom-prompts\n");
    write(
      "custom-prompts/include/rules/clean-code.md",
      "process dir clean-code\n",
    );
    write(
      ".factory/prompts/include/rules/clean-code.md",
      "repo shadow clean-code\n",
    );

    const [stdoutRenders] = await runConfigGuide(root);

    expect(stdoutRenders).toContain("===== implementer =====");
    expect(stdoutRenders).toContain(CODING_RULES);
    expect(stdoutRenders).not.toContain("process dir clean-code");
    expect(stdoutRenders).not.toContain("repo shadow clean-code");
    const renderedImplementer = fs.readFileSync(
      path.join(root, RENDERS, "implementer.md"),
      "utf8",
    );
    expect(renderedImplementer).toContain(CODING_RULES);
  });
});

/** The harness-facing subarchitect prompts, rendered by one dry-run. */
async function dryRunSubarchitects(
  runConfig: string,
): Promise<{ architect: string; host: string }> {
  // The launch block exists only at depth 2, so every harness sample states it.
  write(
    ".factory/process.yaml",
    "hierarchy:\n  depth: 2\n  subarchitect: { prompt: subarchitect, repairPrompt: architect-repair, deliverable: epic plan }\n",
  );
  const out = path.join(root, "renders-harness");
  const result = await runPrompts([
    "--dry-run",
    "--repo",
    root,
    "--run-config",
    runConfig,
    "--out",
    out,
  ]);
  expect(result.code).toBe(0);
  const read = (name: string) => fs.readFileSync(path.join(out, name), "utf8");
  return {
    architect: read("architect.md"),
    host: read("subarchitect-host.md"),
  };
}

describe("factory prompts harness condition", () => {
  function runConfig(name: string, text: string): string {
    const file = path.join(root, name);
    fs.writeFileSync(file, text);
    return file;
  }

  const ACPX = `aliases:
  architect: { harness: acpx-arch, model: test-model }
harnesses:
  acpx-arch: { acpx: { agent: test-agent }, compaction: { enabled: false, reason: test prompt only } }
`;

  const NATIVE = `aliases:
  architect: { harness: omp, model: test-model }
`;

  it("keeps the subarchitect block out of the architect prompt for an acpx harness", async () => {
    const { architect } = await dryRunSubarchitects(
      runConfig("acpx.yaml", ACPX),
    );
    expect(architect).toContain("## Architect register");
    expect(architect).not.toContain("## Subarchitects in this session");
  });

  it("renders the subarchitects section into the host prompt and not the architect", async () => {
    const { architect, host } = await dryRunSubarchitects(
      runConfig("native.yaml", NATIVE),
    );
    expect(architect).not.toContain("## Subarchitects in this session");
    expect(host).toContain("## Subarchitects in this session");
  });
});
