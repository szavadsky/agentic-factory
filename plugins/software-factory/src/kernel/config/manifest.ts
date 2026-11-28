/** The repo XML manifest subset: `manifest`, `remote`, `default` and `project`. */

import fs from "node:fs";
import path from "node:path";
import { parseString } from "xml2js";
import { z } from "zod";
import type { Finding } from "../findings.js";
import type { ManifestProject, RepoManifest } from "../types.js";
import { ConfigError } from "./load.js";

/**
 * A project path is workspace-relative: absolute paths, `~` and `..` would
 * name a checkout outside the workspace the manifest describes.
 */
const projectPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      !value.startsWith("~") &&
      !value.split(/[\\/]/).includes(".."),
    {
      message: "project path must be workspace-relative (no absolute, ~ or ..)",
    },
  );

const remoteSchema = z.strictObject({
  name: z.string().min(1),
  fetch: z.string().min(1).optional(),
});
const defaultSchema = z.strictObject({
  revision: z.string().min(1).optional(),
  remote: z.string().min(1).optional(),
});
const projectSchema = z.strictObject({
  name: z.string().min(1),
  path: projectPathSchema.optional(),
  revision: z.string().min(1).optional(),
  upstream: z.string().min(1).optional(),
});

/** xml2js with `explicitArray: false` yields one element as an object, many as a list. */
function listOf<T extends z.ZodType>(item: T) {
  return z.preprocess(
    (value) =>
      value === undefined ? [] : Array.isArray(value) ? value : [value],
    z.array(item),
  );
}

/**
 * The raw xml2js shape. `mergeAttrs` puts attributes on the element, and a
 * strict object rejects every element the subset does not parse (notably
 * `include`, which would hide repos the launch must see).
 */
const manifestXmlSchema = z.strictObject({
  manifest: z.strictObject({
    remote: listOf(remoteSchema),
    default: listOf(defaultSchema),
    project: listOf(projectSchema),
  }),
});

function parseXml(xml: string, file: string): unknown {
  let parsed: unknown;
  let failure: Error | undefined;
  parseString(
    xml,
    { async: false, explicitArray: false, mergeAttrs: true, trim: true },
    (err, result) => {
      if (err) failure = err;
      else parsed = result;
    },
  );
  if (failure) {
    throw new ConfigError([
      {
        file,
        key: "(xml)",
        message: failure.message.split("\n")[0] ?? "parse error",
      },
    ]);
  }
  return parsed;
}

/** The project's checkout root must stay inside the workspace it is named in. */
function insideWorkspace(root: string, workspaceRoot: string): boolean {
  const rel = path.relative(workspaceRoot, root);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Parses one repo manifest and resolves its projects to local roots. The
 * workspace root is the manifest repo's parent: `<project path="x">` names the
 * sibling checkout, as the `repo` tool reads it. The manifest repo itself must
 * be a project, so it gets a goal branch and keeps the goal's artifacts.
 */
export function resolveRepoManifest(
  manifestFile: string,
  repoRoot: string,
): RepoManifest {
  const file = path.resolve(manifestFile);
  const manifestRoot = path.resolve(repoRoot);
  const workspaceRoot = path.dirname(manifestRoot);
  const parsed = parseXml(fs.readFileSync(file, "utf8"), file);
  const result = manifestXmlSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => ({
        file,
        key: issue.path.length > 0 ? issue.path.join(".") : "(root)",
        message: issue.message,
      })),
    );
  }
  const { remote, default: defaults, project } = result.data.manifest;
  const findings: Finding[] = [];
  const defaultElement = defaults[0];
  if (defaults.length > 1) {
    findings.push({
      file,
      key: "manifest.default",
      message: "manifest declares <default> more than once",
    });
  }
  const remoteNames = new Set(remote.map((entry) => entry.name));
  if (remoteNames.size !== remote.length) {
    findings.push({
      file,
      key: "manifest.remote",
      message: "manifest declares a remote name more than once",
    });
  }
  if (defaultElement?.remote && !remoteNames.has(defaultElement.remote)) {
    findings.push({
      file,
      key: "manifest.default.remote",
      message: `unknown remote "${defaultElement.remote}"`,
    });
  }

  const projects: ManifestProject[] = [];
  const roots = new Set<string>();
  for (const [index, entry] of project.entries()) {
    const root = path.resolve(workspaceRoot, entry.path ?? entry.name);
    if (!insideWorkspace(root, workspaceRoot)) {
      findings.push({
        file,
        key: `manifest.project.${index}.path`,
        message: `project "${entry.name}" resolves outside the workspace: ${root}`,
      });
      continue;
    }
    if (roots.has(root)) {
      findings.push({
        file,
        key: `manifest.project.${index}.path`,
        message: `project "${entry.name}" names a checkout another project already names: ${root}`,
      });
      continue;
    }
    roots.add(root);
    const revision = entry.revision ?? defaultElement?.revision;
    projects.push({
      name: entry.name,
      root,
      ...(revision === undefined ? {} : { revision }),
    });
  }
  if (projects.length === 0) {
    findings.push({
      file,
      key: "manifest.project",
      message: "manifest declares no <project>",
    });
  }
  if (
    projects.length > 0 &&
    !projects.some((entry) => entry.root === manifestRoot)
  ) {
    findings.push({
      file,
      key: "manifest.project",
      message: `no <project> names the manifest repo ${manifestRoot}`,
    });
  }
  if (findings.length > 0) throw new ConfigError(findings);
  return { workspaceRoot, projects };
}
