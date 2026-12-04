import type { OsPrimitives } from "../../src/core/os/types.js";

export function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/** Every primitive fails until a test replaces it, so unused reads are loud. */
export function primitives(
  overrides: Partial<OsPrimitives> = {},
): OsPrimitives {
  return {
    signal: () => {
      throw errno("ESRCH");
    },
    readText: () => {
      throw errno("ENOENT");
    },
    readLink: () => {
      throw errno("ENOENT");
    },
    listDir: () => {
      throw errno("ENOENT");
    },
    setPriority: () => {
      throw errno("EACCES");
    },
    exec: () => {
      throw new Error("exec not stubbed");
    },
    ...overrides,
  };
}
