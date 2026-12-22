/** Bounded fan-out for file-heavy walks. */

/**
 * Files read at once by a store walk. Sequential reads cost a full open each,
 * which an on-access scanner or a loaded host stretches to ~100 ms.
 */
export const FILE_READ_CONCURRENCY = 32;

/** `fn` over `items`, at most `limit` at once; results keep the item order. */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index] as T);
      } catch (err) {
        next = items.length;
        throw err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}
