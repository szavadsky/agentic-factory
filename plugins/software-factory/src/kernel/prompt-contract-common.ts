/** Shared helpers for prompt-contract rule modules. */

import path from "node:path";
import { walkFiles } from "../core/files.js";

export { walkFiles };

import { topIdentityInfo } from "./prompt-contract-graph.js";
import type {
  PromptContractFinding,
  PromptFragmentInfo,
} from "./prompt-contract-types.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";

/** Attribution file of a fragment: its layer source file or identity. */
export function fileOf(fragment: PromptFragmentInfo | undefined): string {
  return fragment?.sourceFile ?? fragment?.identity ?? "";
}

/** Appends a finding once per file, rule and message. */
export function pushFinding(
  findings: PromptContractFinding[],
  seen: Set<string>,
  finding: PromptContractFinding,
): void {
  const key = `${finding.file}\0${finding.rule}\0${finding.message}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push(finding);
}

/** Whether a relative path names a prompt template (not addendum/README). */
function isPromptFile(rel: string): boolean {
  return (
    rel.endsWith(".md") &&
    !rel.endsWith(".addendum.md") &&
    path.posix.basename(rel) !== "README.md"
  );
}

/** Identities a single layer supplies (base files only, no addenda). */
function suppliedLayerIdentities(layer: PromptLayer): string[] {
  const identities = new Set<string>();
  for (const identity of Object.keys(layer.texts ?? {})) {
    if (
      !identity.endsWith(".addendum") &&
      path.posix.basename(identity) !== "README"
    ) {
      identities.add(identity);
    }
  }
  if (layer.dir !== undefined) {
    for (const file of walkFiles(layer.dir, () => true)) {
      const rel = path.relative(layer.dir, file).split(path.sep).join("/");
      if (isPromptFile(rel)) identities.add(rel.slice(0, -3));
    }
  }
  return [...identities];
}

/** Top agents a layer defines under `top/initial` and `top/messages`. */
export function layerTopNames(layer: PromptLayer): {
  initial: Set<string>;
  messages: Set<string>;
} {
  const initial = new Set<string>();
  const messages = new Set<string>();
  for (const identity of suppliedLayerIdentities(layer)) {
    const top = topIdentityInfo(identity);
    if (top?.variant === "initial") initial.add(top.agent);
    if (top?.variant === "message") messages.add(top.agent);
  }
  return { initial, messages };
}

/** FNV-1a 32-bit hash of `text`, as 8-digit hex. */
export function hashString(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Deterministic JSON for `value`, with object keys sorted recursively. */
export function stableJson(value: unknown): string {
  if (value !== null && typeof value === "object") {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return stableJson((toJSON as () => unknown).call(value));
    }
    if (Array.isArray(value)) {
      return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
    }
    const parts: string[] = [];
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (
        entry === undefined ||
        typeof entry === "function" ||
        typeof entry === "symbol"
      ) {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${stableJson(entry)}`);
    }
    return `{${parts.join(",")}}`;
  }
  if (typeof value === "bigint") return `${value}n`;
  return JSON.stringify(value) ?? "null";
}

/** Hash of a library's defaults: sorted names and data-descriptor values. */
export function libraryDefaultsSignature(library: PromptLibrary): string {
  const entries: unknown[] = [];
  const defaults: unknown = library.defaults;
  if (
    defaults !== null &&
    (typeof defaults === "object" || typeof defaults === "function")
  ) {
    const descriptors = Object.getOwnPropertyDescriptors(defaults as object);
    for (const name of Object.keys(descriptors).sort()) {
      const descriptor = descriptors[name];
      if (descriptor === undefined) continue;
      // Accessors are lazy: contribute the name only, never invoke them.
      entries.push("value" in descriptor ? [name, descriptor.value] : [name]);
    }
  }
  return hashString(stableJson(entries));
}
