/** Harness profiles: which file an entry builds on, and which layer wins. */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ConfigError,
  loadConfigs,
  loadRunConfig,
} from "../../src/kernel/config.js";
import { configContentHashes } from "../../src/kernel/config/hash.js";
import { harnessProfiles } from "../../src/kernel/config/harness-profiles.js";
import type { Finding } from "../../src/kernel/findings.js";
import type { HarnessConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

const PROFILE = `
acpx:
  agent: tool-a acp --config {config.settings}
  raw: true
  compact: true
  effort: { configId: level }
options:
  args: [--approve-all]
config:
  settings:
    format: yaml
    content:
      agents: { off: [reviewer] }
      cache: "{retention}"
`;

function repoWith(files: Record<string, string>): string {
  const root = makeTmp("harness-profiles-");
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, ".factory", rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

function harness(root: string, id: string): HarnessConfig | undefined {
  return loadConfigs(root).run.harnesses?.[id];
}

function findingsOf(root: string): readonly Finding[] {
  try {
    loadConfigs(root);
  } catch (error) {
    if (error instanceof ConfigError) return error.findings;
    throw error;
  }
  return [];
}

describe("harness profiles", () => {
  it("binds an alias's harness from its profile file alone", () => {
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "run.yaml":
        "aliases: { pm: { harness: other, model: m, fallbacks: [{ harness: tool-a, model: n }] } }\nharnesses: { other: { acpx: { agent: other } } }\n",
    });
    expect(harness(root, "tool-a")).toMatchObject({
      acpx: { agent: "tool-a acp --config {config.settings}", raw: true },
      options: { args: ["--approve-all"] },
      compaction: { enabled: true },
    });
  });

  it("lets the run config override, extend and remove any profile key", () => {
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "run.yaml": `
harnesses:
  tool-a:
    semaphore: seats
    acpx: { effort: null }
    options: { args: [--approve-reads] }
    config:
      settings:
        content: { agents: { off: [reviewer, auditor] }, memory: { backend: "off" } }
`,
    });
    const entry = harness(root, "tool-a");
    expect(entry?.acpx?.effort).toBeUndefined();
    expect(entry?.semaphore).toBe("seats");
    expect(entry?.options).toEqual({ args: ["--approve-reads"] });
    expect(entry?.config?.settings?.content).toEqual({
      agents: { off: ["reviewer", "auditor"] },
      cache: "{retention}",
      memory: { backend: "off" },
    });
  });

  it("drops a whole entry with null, profile included", () => {
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "base.yaml": "harnesses: { tool-a: { semaphore: seats } }\n",
      "run.yaml": "extends: base.yaml\nharnesses: { tool-a: null }\n",
    });
    expect(harness(root, "tool-a")).toBeUndefined();
  });

  it("joins the profile above the file that removed the harness", () => {
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "base.yaml": "harnesses: { tool-a: { semaphore: seats } }\n",
      "mid.yaml": "extends: base.yaml\nharnesses: { tool-a: null }\n",
      "run.yaml":
        "extends: mid.yaml\nharnesses: { tool-a: { compaction: { enabled: false, reason: slow } } }\n",
    });
    const entry = harness(root, "tool-a");
    expect(entry?.acpx?.agent).toBe("tool-a acp --config {config.settings}");
    expect(entry?.compaction?.enabled).toBe(false);
    expect(entry?.semaphore).toBeUndefined();
  });

  it("leaves an entry alone that binds its own agent", () => {
    const own = "acpx: { agent: my-tool, raw: true }";
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "run.yaml": `harnesses:\n  tool-a: { ${own} }\n  fast: { profile: tool-a, acpx: { agent: "my-tool --config {config.settings}" } }\n`,
    });
    expect(harness(root, "tool-a")?.acpx).toEqual({
      agent: "my-tool",
      raw: true,
    });
    expect(harness(root, "tool-a")?.config).toBeUndefined();
    expect(harness(root, "fast")?.acpx?.agent).toStartWith("my-tool ");
    expect(harness(root, "fast")?.config?.settings).toBeDefined();
  });

  it("names a profile explicitly, so two entries can share one", () => {
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "run.yaml":
        "harnesses:\n  fast: { profile: tool-a }\n  slow: { profile: tool-a, semaphore: slow }\n",
    });
    expect(harness(root, "fast")?.acpx?.agent).toBe(
      harness(root, "slow")?.acpx?.agent,
    );
    expect(harness(root, "slow")?.semaphore).toBe("slow");
  });

  it("refuses an explicit profile that no layer has", () => {
    const root = repoWith({
      "run.yaml": "harnesses: { fast: { profile: ../tool-a } }\n",
    });
    expect(findingsOf(root)).toContainEqual(
      expect.objectContaining({
        file: path.join(root, ".factory", "run.yaml"),
        key: "harnesses.fast.profile",
      }),
    );
  });

  it("blames the file that names a missing profile, not the one extending it", () => {
    const root = repoWith({
      "base.yaml": "harnesses: { fast: { profile: gone } }\n",
      "run.yaml": "extends: base.yaml\n",
    });
    expect(findingsOf(root)).toContainEqual(
      expect.objectContaining({
        file: path.join(root, ".factory", "base.yaml"),
        key: "harnesses.fast.profile",
      }),
    );
  });

  it("removes a key with null whether or not a lower layer has it", () => {
    const root = repoWith({
      "run.yaml":
        "harnesses: { fast: { acpx: { agent: fast }, options: { args: null } } }\n",
    });
    expect(harness(root, "fast")?.options).toEqual({});
  });

  it("refuses two entries that install different content at one path", () => {
    const file = (off: string) =>
      `{ acpx: { agent: x }, config: { lsp: { path: .tool/lsp.json, format: json, content: { off: ${off} } } } }`;
    const conflicting = repoWith({
      "run.yaml": `harnesses:\n  fast: ${file("a")}\n  slow: ${file("b")}\n`,
    });
    expect(findingsOf(conflicting)).toContainEqual(
      expect.objectContaining({ key: "harnesses.slow.config.lsp" }),
    );
    const same = repoWith({
      "run.yaml": `harnesses:\n  fast: ${file("a")}\n  slow: ${file("a")}\n`,
    });
    expect(harness(same, "slow")?.config?.lsp?.path).toBe(".tool/lsp.json");
  });

  it("warns about a profile file's own unknown key", () => {
    const root = repoWith({
      "harness/tool-a.yaml": "acpx: { agent: tool-a, typo: 1 }\n",
      "run.yaml": "aliases: { pm: { harness: tool-a, model: m } }\n",
    });
    const configs = loadConfigs(root);
    expect(configs.configWarnings).toEqual([
      expect.objectContaining({
        file: path.join(root, ".factory", "harness", "tool-a.yaml"),
        key: "acpx.typo",
        scope: "warning",
      }),
    ]);
  });

  it("merges the layers of one profile lowest first", () => {
    const low = makeTmp("profiles-low-");
    const high = makeTmp("profiles-high-");
    fs.writeFileSync(path.join(low, "tool-a.yaml"), PROFILE);
    fs.writeFileSync(
      path.join(high, "tool-a.yaml"),
      "acpx: { compact: null, answersDuringTools: true }\n",
    );
    const findings: Finding[] = [];
    const [profile] = harnessProfiles(
      { harnesses: { "tool-a": {} } },
      [],
      [low, high],
      findings,
    );
    expect(findings).toEqual([]);
    expect(profile?.data).toEqual({
      acpx: {
        agent: "tool-a acp --config {config.settings}",
        raw: true,
        effort: { configId: "level" },
        answersDuringTools: true,
      },
      options: { args: ["--approve-all"] },
      config: {
        settings: {
          format: "yaml",
          content: { agents: { off: ["reviewer"] }, cache: "{retention}" },
        },
      },
    });
  });

  it("reloads when a profile changes", () => {
    const root = repoWith({
      "harness/tool-a.yaml": PROFILE,
      "run.yaml": "aliases: { pm: { harness: tool-a, model: m } }\n",
    });
    const files = loadConfigs(root).files!;
    const before = configContentHashes(files);
    fs.appendFileSync(
      path.join(root, ".factory", "harness", "tool-a.yaml"),
      "semaphore: seats\n",
    );
    const after = configContentHashes(files);
    expect(after.run).not.toBe(before.run);
    expect(after.process).toBe(before.process);
  });

  it("reads one run file on its own with the profiles of its repository", () => {
    const root = repoWith({ "harness/tool-a.yaml": PROFILE });
    const file = path.join(root, "runs", "nightly", "run.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "harnesses: { fast: { profile: tool-a } }\n");
    expect(loadRunConfig(file).harnesses?.fast?.acpx?.raw).toBe(true);
  });
});

