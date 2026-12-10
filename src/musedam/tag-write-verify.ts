import { MuseDAMID } from "./types";

/** Tag ids from MuseDAM that are still missing after a write (or when the asset is absent). */
export function missingExpectedMuseDAMTagIds(
  tags: Array<{ id: MuseDAMID | string | number }> | null | undefined,
  expectedTagIds: MuseDAMID[],
): MuseDAMID[] {
  if (expectedTagIds.length === 0) return [];
  const present = new Set((tags ?? []).map((tag) => tag.id.toString()));
  return expectedTagIds.filter((id) => !present.has(id.toString()));
}

/**
 * Missing tags that are no longer in the tag tree are skipped; only still-alive misses are write failures.
 * `aliveTagIdSet` uses MuseDAM tag id strings.
 */
export function partitionMissingMuseDAMTagIds({
  missingTagIds,
  aliveTagIdSet,
}: {
  missingTagIds: MuseDAMID[];
  aliveTagIdSet: Set<string>;
}): { unresolvedAlive: MuseDAMID[]; removedFromTree: MuseDAMID[] } {
  const unresolvedAlive: MuseDAMID[] = [];
  const removedFromTree: MuseDAMID[] = [];
  for (const id of missingTagIds) {
    if (aliveTagIdSet.has(id.toString())) unresolvedAlive.push(id);
    else removedFromTree.push(id);
  }
  return { unresolvedAlive, removedFromTree };
}
