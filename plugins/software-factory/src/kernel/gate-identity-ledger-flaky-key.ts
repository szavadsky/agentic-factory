import { createHash } from "node:crypto";
import { ledgerEntryKey } from "./gate-identity-ledger-identities.js";

const FLAKY_KEY_MARKER = "[flaky-key ";

export function keyHash(
  gate: string,
  fingerprint: string,
  repo?: string,
): string {
  return createHash("sha256")
    .update(ledgerEntryKey(gate, fingerprint, repo), "utf8")
    .digest("hex")
    .slice(0, 40);
}

export function encodeFlakyKey(key: {
  gate: string;
  fingerprint: string;
  repo?: string;
  episode: number;
  unstructured?: boolean;
}): string {
  const payload = JSON.stringify({
    h: keyHash(key.gate, key.fingerprint, key.repo),
    e: key.episode,
    ...(key.unstructured ? { u: 1 } : {}),
  });
  const hex = Buffer.from(payload, "utf8").toString("hex");
  return `${FLAKY_KEY_MARKER}${hex}]`;
}

export function parseFlakyKey(
  text: string,
): { hash: string; episode: number; unstructured?: boolean } | undefined {
  let at = text.lastIndexOf(FLAKY_KEY_MARKER);
  while (at !== -1) {
    const rest = text.slice(at + FLAKY_KEY_MARKER.length);
    const end = rest.indexOf("]");
    const hex = end > 0 ? rest.slice(0, end) : "";
    if (/^[0-9a-f]+$/i.test(hex) && hex.length % 2 === 0) {
      try {
        const rec = JSON.parse(
          Buffer.from(hex, "hex").toString("utf8"),
        ) as Record<string, unknown> | null;
        const h = rec?.h;
        const e = rec?.e;
        if (
          typeof h === "string" &&
          /^[0-9a-f]{32,64}$/i.test(h) &&
          typeof e === "number" &&
          Number.isInteger(e) &&
          e >= 1
        ) {
          return {
            hash: h.toLowerCase(),
            episode: e,
            ...(rec?.u === 1 ? { unstructured: true } : {}),
          };
        }
      } catch {
        // Try an earlier marker in case the label quoted one.
      }
    }
    at = text.lastIndexOf(FLAKY_KEY_MARKER, at - 1);
  }
  return undefined;
}
