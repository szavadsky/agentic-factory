import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess } from "../../core/proc.js";
import { logger } from "../../core/logger.js";
import { hostOs, type SandboxCommand } from "../../core/os/index.js";
import { installLspConfig } from "./lsp.js";
import type { ModelRef } from "../types.js";
import { writeOmpOverlay } from "./overlay.js";
import { OmpRpc } from "./rpc.js";
import {
  DEFAULT_READY_TIMEOUT_MS,
  type OmpDirs,
  type OmpHarnessOptions,
  type OmpTurnOpaque,
  selectorOf,
} from "./types.js";
import type { CacheTtl } from "../types.js";

export type { OmpDirs } from "./types.js";

/** Process/filesystem plumbing shared by `turn` and `compact`. */
export class OmpRuntime {
  readonly binary: string;
  readonly sessionDir: string;
  readonly subagentModel?: string;
  readonly options?: Record<string, unknown>;
  readonly sandbox?: SandboxCommand;
  readonly recordsRoot?: string;
  readonly readyTimeoutMs: number;
  readonly retention: CacheTtl;
  /** Harness-agnostic artifact LSP config; when set, each turn installs its omp form into the turn cwd and drops `--no-lsp`. */
  readonly lspConfig?: string;
  private modelsCache?: Promise<any[]>;
  private steerCache?: Promise<boolean>;

  constructor(opts: OmpHarnessOptions) {
    this.binary = opts.binary ?? Bun.which("omp") ?? "omp";
    this.sessionDir = path.resolve(opts.sessionDir);
    this.subagentModel = selectorOf(opts.subagentModel);
    this.options = opts.options;
    this.sandbox = opts.sandbox;
    this.recordsRoot = opts.recordsRoot;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.retention = opts.retention;
    this.lspConfig = opts.lspConfig;
  }

  /** Derives the per-turn sandbox profile with `~/.omp` and any turn rw binds. */
  sandboxFor(
    cwd: string,
    outcomeDir = "",
    extraRw: readonly string[] = [],
    records?: { root: string; grant: boolean },
  ): SandboxCommand | undefined {
    if (!this.sandbox) return undefined;
    const stateDirs = hostOs().ensureSandboxDirs([
      path.join(os.homedir(), ".omp"),
    ]);
    return hostOs().turnSandbox(this.sandbox, {
      cwd,
      outcomeDir,
      sessionDir: this.sessionDir,
      extraRw: [...extraRw, ...stateDirs],
      records: records ?? { root: this.recordsRoot ?? "", grant: false },
    });
  }

  models(): Promise<any[]> {
    if (!this.modelsCache) {
      const catalog = async (): Promise<any[]> => {
        const result = await runProcess({
          cmd: [this.binary, "models", "--json"],
          cwd: process.cwd(),
          sandbox: this.sandboxFor(process.cwd()),
          timeoutSec: 120,
          maxOutputBytes: 4 * 1024 * 1024,
        });
        if (result.code !== 0 || result.cleanupUnresolved) {
          const why = result.timedOut ? "timed out" : `exit ${result.code}`;
          throw new Error(
            `omp models --json failed (${why}): ${result.stderr.slice(0, 500)}${result.cleanupUnresolved ? `; ${result.cleanupUnresolved}` : ""}`,
          );
        }
        const parsed = JSON.parse(result.stdout);
        return Array.isArray(parsed.models) ? parsed.models : [];
      };
      this.modelsCache = (async () => {
        try {
          return await catalog();
        } catch (err) {
          // A saturated host stretches this ~20s catalog past its timeout;
          // one retry keeps host noise from refusing the launch.
          logger.warn(
            `[factory] omp models probe failed, retrying once: ${err instanceof Error ? err.message : String(err)}`,
          );
          return await catalog();
        }
      })();
      this.modelsCache.catch(() => {
        this.modelsCache = undefined;
      });
    }
    return this.modelsCache;
  }

