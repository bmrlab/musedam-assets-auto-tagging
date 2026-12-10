import {
  missingExpectedMuseDAMTagIds,
  partitionMissingMuseDAMTagIds,
} from "@/musedam/tag-write-verify";
import { MuseDAMID } from "@/musedam/types";
import { describe, expect, it } from "vitest";

describe("missingExpectedMuseDAMTagIds", () => {
  it("returns nothing when no tags were expected", () => {
    expect(missingExpectedMuseDAMTagIds(null, [])).toEqual([]);
    expect(missingExpectedMuseDAMTagIds([{ id: 1 }], [])).toEqual([]);
  });

  it("treats null or empty asset tags as all expected tags missing", () => {
    const expected = [MuseDAMID.from(10), MuseDAMID.from(20)];
    expect(missingExpectedMuseDAMTagIds(null, expected).map(String)).toEqual(["10", "20"]);
    expect(missingExpectedMuseDAMTagIds([], expected).map(String)).toEqual(["10", "20"]);
  });

  it("returns only the expected ids that are absent on the asset", () => {
    const expected = [MuseDAMID.from(10), MuseDAMID.from(20), MuseDAMID.from(30)];
    expect(
      missingExpectedMuseDAMTagIds([{ id: 10 }, { id: "30" }], expected).map(String),
    ).toEqual(["20"]);
  });
});

describe("partitionMissingMuseDAMTagIds", () => {
  it("treats missing tags outside the alive set as removed from the tree", () => {
    const missing = [MuseDAMID.from(10), MuseDAMID.from(20), MuseDAMID.from(30)];
    const { unresolvedAlive, removedFromTree } = partitionMissingMuseDAMTagIds({
      missingTagIds: missing,
      aliveTagIdSet: new Set(["10", "30"]),
    });
    expect(unresolvedAlive.map(String)).toEqual(["10", "30"]);
    expect(removedFromTree.map(String)).toEqual(["20"]);
  });

  it("treats all missing tags as skipped when none remain in the tree", () => {
    const missing = [MuseDAMID.from(10), MuseDAMID.from(20)];
    const { unresolvedAlive, removedFromTree } = partitionMissingMuseDAMTagIds({
      missingTagIds: missing,
      aliveTagIdSet: new Set(),
    });
    expect(unresolvedAlive).toEqual([]);
    expect(removedFromTree.map(String)).toEqual(["10", "20"]);
  });
});
