/** Harness config files as opaque data: where they land, what they say, what the harness is told. */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { git } from "../../src/core/git/exec.js";
import {
  expandConfigPaths,
  fillTemplate,
  LocalConfig,
} from "../../src/harness/local-config.js";
import {
  installInCwd,
  removeInstalled,
} from "../../src/harness/local-config-install.js";
import type { HarnessConfigFile } from "../../src/harness/local-config-types.js";
import { linkDir } from "../helpers/dir-link.js";
import { makeTmp } from "../helpers/tmp.js";

const SERVERS = {
  servers: {
    artifacts: {
      command: "bun",
      args: ["serve.ts", "--stdio"],
      fileTypes: [".yaml"],
      settings: { store: false },
    },
    tasks: { command: "bun", args: [], fileTypes: [".md"] },
  },
};

const LSP_FILE: HarnessConfigFile = {
  path: ".tool/lsp.json",
  format: "json",
  content: { servers: { builtin: { disabled: true } } },
  lsp: {
    at: "servers",
    server: {
      command: ["{command}", "{args}"],
      extensions: "{fileTypes}",
      settings: "{settings}",
      roots: ["."],
    },
  },
};

function localConfig(
  stateRoot: string,
  files: Record<string, HarnessConfigFile>,
  lspConfig?: string,
): LocalConfig {
  return new LocalConfig({ files, retention: "short", stateRoot, lspConfig });
}

async function repo(): Promise<string> {
  const cwd = makeTmp("local-config-repo-");
  await git(cwd, ["init", "-q"]);
  return cwd;
}

/** A worktree beside `main`, as the factory creates them for its tasks. */
async function linkedWorktree(main: string): Promise<string> {
  const worktree = path.join(makeTmp("local-config-worktree-"), "wt");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  await git(main, [...identity, "commit", "-q", "--allow-empty", "-m", "init"]);
  await git(main, ["worktree", "add", "-q", "--detach", worktree]);
  return worktree;
}

function artifactLsp(): string {
  const file = path.join(makeTmp("local-config-lsp-"), "lsp.json");
  fs.writeFileSync(file, JSON.stringify(SERVERS));
  return file;
}

