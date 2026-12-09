import {
  applyAllPending,
  emptyApproveCounts,
  type ApproveCounts,
} from "@/app/(tagging)/tagging/review/apply-all";
import { describe, expect, it, vi } from "vitest";

/** A pending list where approved ids disappear and the rest keep their order. */
function pendingList(ids: number[], pageSize = 4) {
  const pending = [...ids];
  const fetchFrom = vi.fn(async (skip: number) => ({
    assets: pending.slice(skip, skip + pageSize),
    total: pending.length,
  }));
  const approve = (approved: number[]) => {
    for (const id of approved) pending.splice(pending.indexOf(id), 1);
  };
  return { pending, fetchFrom, approve };
}

async function run(
  list: ReturnType<typeof pendingList>,
  approveChunk: (chunk: number[]) => Promise<ApproveCounts>,
  shouldStop = () => false,
) {
  const attempted = new Set<number>();
  const counts = emptyApproveCounts();
  const progress: Array<[number, number]> = [];
  await applyAllPending({
    fetchFrom: list.fetchFrom,
    getId: (id) => id,
    approveChunk,
    chunkSize: 2,
    shouldStop,
    onProgress: (done, total) => progress.push([done, total]),
    attempted,
    counts,
  });
  return { attempted, counts, progress };
}

describe("applyAllPending", () => {
  it("approves every pending asset across more than one page", async () => {
    const list = pendingList([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const chunks: number[][] = [];
    const { attempted, counts, progress } = await run(list, async (chunk) => {
      chunks.push(chunk);
      list.approve(chunk);
      return emptyApproveCounts();
    });
    expect(list.pending).toEqual([]);
    expect([...attempted]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(chunks.every((chunk) => chunk.length <= 2)).toBe(true);
    expect(counts).toEqual(emptyApproveCounts());
    expect(progress.at(-1)).toEqual([9, 9]);
  });

  it("skips retained failures once and still reaches the assets behind them", async () => {
    const list = pendingList([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const failing = new Set([1, 2, 3, 4, 5, 6]);
    const approveChunk = vi.fn(async (chunk: number[]) => {
      const failed = chunk.filter((id) => failing.has(id));
      list.approve(chunk.filter((id) => !failing.has(id)));
      return { ...emptyApproveCounts(), failedCount: failed.length };
    });
    const { attempted, counts } = await run(list, approveChunk);
    expect(list.pending).toEqual([1, 2, 3, 4, 5, 6]);
    expect(attempted.size).toBe(10);
    expect(counts.failedCount).toBe(6);
    expect(approveChunk.mock.calls.flatMap(([chunk]) => chunk).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it("counts a thrown chunk as failed and keeps going", async () => {
    const list = pendingList([1, 2, 3, 4]);
    const { counts } = await run(list, async (chunk) => {
      if (chunk.includes(1)) throw new Error("network");
      list.approve(chunk);
      return emptyApproveCounts();
    });
    expect(counts.failedCount).toBe(2);
    expect(list.pending).toEqual([1, 2]);
  });

  it("stops after the current chunk", async () => {
    const list = pendingList([1, 2, 3, 4, 5, 6]);
    let stop = false;
    const { attempted } = await run(
      list,
      async (chunk) => {
        list.approve(chunk);
        stop = true;
        return emptyApproveCounts();
      },
      () => stop,
    );
    expect([...attempted]).toEqual([1, 2]);
    expect(list.pending).toEqual([3, 4, 5, 6]);
  });

  it("does nothing when nothing is pending", async () => {
    const list = pendingList([]);
    const approveChunk = vi.fn();
    const { attempted } = await run(list, approveChunk);
    expect(attempted.size).toBe(0);
    expect(approveChunk).not.toHaveBeenCalled();
    expect(list.fetchFrom).toHaveBeenCalledTimes(1);
  });
});
