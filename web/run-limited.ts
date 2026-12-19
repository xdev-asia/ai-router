/** How many tests a Test all runs at once (connections and models). */
export const TEST_ALL_LIMIT = 3;

/** Runs `fn` on each item, at most `limit` at a time, and counts the outcomes; a throw counts as failed. */
export async function runLimited<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<boolean>,
  onProgress?: (done: number) => void,
): Promise<{ ok: number; failed: number }> {
  let next = 0;
  let done = 0;
  let ok = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      let good = false;
      try {
        good = await fn(item);
      } catch {
        good = false;
      }
      if (good) ok++;
      done++;
      onProgress?.(done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return { ok, failed: items.length - ok };
}
