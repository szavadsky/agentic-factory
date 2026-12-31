/** The mailbox's public surface; steers, holds and routes are split under `mailbox/`. */

export {
  answerFromStoredRoute,
  drainHeldNotes,
  expireHold,
  holdsDir,
  quarantineDir,
  readHolds,
  sweepHolds,
  writeOutbox,
} from "./mailbox/holds.js";
export { concernProvenance } from "./concern-provenance.js";
export {
  collectSteerRoutes,
  formatPmAnswers,
  formatSteerRoute,
  formatSteers,
  formatSteerTurn,
  isArchitectRoute,
  planCheckProvenance,
  selfHeldSlugs,
  stallProvenance,
  steerArchitectTargets,
  steerProvenance,
  steerResponses,
} from "./mailbox/routes.js";
export {
  holdFileSchema,
  isBoundarySteer,
  markProcessed,
  postSteer,
  scanInbox,
} from "./mailbox/steer.js";
export type { Hold, Steer } from "./mailbox/types.js";
