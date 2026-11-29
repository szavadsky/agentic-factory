import path from "node:path";
import { AsyncMutex, KeyedMutex } from "../mutex.js";

interface RepoOptions {
  mainRoot: string;
  worktreeRoot: string;
  identity?: {
    name: string;
    email: string;
  };
}

/**
 * One Repo instance per main repository.
 *
 * Lock order (outermost to innermost): `integrationExclusive` →
 * `checkoutQueues` → `repo.writeLock`. Never take an outer lock while holding
 * an inner one.
 *
 * Git writes MUST go through `writeLock`, a non-reentrant AsyncMutex. Hold it
 * per command/commit only, except the landing section
 * (kernel/integrate/merge.ts `refMoveAndSync`, used by landing, rollback and
 * recovery), which holds it across the ref move + checkout reset/clean. Do not perform store/record
 * writes inside any `writeLock` section; startup writers
 * (`prepareIntegrationCheckout`, `landStoreCommits`) run outside it.
 *
 * Merge sequences across parent task branches use `mergeLocks` keyed by parent
 * branch.
 */
export class Repo {
  readonly mainRoot: string;
  readonly worktreeRoot: string;
  readonly identity?: { name: string; email: string };
  readonly writeLock: AsyncMutex;
  readonly mergeLocks: KeyedMutex;

  constructor(opts: RepoOptions) {
    this.mainRoot = path.resolve(opts.mainRoot);
    this.worktreeRoot = path.resolve(opts.worktreeRoot);
    this.identity = opts.identity;
    this.writeLock = new AsyncMutex();
    this.mergeLocks = new KeyedMutex();
  }

  /**
   * Author/committer env for engine commits/merges, or undefined when the
   * repo should use its own configured (or exec fallback) identity.
   */
  identityEnv(): Record<string, string> | undefined {
    if (!this.identity) return undefined;
    return {
      GIT_AUTHOR_NAME: this.identity.name,
      GIT_AUTHOR_EMAIL: this.identity.email,
      GIT_COMMITTER_NAME: this.identity.name,
      GIT_COMMITTER_EMAIL: this.identity.email,
    };
  }
}
