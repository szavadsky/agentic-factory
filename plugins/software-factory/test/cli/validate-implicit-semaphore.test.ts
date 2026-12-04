import { describe, expect, it } from "bun:test";
import {
  runValidate,
  validRunConfig,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

describe("factory validate implicit subscription semaphores", () => {
  const withSubscription = (): string =>
    validRunConfig().replace(
      "implementer: { harness: omp, model: implementer-model }",
      "implementer: { harness: omp, model: implementer-model, subscription: pool }",
    );

  async function validateWarns(file: string): Promise<{
    code: number;
    warns: string;
  }> {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...args: unknown[]) =>
      void warns.push(args.map(String).join(" "));
    try {
      const result = await runValidate(file);
      expect(result.err).toBe("");
      return { code: result.code, warns: warns.join("\n") };
    } finally {
      console.warn = orig;
    }
  }

  it(
    "lists the implicit semaphore of an undeclared subscription",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", withSubscription());
      const { code, warns } = await validateWarns(file);
      expect(code).toBe(0);
      expect(warns).toContain(
        'semaphores.pool: implicit max 1 for subscription "pool"',
      );
    }),
  );

  it(
    "lists no implicit semaphore when the subscription name is declared",
    withTmp(async (root) => {
      const file = writeFile(
        root,
        "run.yaml",
        `${withSubscription()}semaphores:\n  - { name: pool, max: 2 }\n`,
      );
      const { code, warns } = await validateWarns(file);
      expect(code).toBe(0);
      expect(warns).not.toContain("semaphores.pool");
    }),
  );
});
