import { fetchMetadataReviewAssets } from "@/app/(tagging)/tagging/review/metadata-actions";
import { defaultMetadataReviewFilters as filters } from "@/app/(tagging)/tagging/review/metadata-review-query";
import { beforeEach, expect, it, vi } from "vitest";
import { prediction } from "../development/metadata-preview/actions";
const mocks = vi.hoisted(() => ({
  groups: vi.fn(),
  rows: vi.fn(),
  context: vi.fn(),
  fields: vi.fn(),
  tags: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/app/(auth)/withAuth", () => ({
  withAuth: (fn: (c: unknown) => unknown) =>
    fn({ team: { id: 7, slug: "t/135" }, user: { id: 1 } }),
}));
vi.mock("@/app/(auth)/lib", () => ({ checkUserPermission: vi.fn() }));
vi.mock("@/musedam/metadata", () => ({
  fetchMetadataContext: mocks.context,
  fetchMetadataFieldDefinitions: mocks.fields,
  fetchMetadataValues: vi.fn(),
  applyMetadataPredictions: vi.fn(),
}));
vi.mock("@/prisma/prisma", () => ({
  default: {
    $queryRaw: mocks.tags,
    metadataAuditItem: { groupBy: mocks.groups, findMany: mocks.rows },
  },
}));
vi.mock("@/app/(tagging)/tagging/settings/lib", () => ({ getTaggingSettings: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
it("paginates materials and keeps their matching fields together, using one context per material", async () => {
  mocks.groups.mockResolvedValue([{ assetObjectId: 42 }, { assetObjectId: 43 }]);
  mocks.tags.mockResolvedValue([{ assetObjectId: 42 }]);
  mocks.rows.mockResolvedValue(
    [1, 2].map((id) => ({
      id,
      assetObjectId: 42,
      status: "pending",
      fieldId: "f",
      prediction,
      assetObject: { id: 42, slug: "a/42", name: "Poster", extra: {} },
      queueItem: { createdAt: new Date() },
    })),
  );
  mocks.context.mockResolvedValue({
    enabled: true,
    fields: [{ fieldId: "f", fieldVersion: 2, options: [{ id: "a" }] }],
  });
  mocks.fields.mockResolvedValue(new Map([["f", { enabled: true }]]));
  const result = await fetchMetadataReviewAssets(2, 40, filters);
  expect(result.total).toBe(2);
  expect(result.assets).toHaveLength(1);
  expect(result.assets[0].rows.map((r) => r.id)).toEqual([1, 2]);
  expect(result.assets[0].rows.every((r) => r.available)).toBe(true);
  expect(mocks.context).toHaveBeenCalledTimes(1);
  expect(mocks.fields).toHaveBeenCalledTimes(1);
  expect(result.assets[0].rows[0].fieldStatus).toBeUndefined();
  expect(mocks.groups.mock.calls[0][0]).toMatchObject({ where: { teamId: 7 } });
  expect(mocks.tags.mock.calls[0][0].values.slice(-2)).toEqual([40, 40]);
  expect(mocks.rows.mock.calls[0][0].where).toMatchObject({
    teamId: 7,
    assetObjectId: { in: [42] },
  });
});
it("does not query other asset records when the page is empty and rejects unsupported page sizes", async () => {
  mocks.groups.mockResolvedValue([]);
  expect((await fetchMetadataReviewAssets(1, 40, filters)).assets).toEqual([]);
  expect(mocks.rows).not.toHaveBeenCalled();
  await expect(fetchMetadataReviewAssets(1, 10000, filters)).rejects.toThrow("Invalid query");
});
it("searches existing tag paths with literal wildcard escaping and keeps both queries team-scoped", async () => {
  mocks.tags.mockResolvedValue([{ id: 42 }]);
  mocks.groups.mockResolvedValue([]);
  await fetchMetadataReviewAssets(1, 40, { ...filters, search: "100%_tag" });
  expect(mocks.tags.mock.calls[0][0].values).toEqual([7, "%100\\%\\_tag%"]);
  const where = mocks.groups.mock.calls[0][0].where;
  expect(where.teamId).toBe(7);
  expect(where.AND[0].OR).toContainEqual({ assetObjectId: { in: [42] } });
});

it("annotates current field status without changing the prediction or audit status", async () => {
  mocks.groups.mockResolvedValue([{ assetObjectId: 42 }]);
  mocks.tags.mockResolvedValue([{ assetObjectId: 42 }]);
  mocks.rows.mockResolvedValue(["disabled", "missing", "active"].map((fieldId, index) => ({
    id: index + 1,
    fieldId,
    assetObjectId: 42,
    status: "approved",
    prediction: { ...prediction, fieldId },
    assetObject: { id: 42, slug: "a/42", name: "Poster", extra: {} },
    queueItem: { createdAt: new Date() },
  })));
  mocks.context.mockResolvedValue({ enabled: true, fields: [] });
  mocks.fields.mockResolvedValue(new Map([
    ["disabled", { enabled: false }],
    ["active", { enabled: true }],
  ]));
  const result = await fetchMetadataReviewAssets(1, 20, { ...filters, status: "approved" });
  expect(result.assets[0].rows.map((row) => [row.status, row.prediction.fieldId, row.fieldStatus])).toEqual([
    ["approved", "disabled", "disabled"],
    ["approved", "missing", "missing"],
    ["approved", "active", undefined],
  ]);

  mocks.fields.mockRejectedValueOnce(new Error("API unavailable"));
  const withoutFieldDefinitions = await fetchMetadataReviewAssets(1, 20, filters);
  expect(withoutFieldDefinitions.assets[0].rows.every((row) => row.fieldStatus === undefined)).toBe(true);
});
