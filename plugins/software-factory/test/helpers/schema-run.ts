import { schemaCheck } from "../../src/schema-check.js";

/** One schema-check run's exit code and combined output. */
export interface SchemaRun {
  code: number;
  output: string;
}

/** Runs the schema gate against `cwd` with the FACTORY_* env `env` carries. */
export async function runSchemaCheck(
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<SchemaRun> {
  const result = await schemaCheck({
    packageRoot: cwd,
    artifactRoot: env.FACTORY_REPO_ROOT,
    treeRoot: env.FACTORY_TREE_ROOT,
    runConfig: env.FACTORY_RUN_CONFIG,
  });
  return {
    code: result.code,
    output: [...result.out, ...result.err].join("\n"),
  };
}
