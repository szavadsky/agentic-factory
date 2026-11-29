#!/usr/bin/env bun
/**
 * Operator face of `factory since`: what happened in a goal after a record
 * or an instant. The logic lives in the CLI; this file only names the
 * command, like `bin/factory.ts` names the dispatcher.
 *
 * Usage: bun scripts/since.ts --goal <name> --since <seq|timestamp> [--json] [--repo <path>] [--run-config <path>]
 */

import { dispatch } from "../src/cli/dispatch.js";

const exitCode = await dispatch(["since", ...process.argv.slice(2)]);
process.exit(exitCode);
