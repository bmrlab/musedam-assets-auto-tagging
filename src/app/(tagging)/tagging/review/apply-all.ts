export type ApproveCounts = {
  failedCount: number;
  deletedCount: number;
  changedCount: number;
  handledCount: number;
  skippedDeletedTagCount: number;
  skippedMetadataCount?: number;
};

export const emptyApproveCounts = (): ApproveCounts => ({
  failedCount: 0,
  deletedCount: 0,
  changedCount: 0,
  handledCount: 0,
  skippedDeletedTagCount: 0,
});

export function addApproveCounts(total: ApproveCounts, next: ApproveCounts) {
  total.failedCount += next.failedCount;
  total.deletedCount += next.deletedCount;
  total.changedCount += next.changedCount;
  total.handledCount += next.handledCount;
  total.skippedDeletedTagCount += next.skippedDeletedTagCount;
  if (next.skippedMetadataCount) {
    total.skippedMetadataCount = (total.skippedMetadataCount ?? 0) + next.skippedMetadataCount;
  }
}

/**
 * Repeatedly reads the head of the pending list and approves it chunk by chunk. Approved assets
 * leave the list; failed or changed ones stay, so they are skipped by id and the read offset
 * moves past the attempted prefix. Each round either approves new assets or advances the offset,
 * and the list is bounded by the caller's creation cutoff, so the loop always ends.
 */
export async function applyAllPending<T>({
  fetchFrom,
  getId,
  approveChunk,
  chunkSize,
  shouldStop,
  onProgress,
  attempted,
  counts,
}: {
  fetchFrom: (skip: number) => Promise<{ assets: T[]; total: number }>;
  getId: (asset: T) => number;
  approveChunk: (chunk: T[]) => Promise<ApproveCounts>;
  chunkSize: number;
  shouldStop: () => boolean;
  onProgress: (done: number, total: number) => void;
  /** Filled in place so the caller keeps partial progress when a list read throws. */
  attempted: Set<number>;
  counts: ApproveCounts;
}) {
  let total = 0;
  let skip = 0;
  let progressedSinceRestart = false;
  while (!shouldStop()) {
    const page = await fetchFrom(skip);
    if (attempted.size === 0) total = page.total;
    if (!page.assets.length) {
      // Retained failures near the head may have been resolved elsewhere; recheck once from 0.
      if (skip === 0 || !progressedSinceRestart) break;
      skip = 0;
      progressedSinceRestart = false;
      continue;
    }
    const firstFresh = page.assets.findIndex((asset) => !attempted.has(getId(asset)));
    if (firstFresh === -1) {
      skip += page.assets.length;
      continue;
    }
    skip += firstFresh;
    const fresh = page.assets.filter((asset) => !attempted.has(getId(asset)));
    for (let start = 0; start < fresh.length && !shouldStop(); start += chunkSize) {
      const chunk = fresh.slice(start, start + chunkSize);
      chunk.forEach((asset) => attempted.add(getId(asset)));
      try {
        addApproveCounts(counts, await approveChunk(chunk));
      } catch (error) {
        console.error(error);
        counts.failedCount += chunk.length;
      }
      progressedSinceRestart = true;
      onProgress(attempted.size, Math.max(total, attempted.size));
    }
  }
}
