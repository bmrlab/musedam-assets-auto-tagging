import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const fetchMuseDAMFolderSubIds = vi.fn();
vi.mock("@/musedam/assets", () => ({
  fetchMuseDAMFolderSubIds: (...args: unknown[]) => fetchMuseDAMFolderSubIds(...args),
}));

import {
  buildAllowedFolderIdSet,
  buildSelectedFolderIdSet,
  isAssetInApplicationScope,
} from "@/app/(tagging)/application-scope";
import { idToSlug } from "@/lib/slug";
import { MuseDAMID } from "@/musedam/types";

const team = { id: 1, slug: "team-1" };
const folderSlug = (id: number) => idToSlug("assetFolder", new MuseDAMID(id));

describe("buildAllowedFolderIdSet", () => {
  beforeEach(() => fetchMuseDAMFolderSubIds.mockReset());

  it("returns null (no restriction) for scopeType all without calling MuseDAM", async () => {
    const allowed = await buildAllowedFolderIdSet({
      team,
      applicationScope: { scopeType: "all", selectedFolders: [] },
    });
    expect(allowed).toBeNull();
    expect(fetchMuseDAMFolderSubIds).not.toHaveBeenCalled();
  });

  it("includes the selected folders and every sub-folder returned by MuseDAM", async () => {
    fetchMuseDAMFolderSubIds.mockResolvedValue({ "10": [11, "12"], "20": [] });
    const allowed = await buildAllowedFolderIdSet({
      team,
      applicationScope: {
        scopeType: "specific",
        selectedFolders: [
          { slug: folderSlug(10), name: "A" },
          { slug: folderSlug(20), name: "B" },
        ],
      },
    });
    expect(allowed).not.toBeNull();
    expect([...allowed!].sort()).toEqual(["10", "11", "12", "20"]);
    expect(fetchMuseDAMFolderSubIds).toHaveBeenCalledTimes(1);
    expect(fetchMuseDAMFolderSubIds.mock.calls[0][0].musedamFolderIds.map(String)).toEqual([
      "10",
      "20",
    ]);
  });

  it("does not call MuseDAM when no folder is selected", async () => {
    const allowed = await buildAllowedFolderIdSet({
      team,
      applicationScope: { scopeType: "specific", selectedFolders: [] },
    });
    expect(allowed?.size).toBe(0);
    expect(fetchMuseDAMFolderSubIds).not.toHaveBeenCalled();
  });
});

describe("buildSelectedFolderIdSet", () => {
  it("contains only the selected folders, so a folder moved into scope is not counted as previously in scope", () => {
    const selected = buildSelectedFolderIdSet({
      scopeType: "specific",
      selectedFolders: [{ slug: folderSlug(10), name: "A" }],
    });
    expect([...selected!]).toEqual(["10"]);
    // 移动前：F(30) 在范围外的 P(5) 下；移动后 F 已是 10 的子目录，但移动前祖先链不含 10。
    expect(isAssetInApplicationScope(["5", "30"], selected)).toBe(false);
    expect(isAssetInApplicationScope(["10", "30"], selected)).toBe(true);
  });

  it("returns null for scopeType all; unfiled assets are still out of scope", () => {
    const selected = buildSelectedFolderIdSet({ scopeType: "all", selectedFolders: [] });
    expect(selected).toBeNull();
    expect(isAssetInApplicationScope([], selected)).toBe(false);
    expect(isAssetInApplicationScope(["30"], selected)).toBe(true);
  });
});

describe("isAssetInApplicationScope", () => {
  it("matches an asset in a sub-folder of a selected folder (the batch-route bug)", () => {
    const allowed = new Set(["10", "11"]);
    expect(isAssetInApplicationScope([new MuseDAMID(11)], allowed)).toBe(true);
    expect(isAssetInApplicationScope([new MuseDAMID(99)], allowed)).toBe(false);
    expect(isAssetInApplicationScope([], allowed)).toBe(false);
    expect(isAssetInApplicationScope([], null)).toBe(false);
    expect(isAssetInApplicationScope([new MuseDAMID(99)], null)).toBe(true);
  });
});
