/**
 * The artifact store's public surface: the folder backend factory, goal-root
 * reads and record sealing. The implementation is split by area under
 * `store/`.
 */
export type { ArtifactWriter } from "./store/types.js";
export {
  createFolderStore,
  readGoalFile,
  recordsGoalDir,
} from "./store/folder.js";
export {
  outcomeRecordDir,
  recordPath,
  sealRecord,
  unsealRecord,
} from "./store/folder-records.js";
export { normalizeOutcome } from "./store/outcome-normalize.js";
export {
  RECORD_IDENTITY_KEYS,
  duplicateSeqs,
  foldFirstBySeq,
  recordDirName,
} from "./store/record-identity.js";
