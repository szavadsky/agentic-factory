/** The step's mechanical commit and its park cause. */
import { commitAll } from "../core/git/commit.js";
import { makeCause } from "./cause.js";
import { commitEdits, scriptMeta } from "./record.js";
import type { Cause, KernelRuntime, RecordEnd } from "./types.js";
import { headSha, headTreePair, taskTreeTuple } from "./worktree.js";

/**
 * The recorded head and tree. A one-repo project reads the tree with the SHA
 * the commit already returned; a multi-repo project keeps the per-repo tuple.
 */
async function stepHeadTree(
  runtime: KernelRuntime,
  slug: string,
  cwd: string,
  knownHead: string | null,
): Promise<{ head: string; tree: string }> {
  if ((runtime.repoPaths?.length ?? 0) > 1) {
    return {
      head: await headSha(cwd),
      tree: await taskTreeTuple(runtime, slug, cwd),
    };
  }
  return headTreePair(cwd, knownHead ?? undefined);
}

/**
 * Mechanical commit, recorded with its tree for no-progress history. The
 * record opens before the commit so its timestamps stamp the run itself, and
 * carries the diff stats as the turn's work.
 */
export async function commitStep(
  runtime: KernelRuntime,
  meta: { iteration: number; slug: string; round: number },
  cwd: string,
  message: string,
): Promise<RecordEnd> {
  const turn = await runtime.store.startRecord(
    scriptMeta(meta.iteration, "commit", meta),
  );
  const started = Date.parse(turn.meta.startedAt);
  const sha = await commitAll(runtime.repo, cwd, message);
  const { head: commit, tree } = await stepHeadTree(
    runtime,
    meta.slug,
    cwd,
    sha,
  );
  const edits = await commitEdits(cwd, sha);
  const wallMs = Number.isFinite(started)
    ? Math.max(0, Date.now() - started)
    : 0;
  await turn.finish({ ok: true, commit, tree, edits, wallMs });
  return { commit, tree, edits };
}

export function parkCause(
  status: "blocked" | "failed" | "upscope",
  summary: string | undefined,
): Cause {
  return makeCause(status, summary ?? "no summary");
}
