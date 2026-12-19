/**
 * The flow-context facade: turn targeting, step resolution, front class,
 * record facts, sessions and prompt variables for one turn. The modules under
 * `flow-context-*.ts` own the bodies; importers keep using this path.
 */

export type { FrontClass, TurnTarget } from "./flow-types.js";
export { classSchema } from "./flow-types.js";
export {
  escalateFrontClassToBigger,
  FrontClassError,
  frontTarget,
  readFrontClass,
} from "./flow-context-front.js";
export {
  firstBase,
  revisionBase,
} from "./flow-context-history.js";
export {
  compactSession,
  deciderSession,
  followUpResume,
  followUpSession,
  priorStepCommit,
  resumeNote,
  trivialResumeSession,
} from "./flow-context-sessions.js";
export { resumeBlocker, sessionBlocker } from "./sessions.js";
export {
  alternatePosition,
  checksDue,
  findStep,
  flowOf,
  isFixTurn,
  isRelaunchStep,
  relaunchesDeNovo,
  relaunchRemedy,
  isTrivialImplementTurn,
  stepLaunchTotal,
  stepTarget,
} from "./flow-context-step.js";
export {
  admittedTarget,
  architectureTarget,
  boundaryTarget,
  noLiveTierCause,
  resolveTurn,
  subarchitectTarget,
  tierIdentity,
  tierPoolKey,
} from "./flow-context-targets.js";
export {
  latchFailedTier,
  settleTierProbe,
  takeTierCall,
  tierFailed,
  tierLatchState,
  tierProbeOutcome,
} from "./tier-latch.js";
export { promptVars } from "./flow-context-vars.js";
