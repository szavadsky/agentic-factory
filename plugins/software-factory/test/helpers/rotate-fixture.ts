import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import { runConfigSchema } from "../../src/kernel/config.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import type { RotationPolicy } from "../../src/kernel/types.js";
import { makeTmp } from "./tmp.js";
import { validRunConfig } from "./validate.js";

export const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

const PRICE = { input: 1, cachedInput: 0.1, output: 2, reasoning: 2 };

export function priceSource(): { cachePath: string } {
  const cachePath = path.join(makeTmp("factory-rotate-prices-"), "prices.json");
  writePriceCache(cachePath, {
    "vendor/fake-model": PRICE,
    "vendor/other-model": PRICE,
  });
  return { cachePath };
}

export async function run(
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const orig = { log: console.log, error: console.error };
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...parts: unknown[]) => out.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) =>
    err.push(parts.map(String).join(" "));
  try {
    const code = await dispatch(["rotate", ...args], {
      priceSource: priceSource(),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    Object.assign(console, orig);
  }
}

export function write(file: string, data: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof data === "string" ? data : yaml.stringify(data),
    "utf8",
  );
  return file;
}

export interface Fixture {
  root: string;
  repo: string;
  base: string;
  journal: string;
  policy: string;
  out: string;
}

/** A base run config of priced fake aliases plus per-test overrides, and an empty journal. */
export function fixture(
  root: string,
  policy: RotationPolicy,
  baseExtra: Record<string, unknown> = {},
  implementer: Record<string, unknown> = {},
): Fixture {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const baseData = yaml.parse(
    validRunConfig().replace(/model: \S+ \}/g, "model: fake-model }"),
  ) as { aliases: Record<string, Record<string, unknown>> };
  Object.assign(baseData.aliases.implementer as object, implementer);
  const base = write(path.join(root, "run/base.yaml"), {
    ...baseData,
    sessions: { dir: path.join(root, "sessions"), retention: "short" },
    worktreeRoot: path.join(root, "wt"),
    ...baseExtra,
  });
  return {
    root,
    repo,
    base,
    journal: write(path.join(root, "LOG.md"), "# log\n"),
    policy: write(path.join(root, "policy.yaml"), policy),
    out: path.join(root, "run/child.yaml"),
  };
}

export function entry(changed: string | null): string {
  return `\n\`\`\`rotation\nlaunch: r1\nrunConfig: base.yaml\nrepo: .\nchanged: ${changed}\nvalues: {}\n\`\`\`\n`;
}

export function appendEntry(journal: string, changed: string | null): void {
  fs.appendFileSync(journal, entry(changed), "utf8");
}

export const IMPL_MODEL: RotationPolicy["dimensions"][number] = {
  id: "impl-model",
  slug: "ModelDiversityRotation",
  layer: "run",
  location: "aliases.implementer.{model,effort}",
  hold: "rotate",
  values: [
    {
      name: "fake-plain",
      fragment: {
        aliases: { implementer: { model: "fake-model", effort: null } },
      },
    },
    {
      name: "other-max",
      fragment: {
        aliases: { implementer: { model: "other-model", effort: "max" } },
      },
    },
  ],
};

export function policyOf(
  dimensions: RotationPolicy["dimensions"],
  order = dimensions.map((dim) => dim.id),
): RotationPolicy {
  return { dimensions, order, relativeCost: { implementer: 2 } };
}

export function renderArgs(f: Fixture, runConfig = f.base): string[] {
  return [
    "render",
    "--policy",
    f.policy,
    "--run-config",
    runConfig,
    "--journal",
    f.journal,
    "--out",
    f.out,
  ];
}

export function renderIn(f: Fixture, runConfig = f.base) {
  return run(renderArgs(f, runConfig));
}

export function writtenChild(f: Fixture): Record<string, unknown> {
  return yaml.parse(fs.readFileSync(f.out, "utf8")) as Record<string, unknown>;
}

/** The target the child must load as: the current config with the fragment applied, schema defaults filled. */
export function parsedTarget(current: Record<string, unknown>) {
  return runConfigSchema.parse(current);
}
