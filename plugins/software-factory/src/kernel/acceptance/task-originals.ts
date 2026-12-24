/**
 * The task texts a PM turn started from, for a folder that must not name the
 * records root. Its facts hold each such file as a replaced copy to read and a
 * digest per compared form; the self-check takes the exact text from the file
 * on disk wherever a digest proves it.
 */

import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { REDACTED_RECORDS_ROOT } from "../agent/launch-folder-records.js";
import { sameDeps, splitDeps } from "../pm/routes/plan-check-deps.js";
import { splitTaskFrontmatter } from "../task-frontmatter.js";
import type { TaskTypeDefinition } from "../types.js";
import type { TaskDigest, TaskOriginals } from "./types.js";

type TaskTypes = Record<string, TaskTypeDefinition> | undefined;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Digests of the texts `redact` changes: the folder cannot compare those. */
export function taskDigests(
  snapshot: ReadonlyMap<string, string>,
  redact: (text: string) => string,
  taskTypes: TaskTypes,
): Map<string, TaskDigest> {
  const digests = new Map<string, TaskDigest>();
  for (const [slug, text] of snapshot) {
    if (redact(text) === text) continue;
    const parts = splitDeps(text, slug, taskTypes);
    digests.set(slug, {
      text: digest(text),
      ...(parts ? { rest: digest(JSON.stringify(parts.rest)) } : {}),
    });
  }
  return digests;
}

/**
 * A copy no file on disk equals, so an edited file never compares unchanged,
 * not even one the turn rewrote to the placeholder itself.
 */
function unequalCopy(copy: string): string {
  return copy.replaceAll(REDACTED_RECORDS_ROOT, `\uE000$&`);
}

/** `now` with the copy's dependencies, when they are all that changed. */
function beforeDepsChange(
  slug: string,
  copy: string,
  now: string,
  rest: string,
  taskTypes: TaskTypes,
): string | undefined {
  const was = splitDeps(copy, slug, taskTypes);
  const is = splitDeps(now, slug, taskTypes);
  if (!was || !is || digest(JSON.stringify(is.rest)) !== rest) return undefined;
  if (sameDeps(was.deps, is.deps)) return undefined;
  // A file that parsed has frontmatter.
  const { yaml, body } = splitTaskFrontmatter(now)!;
  const frontmatter = parseDocument(yaml);
  frontmatter.set("deps", was.deps);
  return `---\n${frontmatter.toString()}---\n${body}`;
}

function gainsConcerns(
  slug: string,
  copy: string,
  now: string,
  taskTypes: TaskTypes,
): boolean {
  const had = splitDeps(copy, slug, taskTypes)?.rest.concerns ?? [];
  const has = splitDeps(now, slug, taskTypes)?.rest.concerns ?? [];
  return has.some((key) => !had.includes(key));
}

/**
 * Rebuilds the start-of-turn texts from the folder's copies and the files on
 * disk. `digests` is absent when the facts carry none: a copy naming the
 * placeholder then proves nothing about its file. A deleted file needs no
 * digest, since its absence alone shows the deletion.
 */
export function taskOriginals(
  copies: ReadonlyMap<string, string>,
  digests: ReadonlyMap<string, TaskDigest> | undefined,
  current: ReadonlyMap<string, string>,
  taskTypes: TaskTypes,
): TaskOriginals {
  const snapshot = new Map(copies);
  const unjudged: string[] = [];
  const unreadFolds = new Set<string>();
  for (const [slug, copy] of copies) {
    const now = current.get(slug);
    if (now === undefined) continue;
    if (!digests) {
      if (!copy.includes(REDACTED_RECORDS_ROOT)) continue;
      snapshot.set(slug, now);
      unjudged.push(slug);
      continue;
    }
    const exact = digests.get(slug);
    if (!exact) continue;
    if (digest(now) === exact.text) {
      snapshot.set(slug, now);
      continue;
    }
    const depsOnly =
      exact.rest === undefined
        ? undefined
        : beforeDepsChange(slug, copy, now, exact.rest, taskTypes);
    snapshot.set(slug, depsOnly ?? unequalCopy(copy));
    if (depsOnly === undefined && gainsConcerns(slug, copy, now, taskTypes)) {
      unreadFolds.add(slug);
    }
  }
  if (unjudged.length === 0) return { snapshot, unjudged, unreadFolds };
  const asEdited = new Map(snapshot);
  for (const slug of unjudged) {
    asEdited.set(slug, unequalCopy(copies.get(slug)!));
  }
  return { snapshot, asEdited, unjudged, unreadFolds };
}
