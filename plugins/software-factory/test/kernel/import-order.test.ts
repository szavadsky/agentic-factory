import { describe, expect, it } from "bun:test";
import path from "node:path";

const kernelPath = (file: string) =>
  path.resolve(import.meta.dir, "../../src/kernel", file);
const derivePath = kernelPath("derive.ts");

function loadThenDerive(firstFile: string, firstExport: string) {
  const script = `
    const first = await import(${JSON.stringify(kernelPath(firstFile))});
    const { derive } = await import(${JSON.stringify(derivePath)});
    const state = derive([], [], {});
    console.log(typeof first.${firstExport}, Object.keys(state.tasks).length);
  `;
  return Bun.spawnSync([process.execPath, "-e", script], { stderr: "pipe" });
}

describe("kernel import order", () => {
  it("loads next.ts before derive.ts in a fresh process and derives", () => {
    const proc = loadThenDerive("next.ts", "next");
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("function 0");
  });

  it("loads review.ts before derive.ts in a fresh process and derives", () => {
    const proc = loadThenDerive("review.ts", "isVerdictStep");
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("function 0");
  });
});
