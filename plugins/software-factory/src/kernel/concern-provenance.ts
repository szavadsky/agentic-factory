/** Pure task provenance parser shared by concern identity derivation and mailbox routing. */

export function concernProvenance(source: string): string | undefined {
  const match = /^concern:\s*(.+)$/.exec(source.trim());
  const id = match?.[1]?.trim();
  return id ? id : undefined;
}
