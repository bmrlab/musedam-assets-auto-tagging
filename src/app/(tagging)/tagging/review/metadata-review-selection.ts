import type { MetadataSuggestion } from "./MetadataReviewSuggestions";

export async function applyMetadataReviewSelection(
  rows: Pick<MetadataSuggestion, "id" | "status">[],
  excludedIds: number[],
  review: (ids: number[], action: "approve" | "reject") => Promise<{ applied: number; skipped: number } | void>,
) {
  const excluded = new Set(excludedIds);
  const pending = rows.filter((row) => row.status === "pending");
  let applied = 0;
  let skipped = 0;
  for (const action of ["reject", "approve"] as const) {
    const ids = pending
      .filter((row) => excluded.has(row.id) === (action === "reject"))
      .map((row) => row.id);
    for (let start = 0; start < ids.length; start += 100) {
      const result = await review(ids.slice(start, start + 100), action);
      if (action === "approve" && result) {
        applied += result.applied;
        skipped += result.skipped;
      }
    }
  }
  return { applied, skipped };
}
