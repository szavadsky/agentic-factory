import type { ArtifactStore } from "./types.js";

/** A store commit whose cherry-pick onto the goal branch conflicted. */
export interface StorePickConflict {
  sha: string;
  paths: string[];
  detail: string;
}

/** Options controlling conflict recording when landing store commits. */
export interface LandStoreOptions {
  store?: ArtifactStore;
  iteration?: number;
}

/** Outcome of landing pending `same-repo` store commits onto the goal branch. */
export interface LandStoreResult {
  landed: string[];
  conflicts: StorePickConflict[];
}
