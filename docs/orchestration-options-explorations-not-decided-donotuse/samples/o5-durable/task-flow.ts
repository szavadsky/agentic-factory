/**
 * Option O5: the task flow as durable workflow code (Temporal/Restate/DBOS
 * style). The flow is plain async code; every kernel action or agent turn goes
 * through `run.step(name, fn)`, which journals the result. A relaunch replays
 * the same code against the journal: recorded steps return their recorded
 * results, and execution continues live after the last one.
 *
 * This file contains a minimal in-memory journal so the replay rules can be run.
 */

export type Entry = { name: string; result: unknown };

export class NonDeterminism extends Error {}

export class Run {
  private cursor = 0;
  constructor(
    readonly journal: Entry[],
    private readonly live: (name: string) => Promise<unknown>,
  ) {}

  /** Replays the recorded result at this position, or runs live and records it. */
  async step<T>(name: string): Promise<T> {
    const recorded = this.journal[this.cursor];
    if (recorded) {
      if (recorded.name !== name)
        throw new NonDeterminism(`replay expected "${recorded.name}" at ${this.cursor}, code asked for "${name}"`);
      this.cursor++;
      return recorded.result as T;
    }
    const result = await this.live(name);
    this.journal.push({ name, result });
    this.cursor++;
    return result as T;
  }
}

type Verdict = "approve" | "changes" | "reject";
interface Turn {
  status: "done" | "blocked" | "failed";
  verdict?: Verdict;
}
export interface FlowConfig {
  steps: { id: string; acceptance?: boolean; requests?: number }[];
  /** Where author rework restarts; default: first step. */
  fixTarget?: string;
  gateFixes: number;
}

/** The whole task flow: sync, turn, commit, checks, acceptance, merge. */
export async function taskFlow(run: Run, flow: FlowConfig): Promise<string> {
  const used: Record<string, number> = {};
  let from = 0;
  for (let round = 1; ; round++) {
    let rework = false;
    for (let i = from; i < flow.steps.length && !rework; i++) {
      const step = flow.steps[i]!;
      await run.step(`${step.id}#${round}:sync`);
      const turn = await run.step<Turn>(`${step.id}#${round}:turn`);
      await run.step(`${step.id}#${round}:commit`);
      if (turn.status !== "done") return `parked:${turn.status}`;
      if (!step.acceptance) {
        for (let fix = 0; ; fix++) {
          if ((await run.step<string>(`${step.id}#${round}:checks#${fix}`)) === "green") break;
          if (fix >= flow.gateFixes) return "decide:gates";
          await run.step(`${step.id}#${round}:fix#${fix}`);
          await run.step(`${step.id}#${round}:commit#${fix}`);
        }
        continue;
      }
      if (turn.verdict === "approve") continue;
      used[step.id] = (used[step.id] ?? 0) + 1;
      if (used[step.id]! > (step.requests ?? 2)) return turn.verdict === "reject" ? "parked:review-rejected" : "decide:invalid-last-call";
      from = flow.fixTarget ? flow.steps.findIndex((s) => s.id === flow.fixTarget) : 0;
      rework = true;
    }
    if (!rework) {
      const merged = await run.step<string>(`merge#${round}`);
      return merged === "ok" ? "merged" : "decide:merge";
    }
  }
}