describe("rendered harness config", () => {
  it("writes opaque content once per content and names the same path on every launch", async () => {
    const stateRoot = makeTmp("local config state-");
    const files: Record<string, HarnessConfigFile> = {
      settings: {
        format: "yaml",
        content: {
          cache: "{retention}",
          note: "keep {tool} and {cwd}",
          nested: { list: [1, "{retention}"], off: false },
        },
      },
    };
    const first = await localConfig(stateRoot, files).write(stateRoot);
    const again = await localConfig(stateRoot, files).write(stateRoot);
    expect(again).toEqual(first);
    const file = first.settings!;
    expect(path.isAbsolute(file)).toBe(true);
    expect(path.relative(stateRoot, file).startsWith("..")).toBe(false);
    expect(YAML.parse(fs.readFileSync(file, "utf8"))).toEqual({
      cache: "short",
      note: "keep {tool} and {cwd}",
      nested: { list: [1, "short"], off: false },
    });

    const changed = await localConfig(stateRoot, {
      settings: { format: "yaml", content: { cache: "none" } },
    }).write(stateRoot);
    expect(changed.settings).not.toBe(file);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("restores a rendered file someone changed", async () => {
    const stateRoot = makeTmp("local-config-state-");
    const config = localConfig(stateRoot, {
      settings: { format: "json", content: { a: 1 } },
    });
    const { settings } = await config.write(stateRoot);
    fs.writeFileSync(settings!, "{}");
    await config.write(stateRoot);
    expect(JSON.parse(fs.readFileSync(settings!, "utf8"))).toEqual({ a: 1 });
  });

  it("adds the artifact servers to a rendered file and leaves them out while LSP is off", async () => {
    const stateRoot = makeTmp("local-config-state-");
    const files: Record<string, HarnessConfigFile> = {
      settings: {
        format: "json",
        content: { a: 1 },
        lsp: { at: "lsp.servers", server: { run: "{command}" } },
      },
    };
    const on = await localConfig(stateRoot, files, artifactLsp()).write(
      stateRoot,
    );
    expect(JSON.parse(fs.readFileSync(on.settings!, "utf8"))).toEqual({
      a: 1,
      lsp: { servers: { artifacts: { run: "bun" }, tasks: { run: "bun" } } },
    });
    const off = await localConfig(stateRoot, files).write(stateRoot);
    expect(JSON.parse(fs.readFileSync(off.settings!, "utf8"))).toEqual({
      a: 1,
    });
  });
});

describe("installed harness config", () => {
  it("maps the artifact servers into the harness's dialect and keeps git clean", async () => {
    const cwd = await repo();
    const paths = await localConfig(
      cwd,
      { lsp: LSP_FILE },
      artifactLsp(),
    ).write(cwd);
    expect(paths).toEqual({});
    expect(
      JSON.parse(fs.readFileSync(path.join(cwd, ".tool", "lsp.json"), "utf8")),
    ).toEqual({
      servers: {
        builtin: { disabled: true },
        artifacts: {
          command: ["bun", "serve.ts", "--stdio"],
          extensions: [".yaml"],
          settings: { store: false },
          roots: ["."],
        },
        tasks: { command: ["bun"], extensions: [".md"], roots: ["."] },
      },
    });
    expect(
      (await git(cwd, ["status", "--porcelain", "--", ".tool"])).stdout,
    ).toBe("");
  });

  it("ignores the file once, whoever ends the exclude list without a newline", async () => {
    const cwd = await repo();
    const exclude = path.join(cwd, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.writeFileSync(exclude, "mine");
    const config = localConfig(cwd, { lsp: LSP_FILE }, artifactLsp());
    await config.write(cwd);
    await config.write(cwd);
    expect(fs.readFileSync(exclude, "utf8")).toBe("mine\n.tool/lsp.json\n");
  });

  it("never overwrites tracked content", async () => {
    const cwd = await repo();
    const target = path.join(cwd, ".tool", "lsp.json");
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, "mine");
    await git(cwd, ["add", ".tool/lsp.json"]);
    await expect(
      localConfig(cwd, { lsp: LSP_FILE }, artifactLsp()).write(cwd),
    ).rejects.toThrow(/is tracked/);
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
  });

  it("never overwrites a file the user left untracked", async () => {
    const cwd = await repo();
    const target = path.join(cwd, ".tool", "lsp.json");
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, "mine");
    await expect(
      localConfig(cwd, { lsp: LSP_FILE }, artifactLsp()).write(cwd),
    ).rejects.toThrow(/is not the factory's/);
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
    expect(
      (await git(cwd, ["status", "--porcelain", "--", ".tool"])).stdout,
    ).toContain(".tool");
  });

  it("replaces its own file and removes it once LSP is off", async () => {
    const cwd = await repo();
    const target = path.join(cwd, ".tool", "lsp.json");
    const earlier = { ...LSP_FILE, content: { launch: "earlier" } };
    await localConfig(cwd, { lsp: earlier }, artifactLsp()).write(cwd);
    expect(fs.readFileSync(target, "utf8")).toContain("earlier");
    await localConfig(cwd, { lsp: LSP_FILE }, artifactLsp()).write(cwd);
    expect(fs.readFileSync(target, "utf8")).not.toContain("earlier");
    const installed = fs.readFileSync(target, "utf8");
    await localConfig(cwd, { lsp: LSP_FILE }).write(cwd);
    expect(fs.existsSync(target)).toBe(false);
    // What the user puts there afterwards is theirs, even an earlier content.
    fs.writeFileSync(target, installed);
    await localConfig(cwd, { lsp: LSP_FILE }).write(cwd);
    expect(fs.readFileSync(target, "utf8")).toBe(installed);
  });

  it("forgets a file once it is no longer what the factory installed", async () => {
    const cwd = await repo();
    const stateRoot = makeTmp("local-config-state-");
    const target = path.join(cwd, "tool.yaml");
    await installInCwd(stateRoot, cwd, "tool.yaml", "launch: a\n");
    await installInCwd(stateRoot, cwd, "tool.yaml", "launch: b\n");
    // The user's own earlier content is not the factory's any more.
    fs.writeFileSync(target, "launch: a\n");
    await removeInstalled(stateRoot, cwd, "tool.yaml");
    expect(fs.readFileSync(target, "utf8")).toBe("launch: a\n");
    // Nor is a file gone before removal then recreated with that content.
    fs.writeFileSync(target, "launch: b\n");
    await installInCwd(stateRoot, cwd, "tool.yaml", "launch: b\n");
    removeFileSync(target);
    await removeInstalled(stateRoot, cwd, "tool.yaml");
    fs.writeFileSync(target, "launch: b\n");
    await removeInstalled(stateRoot, cwd, "tool.yaml");
    expect(fs.readFileSync(target, "utf8")).toBe("launch: b\n");
  });

  it("leaves a user's file alone although another worktree has the factory's", async () => {
    const main = await repo();
    const worktree = await linkedWorktree(main);
    await localConfig(main, { lsp: LSP_FILE }, artifactLsp()).write(worktree);
    const target = path.join(main, ".tool", "lsp.json");
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, "mine");
    await localConfig(main, { lsp: LSP_FILE }).write(main);
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
    await expect(
      localConfig(main, { lsp: LSP_FILE }, artifactLsp()).write(main),
    ).rejects.toThrow(/is not the factory's/);
    await git(main, ["worktree", "remove", "--force", worktree]);
  });

  it("takes over what an earlier release installed in a worktree", async () => {
    const main = await repo();
    const worktree = await linkedWorktree(main);
    const exclude = path.join(main, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, ".tool/lsp.json\n");
    const target = path.join(worktree, ".tool", "lsp.json");
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, "earlier release");
    await localConfig(main, { lsp: LSP_FILE }, artifactLsp()).write(worktree);
    expect(fs.readFileSync(target, "utf8")).toContain("artifacts");
    await git(main, ["worktree", "remove", "--force", worktree]);
  });

  it("ignores exactly the installed file, also below the checkout's root", async () => {
    const root = await repo();
    const cwd = path.join(root, "app[1]");
    fs.mkdirSync(path.join(cwd, "deep"), { recursive: true });
    const settings = {
      settings: { path: "tool.yaml", format: "yaml", content: { a: 1 } },
    } as const;
    await localConfig(root, settings).write(root);
    await localConfig(cwd, settings).write(cwd);
    fs.writeFileSync(path.join(cwd, "deep", "tool.yaml"), "mine");
    expect(
      (await git(root, ["status", "--porcelain", "-uall"])).stdout,
    ).toMatch(/^\?\? "?app\[1\]\/deep\/tool\.yaml"?\s*$/m);
    expect(
      (await git(root, ["status", "--porcelain", "-uall"])).stdout,
    ).not.toMatch(/app\[1\]\/tool\.yaml|^\?\? tool\.yaml/m);
  });

  it("installs nothing for a probe or while LSP is off", async () => {
    const cwd = await repo();
    await localConfig(cwd, { lsp: LSP_FILE }, artifactLsp()).write(cwd, {
      probe: true,
    });
    await localConfig(cwd, { lsp: LSP_FILE }).write(cwd);
    expect(fs.existsSync(path.join(cwd, ".tool"))).toBe(false);
  });

  it("installs outside a git checkout too", async () => {
    const cwd = makeTmp("local-config-plain-");
    await localConfig(cwd, {
      settings: { path: "tool.yaml", format: "yaml", content: { a: 1 } },
    }).write(cwd);
    expect(fs.readFileSync(path.join(cwd, "tool.yaml"), "utf8")).toBe("a: 1\n");
  });

  it("refuses a malformed artifact config instead of running half-configured", async () => {
    const cwd = await repo();
    const broken = path.join(cwd, "broken.json");
    fs.writeFileSync(broken, JSON.stringify({ servers: { x: { args: [] } } }));
    await expect(
      localConfig(cwd, { lsp: LSP_FILE }, broken).write(cwd),
    ).rejects.toThrow(/"x" is malformed/);
  });

  it("never follows a linked directory out of the checkout", async () => {
    const cwd = await repo();
    const shared = makeTmp("local-config-shared-");
    linkDir(shared, path.join(cwd, ".tool"));
    await expect(
      localConfig(cwd, { lsp: LSP_FILE }, artifactLsp()).write(cwd),
    ).rejects.toThrow(/leads outside/);
    expect(fs.existsSync(path.join(shared, "lsp.json"))).toBe(false);
  });
});

describe("placeholders", () => {
  it("splices lists, drops absent values and leaves unknown names alone", () => {
    const values = { list: ["a", "b"], one: "1", none: undefined };
    expect(
      fillTemplate(
        {
          all: ["x", "{list}", "{none}", "{one}-{other}"],
          keep: "{list}",
          gone: "{none}",
          raw: "{other}",
          deep: [["{list}"]],
        },
        values,
      ),
    ).toEqual({
      all: ["x", "a", "b", "1-{other}"],
      keep: ["a", "b"],
      raw: "{other}",
      deep: [["a", "b"]],
    });
  });

  it("names every config path in a text and refuses an undeclared one", () => {
    expect(
      expandConfigPaths("--a {config.one} --b={config.two-x}", {
        one: "/s p/1",
        "two-x": "C:\\u\\2",
      }),
    ).toBe("--a /s p/1 --b=C:\\u\\2");
    expect(() => expandConfigPaths("{config.nope}", {})).toThrow(/"nope"/);
    expect(expandConfigPaths("plain {cwd}", undefined)).toBe("plain {cwd}");
  });
});