describe("harness config declarations", () => {
  const cases: [string, string, RegExp][] = [
    [
      "a token without a file",
      "acpx: { agent: 'tool-a {config.nope}' }",
      /\{config\.nope\}/,
    ],
    [
      "a rendered file nobody names",
      "acpx: { agent: tool-a }\nconfig: { lost: { format: yaml, content: {} } }",
      /"lost" reaches no harness/,
    ],
    [
      "a token for an installed file",
      "acpx: { agent: 'tool-a {config.x}' }\nconfig: { x: { path: a.yaml, format: yaml } }",
      /\{config\.x\}/,
    ],
    [
      "a path that leaves the cwd",
      "acpx: { agent: tool-a }\nconfig: { x: { path: a/../../b.yaml, format: yaml } }",
      /relative to the turn's cwd/,
    ],
    [
      "a drive path",
      "acpx: { agent: tool-a }\nconfig: { x: { path: 'C:b.yaml', format: yaml } }",
      /relative to the turn's cwd/,
    ],
    [
      "a pattern that does not parse",
      "acpx: { agent: tool-a, compact: true }\ncompaction: { verdict: { done: '(' } }",
      /not a valid regular expression/,
    ],
  ];
  for (const [name, entry, message] of cases) {
    it(`refuses ${name}`, () => {
      const root = repoWith({
        "run.yaml": `harnesses:\n  tool-a:\n${entry
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n")}\n`,
      });
      const findings = findingsOf(root);
      expect(findings.map((finding) => finding.message).join("\n")).toMatch(
        message,
      );
    });
  }
});