  /**
   * Whether this binary carries the subagent RPC surface (`get_subagents`,
   * `steer_subagent`). The adapter's only verified firmware is 18.22; an older
   * or unreadable binary under-advertises, so the boundary keeps the written
   * report instead of steering onto a command it may not have.
   */
  supportsSteering(): Promise<boolean> {
    if (!this.steerCache) {
      this.steerCache = (async () => {
        const result = await runProcess({
          cmd: [this.binary, "--version"],
          cwd: process.cwd(),
          sandbox: this.sandboxFor(process.cwd()),
          timeoutSec: 10,
          maxOutputBytes: 64 * 1024,
        }).catch(() => undefined);
        if (result?.cleanupUnresolved) {
          throw new Error(
            `omp --version cleanup unresolved: ${result.cleanupUnresolved}`,
          );
        }
        const version =
          result?.code === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null;
        if (!version) return false;
        const major = Number(version[1]);
        const minor = Number(version[2]);
        return major > 18 || (major === 18 && minor >= 22);
      })();
      this.steerCache.catch(() => {
        this.steerCache = undefined;
      });
    }
    return this.steerCache;
  }

  dirs(): OmpDirs {
    const base = path.join(this.sessionDir, "omp");
    const sessions = path.join(base, "sessions");
    const prompts = path.join(base, "prompts");
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(prompts, { recursive: true });
    return { base, sessions, prompts };
  }

  overlay(opaque?: OmpTurnOpaque): Promise<string> {
    return writeOmpOverlay(
      {
        subagentModel: selectorOf(opaque?.subagentModel) ?? this.subagentModel,
        retention: this.retention,
        options: { ...this.options, ...opaque?.overlayExtra },
      },
      this.dirs().base,
    );
  }

  /**
   * One content-addressed extension package holding this launch's transient
   * agent definitions. Reusing the hash keeps a resumed launch's definitions
   * at the same path; the package lives with the sessions, never in a worktree.
   */
  agentsDir(agents: readonly { name: string; markdown: string }[]): string {
    for (const agent of agents) {
      if (!/^[a-zA-Z0-9_-]+$/.test(agent.name)) {
        throw new Error(`invalid omp agent name "${agent.name}"`);
      }
    }
    const hash = createHash("sha1")
      .update(JSON.stringify(agents))
      .digest("hex")
      .slice(0, 12);
    const root = path.join(this.dirs().base, `agents-${hash}`);
    const dir = path.join(root, "agents");
    fs.mkdirSync(dir, { recursive: true });
    for (const agent of agents) {
      fs.writeFileSync(
        path.join(dir, `${agent.name}.md`),
        agent.markdown,
        "utf8",
      );
    }
    return root;
  }

  async launch(
    model: ModelRef,
    cwd: string,
    overlayPath: string,
    sessionsDir: string,
    resumeId: string | undefined,
    extraArgs: string[],
    sandbox?: SandboxCommand,
  ): Promise<OmpRpc> {
    if (this.lspConfig) await installLspConfig(cwd, this.lspConfig);
    const args = [
      "--mode",
      "rpc",
      "--no-ui",
      ...(this.lspConfig ? [] : ["--no-lsp"]),
      "--model",
      model.id,
      "--cwd",
      cwd,
      "--session-dir",
      sessionsDir,
      "--config",
      overlayPath,
      ...extraArgs,
    ];
    if (model.effort) args.push("--thinking", model.effort);
    if (resumeId) args.push("--resume", resumeId);
    return OmpRpc.launch(
      {
        binary: this.binary,
        args,
        cwd,
        sandbox,
      },
      this.readyTimeoutMs,
    );
  }
}

/** Maps a `get_state` payload to the model the session actually ran. */
export function actualModel(state: any, requested: ModelRef): ModelRef {
  const resolved = state?.model;
  if (resolved?.provider && resolved?.id) {
    return {
      id: `${resolved.provider}/${resolved.id}`,
      effort:
        typeof state?.thinkingLevel === "string"
          ? state.thinkingLevel
          : undefined,
    };
  }
  return requested;
}
