/** The alias checks' public surface; model and tier checks are split under `preflight-aliases/`. */

export type {
  AliasContext,
  PreflightWarning,
} from "./preflight-aliases/types.js";
export { resolveAliases } from "./preflight-aliases/checks.js";
