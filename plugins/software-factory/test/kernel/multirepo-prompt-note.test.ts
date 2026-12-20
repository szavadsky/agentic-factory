import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { gitBackEndByName, loadConfigs } from "../../src/kernel/config.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import { multirepoNote } from "../../src/kernel/prompt-worktrees.js";
import { repoTaskWorktreePath } from "../../src/kernel/worktree.js";
import { task } from "./helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
  type Workspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, setupFlowRepo } from "./s2-helpers.js";

function cleanupWorkspace(workspace: Workspace): void {
  for (const repo of workspace.projects) cleanupFlowRepo(repo);
}

describe("multi-repo prompt note", () => {
  it("renders the multirepo cwd note beside the worktrees line, never on research or a git layout", async () => {
    const workspace = makeWorkspace(2, [
      { id: "readme", command: "test -f README.md" },
    ]);
    const git = setupFlowRepo();
    try {
      const runtime = await makeRepoSetRuntime(
        workspace.projects,
        workspace.goal,
      );
      const backend = gitBackEndByName("repo-xml")!;
      expect(fs.existsSync(backend.docPath)).toBe(true);
      const note = multirepoNote(runtime.configs.repo.gitBackEnd);
      expect(note).toContain(backend.name);
      expect(note).toContain(backend.docPath);

      const file = task("alpha");
      const worktrees = runtime.repoPaths.map((paths) =>
        repoTaskWorktreePath(runtime, file.slug, paths),
      );
      // A backend's own tree paths feed the worktrees line; the kernel's
      // path layout is only the fallback.
      const backendTree = runtime.repoPaths.map((paths, index) => ({
        repoRoot: paths.repoRoot,
        path: path.join(worktrees[0]!, `backend-tree-${index}`),
      }));
      const treeVars = promptVars(
        runtime,
        file,
        backendTree[0]!.path,
        [],
        1,
        runtime.configs.process.flows["implement-review"]!,
        undefined,
        "implement",
        backendTree,
      );
      for (const [index, entry] of backendTree.entries()) {
        expect(treeVars.worktrees).toContain(entry.path);
        expect(treeVars.worktrees).not.toContain(
          `\`${repoTaskWorktreePath(runtime, file.slug, runtime.repoPaths[index]!)}\``,
        );
      }

      const extra = {
        last_call: "false",
        max_rounds: "3",
        branch: "factory-alpha",
        integration_head: "0000000",
        conflicts: "none",
        gate_log_path: "none",
        pending_merges:
          "- repo demo: worktree /wt/demo, branch factory-alpha, merge head 0000000, conflicts: none",
        outcome_path: path.join(worktrees[0]!, "outcome.yaml"),
      };
      // Every task prompt that already carried the repo-worktrees partial, plus
      // the three kernel-raised turns that read the same worktree set.
      const roles = [
        ["implementer", "implement-review", "implement"],
        ["qa", "implement-review", "qa"],
        ["browser-qa", "computer-use", "browser"],
        ["reviewer", "implement-review", "review"],
        ["resolve", "implement-review", "resolve"],
        ["decider", "implement-review", "decide"],
        ["adjudicator", "implement-review", "adjudicate"],
      ] as const;
      for (const [prompt, flowName, step] of roles) {
        const flow = runtime.configs.process.flows[flowName]!;
        const vars = promptVars(
          runtime,
          file,
          worktrees[0]!,
          [],
          1,
          flow,
          undefined,
          step,
        );
        expect(vars.multirepo_note).toBe(note);
        const rendered = runtime.prompts.render(prompt, { ...vars, ...extra });
        const lines = rendered.split("\n");
        const worktreesAt = lines.findIndex((line) =>
          line.startsWith("- repo worktrees"),
        );
        const noteAt = lines.findIndex((line) => line.includes(note));
        expect(worktreesAt).toBeGreaterThanOrEqual(0);
        expect(noteAt).toBe(worktreesAt + 2);
        expect(lines[noteAt]).toBe(`- ${note}`);
        for (const worktree of worktrees)
          expect(lines[worktreesAt]).toContain(worktree);
      }

      // The architects and the PM have no worktrees line; their turn blocks
      // carry the note through the same variable, and the scout never does.
      const renders = new Map(
        dryRunPrompts(runtime.configs, workspace.projects[0]!.dir).map(
          (render) => [render.name, render.text],
        ),
      );
      for (const name of ["architect", "subarchitect", "pm"])
        expect(renders.get(name)).toContain(`- ${note}`);

      const scout = runtime.prompts.render("scout", {
        iteration: "1",
        intent_path: path.join(
          workspace.projects[0]!.dir,
          ".factory/artifacts/multi/intent.md",
        ),
        checkout: path.join(
          workspace.projects[0]!.dir,
          ".factory/worktrees/multi",
        ),
        code_map_path: "code-map.md",
        multirepo_note: note,
        outcome_path: path.join(worktrees[0]!, "outcome.yaml"),
      });
      expect(scout).not.toContain("multirepo checkout");

      // Spike, research and PoC turns deliver knowledge, not a cross-repo
      // change, so their prompts never carry the note.
      const research = [
        [
          task("spike-task", { kind: "spike", flow: "spike" }),
          ["implement", "review"],
        ],
        [
          task("fact", { kind: "spike", flow: "fact-find", nogit: true }),
          ["implement"],
        ],
        [
          task("poc", { kind: "spike", flow: "poc", nogit: true }),
          ["implement", "review"],
        ],
        [
          task("analysis", {
            kind: "development",
            flow: "analysis",
            nogit: true,
          }),
          ["implement", "review", "resolve"],
        ],
      ] as const;
      for (const [researchTask, steps] of research) {
        const flow = runtime.configs.process.flows[researchTask.flow]!;
        for (const step of steps) {
          const flowStep = flow.steps.find(
            (candidate) => candidate.id === step,
          )!;
          const vars = promptVars(
            runtime,
            researchTask,
            worktrees[0]!,
            [],
            1,
            flow,
            undefined,
            step,
          );
          expect(vars.multirepo_note).toBe("");
          const rendered = runtime.prompts.render(flowStep.prompt!, {
            ...vars,
            ...extra,
          });
          expect(rendered).not.toContain("multirepo checkout");
        }
      }

      // Under `git` every prompt stays quiet: the dry-run covers the
      // architect, subarchitect, PM and role prompts, and the same task roles
      // render directly with the empty note.
      const gitConfigs = loadConfigs(git.repo.dir);
      for (const render of dryRunPrompts(gitConfigs, git.repo.dir))
        expect(render.text).not.toContain("multirepo checkout");
      const gitRuntime = await makeRepoSetRuntime([git.repo], git.goal);
      const gitWorktree = repoTaskWorktreePath(
        gitRuntime,
        file.slug,
        gitRuntime.repoPaths[0]!,
      );
      for (const [prompt, flowName, step] of roles) {
        const flow = gitRuntime.configs.process.flows[flowName]!;
        const vars = promptVars(
          gitRuntime,
          file,
          gitWorktree,
          [],
          1,
          flow,
          undefined,
          step,
        );
        expect(vars.multirepo_note).toBe("");
        const rendered = gitRuntime.prompts.render(prompt, {
          ...vars,
          ...extra,
          outcome_path: path.join(gitWorktree, "outcome.yaml"),
        });
        expect(rendered).not.toContain("multirepo checkout");
      }
      const gitScout = gitRuntime.prompts.render("scout", {
        iteration: "1",
        intent_path: path.join(
          git.repo.dir,
          ".factory/artifacts/demo/intent.md",
        ),
        checkout: path.join(git.repo.dir, ".factory/worktrees/demo"),
        code_map_path: "code-map.md",
        multirepo_note: note,
        outcome_path: path.join(gitWorktree, "outcome.yaml"),
      });
      expect(gitScout).not.toContain("multirepo checkout");
    } finally {
      cleanupWorkspace(workspace);
      cleanupFlowRepo(git.repo);
    }
  }, 60_000);
});
