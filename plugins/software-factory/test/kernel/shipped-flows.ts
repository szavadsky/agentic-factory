/** Shipped process flows for tests, loaded from the package default. */

import { loadProcessConfig, packageRoot } from "../../src/kernel/config.js";
import type { FlowDefinition } from "../../src/kernel/types.js";

const shipped = loadProcessConfig(packageRoot).flows;

export function shippedFlows(): Record<string, FlowDefinition> {
  return structuredClone(shipped);
}

export function shippedFlow(name: string): FlowDefinition {
  const flow = shipped[name];
  if (!flow) throw new Error(`shipped process has no flow "${name}"`);
  return structuredClone(flow);
}
