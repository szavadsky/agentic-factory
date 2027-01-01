/**
 * Preload for unit fixtures whose older derive calls omit a flow catalog: the
 * kernel no longer carries a built-in copy, so the test process defaults an
 * omitted catalog to the configured fixture process flows. Explicitly passed
 * flows always win.
 */
import { mock } from "bun:test";
import { loadProcessConfig, packageRoot } from "../../src/kernel/config.js";
import * as deriveModule from "../../src/kernel/derive.js";

const shippedFlows = loadProcessConfig(packageRoot).flows;
const originalDerive = deriveModule.derive;

mock.module("../../src/kernel/derive.js", () => ({
  ...deriveModule,
  derive: (
    tasks: Parameters<typeof originalDerive>[0],
    records: Parameters<typeof originalDerive>[1],
    flows?: Parameters<typeof originalDerive>[2],
    gateCatalog?: Parameters<typeof originalDerive>[3],
  ) => originalDerive(tasks, records, flows ?? shippedFlows, gateCatalog),
}));
