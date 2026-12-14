import fs from "node:fs";

/** The instruction plus its turn-map contents: what the agent can read. */
export function promptWithMap(req: { prompt: string }): string {
  const pointer = /Context map prepared for you: `([^`]+)`/.exec(req.prompt);
  if (!pointer) return req.prompt;
  try {
    return `${req.prompt}\n${fs.readFileSync(pointer[1]!, "utf8")}`;
  } catch {
    return req.prompt;
  }
}
