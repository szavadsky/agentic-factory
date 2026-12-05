import { describe, expect, it } from "bun:test";
import path from "node:path";

const nextPath = path.resolve(import.meta.dir, "../../src/kernel/next.ts");
const derivePath = path.resolve(import.meta.dir, "../../src/kernel/derive.ts");

describe("kernel import order", () => {
  it("loads next.ts before derive.ts in a fresh process and derives", () => {
    const script = `
      const { next } = await import(${JSON.stringify(nextPath)});
      const { derive } = await import(${JSON.stringify(derivePath)});
      const state = derive([], [], {});
      console.log(typeof next, Object.keys(state.tasks).length);
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      stderr: "pipe",
    });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("function 0");
  });
});
