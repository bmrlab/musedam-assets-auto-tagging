import { applyMetadataReviewSelection } from "@/app/(tagging)/tagging/review/metadata-review-selection";
import { expect, it, vi } from "vitest";

it("partitions pending fields, ignores reviewed fields, and respects the 100-row API limit", async () => {
  const review = vi.fn()
    .mockResolvedValueOnce({ applied: 0, skipped: 1 })
    .mockResolvedValueOnce({ applied: 98, skipped: 2 })
    .mockResolvedValueOnce({ applied: 100, skipped: 0 })
    .mockResolvedValueOnce({ applied: 0, skipped: 1 });
  const rows = Array.from({ length: 202 }, (_, id) => ({ id, status: "pending" }));
  const result = await applyMetadataReviewSelection([...rows, { id: 500, status: "approved" }], [1, 500], review);
  expect(result).toEqual({ applied: 198, skipped: 3 });
  expect(review.mock.calls).toEqual([
    [[1], "reject"],
    [
      rows
        .filter((row) => row.id !== 1)
        .slice(0, 100)
        .map((row) => row.id),
      "approve",
    ],
    [
      rows
        .filter((row) => row.id !== 1)
        .slice(100, 200)
        .map((row) => row.id),
      "approve",
    ],
    [[201], "approve"],
  ]);
});

it("stops approval if saving exclusions fails", async () => {
  const review = vi.fn().mockRejectedValue(new Error("failed"));
  await expect(
    applyMetadataReviewSelection(
      [
        { id: 1, status: "pending" },
        { id: 2, status: "pending" },
      ],
      [1],
      review,
    ),
  ).rejects.toThrow("failed");
  expect(review).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledWith([1], "reject");
});

it("uses the MuseDAM receipt to count skipped and written fields in the same selection", async () => {
  const review = vi.fn().mockResolvedValue({ applied: 1, skipped: 2 });
  const rows = [
    { id: 1, status: "pending", fieldStatus: "disabled" },
    { id: 2, status: "pending", available: true },
    { id: 3, status: "pending", available: false },
  ];
  const result = await applyMetadataReviewSelection(rows, [], review);
  expect(review).toHaveBeenCalledExactlyOnceWith([1, 2, 3], "approve");
  expect(result).toEqual({ applied: 1, skipped: 2 });
});
