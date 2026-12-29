import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";

const PKG = path.resolve(import.meta.dir, "../..");
const GATE = path.join(PKG, "scripts", "real-names-gate.ts");

function runGate(args: string[]): { status: number; out: string } {
  const r = spawnSync("bun", [GATE, ...args], { encoding: "utf8" });
  return { status: r.status ?? 1, out: `${r.stdout}\n${r.stderr}` };
}

/** A minimal package tree the gate can scan. */
function makeFixture(target: string, files: Record<string, string>): void {
  const root = path.join(target);
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config", "real-names.json"),
    JSON.stringify({
      harnesses: ["realharness"],
      models: ["realmodel"],
      providers: [],
      subscriptions: [],
    }),
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

/** Rewrites one fixture file, then runs the gate over the tree. */
function gateAfterWrite(
  dir: string,
  rel: string,
  content: string,
): { status: number; out: string } {
  fs.writeFileSync(path.join(dir, rel), content);
  return runGate([dir]);
}

describe("real-names gate", () => {
  it("passes on fake names and fails on a real one in src or test", () => {
    const dir = makeTmp("real-names-gate-");
    try {
      makeFixture(dir, {
        "src/fake.ts": 'export const H = "fakehost/fakemodel";\n',
        "test/fake.test.ts": 'it("x", () => { expect(1).toBe(1); });\n',
      });
      expect(runGate([dir]).status).toBe(0);

      const inSrc = gateAfterWrite(
        dir,
        "src/fake.ts",
        'export const H = "fakehost/fakemodel"; // realharness\n',
      );
      expect(inSrc.status).toBe(1);
      expect(inSrc.out).toContain("src/fake.ts:1");

      gateAfterWrite(
        dir,
        "src/fake.ts",
        'export const H = "fakehost/fakemodel";\n',
      );
      const inTest = gateAfterWrite(
        dir,
        "test/fake.test.ts",
        'it("x", () => { expect(1).toBe(1); }); // realmodel\n',
      );
      expect(inTest.status).toBe(1);
      expect(inTest.out).toContain("test/fake.test.ts:1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scans .tsx sources under src and test", () => {
    const dir = makeTmp("real-names-gate-");
    try {
      makeFixture(dir, {
        "src/Widget.tsx": "export const Widget = () => <div>fake</div>;\n",
        "test/Widget.test.tsx": 'it("x", () => { expect(1).toBe(1); });\n',
      });
      expect(runGate([dir]).status).toBe(0);

      const inSrc = gateAfterWrite(
        dir,
        "src/Widget.tsx",
        "export const Widget = () => <div>realharness</div>;\n",
      );
      expect(inSrc.status).toBe(1);
      expect(inSrc.out).toContain("src/Widget.tsx:1");

      gateAfterWrite(
        dir,
        "src/Widget.tsx",
        "export const Widget = () => <div>fake</div>;\n",
      );
      const inTest = gateAfterWrite(
        dir,
        "test/Widget.test.tsx",
        'it("x", () => { expect(1).toBe(1); }); // realmodel\n',
      );
      expect(inTest.status).toBe(1);
      expect(inTest.out).toContain("test/Widget.test.tsx:1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("real-names gate exemptions", () => {
  it("excludes the name list itself", () => {
    const dir = makeTmp("real-names-gate-");
    try {
      makeFixture(dir, {
        "src/ok.ts": 'export const X = "fake-model";\n',
      });
      expect(runGate([dir]).status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("real-names gate name list", () => {
  it("empty name list is a gate failure, never a silent pass", () => {
    const dir = makeTmp("real-names-gate-");
    try {
      fs.mkdirSync(path.join(dir, "config"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "config", "real-names.json"),
        JSON.stringify({
          harnesses: [],
          models: [],
          providers: [],
          subscriptions: [],
        }),
      );
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      expect(runGate([dir]).status).not.toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("real-names gate self-improve plugin", () => {
  /** A package dir with the sibling self-improve plugin the gate also scans. */
  function pluginFixture(plugin: Record<string, string>): string {
    const root = makeTmp("real-names-plugin-");
    const pkg = path.join(root, "software-factory");
    makeFixture(pkg, {});
    for (const [rel, content] of Object.entries(plugin)) {
      const full = path.join(root, "self-improve", rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return pkg;
  }

  const SKILL = "skills/run-self-improve/SKILL.md";

  it("allows names and operator paths inside the skill's fences and harness names in prose", () => {
    const pkg = pluginFixture({
      "config/process.yaml": "flows: {}\n",
      "prompts/top/initial/assess-run.md": "Assess the run.\n",
      [SKILL]:
        "Works with realharness.\n```bash\ncd /home/me # realmodel\n```\n",
    });
    expect(runGate([pkg]).status).toBe(0);
  });

  it("flags a model name in a prompt, the process config or skill prose", () => {
    for (const [rel, content] of [
      ["prompts/top/initial/assess-run.md", "Ask realmodel to assess.\n"],
      ["config/process.yaml", "model: realmodel\n"],
      [SKILL, "Use realmodel here.\n"],
    ] as const) {
      const run = runGate([pluginFixture({ [rel]: content })]);
      expect(run.status, rel).toBe(1);
      expect(run.out).toContain(`${rel}:1`);
    }
  });

  it("flags an operator path in skill prose", () => {
    const run = runGate([
      pluginFixture({ [SKILL]: "Edit ~/.local/share/x first.\n" }),
    ]);
    expect(run.status).toBe(1);
    expect(run.out).toContain(`${SKILL}:1`);
  });

  it("does not scan the run-config example tables", () => {
    const pkg = pluginFixture({
      "skills/run-self-improve/run-config-example.md": "realmodel\n",
    });
    expect(runGate([pkg]).status).toBe(0);
  });
});

describe("real-names gate kernel config", () => {
  it("flags a harness name in shipped config json and passes once it is gone", () => {
    const dir = makeTmp("real-names-gate-");
    try {
      makeFixture(dir, {
        "src/ok.ts": 'export const X = "fake";\n',
      });
      expect(runGate([dir]).status).toBe(0);

      const flagged = gateAfterWrite(
        dir,
        "config/shipped.json",
        `${JSON.stringify({ realharness: ["~/.realharness"] })}\n`,
      );
      expect(flagged.status).toBe(1);
      expect(flagged.out).toContain("config/shipped.json:1");

      fs.rmSync(path.join(dir, "config/shipped.json"));
      expect(runGate([dir]).status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
