import {
  type ContextPackInput,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { basePackInput } from "../kernel/helpers.js";

export const DATA = "/goal/iterations/2/context-data.json";

export function packInput(
  patch: Partial<ContextPackInput> = {},
): ContextPackInput {
  return { ...basePackInput(), dataPath: DATA, ...patch };
}

export function render(input: ContextPackInput) {
  const calls: string[][] = [];
  const pack = renderContextPack(input, undefined, (ids) => calls.push(ids));
  return { pack, calls };
}
