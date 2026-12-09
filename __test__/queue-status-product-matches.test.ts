// @vitest-environment node

import type { TaggingProductBestMatch } from "@/prisma/client";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findQueueItem: vi.fn(),
  findProductTags: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/app/(auth)/withAuth", () => ({
  withAuth: (fn: (args: { team: { id: number } }) => unknown) => fn({ team: { id: 7 } }),
}));
vi.mock("@/prisma/prisma", () => ({
  default: {
    taggingQueueItem: { findFirst: mocks.findQueueItem },
    assetProductTag: { findMany: mocks.findProductTags },
  },
}));
vi.mock("@/app/(tagging)/queue-estimate", () => ({ getQueueWaitEstimate: vi.fn() }));
vi.mock("@/lib/feature-library-server", () => ({
  getFeatureLibraryFeaturesFromRequest: () => ({
    featureLibrary: true,
    featureBrand: false,
    featureIp: false,
    featureProduct: true,
    featurePerson: false,
  }),
}));

import { GET } from "@/app/(tagging)/api/tagging/queue-status/[queueItemId]/route";

// 同一检测框只保留最高分商品，独立商品需放在不同检测框
function product(assetProductId: string, confidence: number, detectionIndex = 0): TaggingProductBestMatch {
  return {
    assetProductId,
    productName: assetProductId,
    productTypeId: null,
    productTypeName: "Product",
    description: "",
    generalCategory: "",
    similarity: confidence / 100,
    confidence,
    detectionIndex,
    imageSimilarity: confidence / 100,
    descriptionSimilarity: 0,
    recommendedTags: [],
  };
}

async function responseData(matches: TaggingProductBestMatch[]) {
  mocks.findQueueItem.mockResolvedValue({
    id: 42,
    teamId: 7,
    status: "completed",
    result: {
      productRecommendation: {
        bestMatch: product("legacy-alias", 99),
        matches,
        noConfidentMatch: matches.length === 0,
        recommendedTags: [],
      },
    },
  });
  const response = await GET(new NextRequest("http://localhost/api/tagging/queue-status/42"), {
    params: Promise.resolve({ queueItemId: "42" }),
  });
  return response.json();
}

describe("queue status product tag associations", () => {
  beforeEach(() => vi.clearAllMocks());

  it("loads tags for every accepted product and keeps their product associations in the response", async () => {
    mocks.findProductTags.mockResolvedValue([
      { assetProductId: "phone", assetTagId: 10, tagPath: ["Shared"] },
      { assetProductId: "headphones", assetTagId: 10, tagPath: ["Shared"] },
      { assetProductId: "headphones", assetTagId: 20, tagPath: ["Headphones"] },
    ]);
    const result = await responseData([
      product("phone", 92, 0),
      product("headphones", 60, 1),
      product("weak", 59, 2),
    ]);

    expect(result.success).toBe(true);
    expect(mocks.findProductTags).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assetProductId: { in: ["phone", "headphones"] }, assetTagId: { not: null }, assetTag: { teamId: 7, deletedAt: null }, assetProduct: { teamId: 7 } },
      }),
    );
    expect(result.data.productLinkedTags).toEqual([
      { assetProductId: "phone", assetTagId: 10, tagPath: ["Shared"] },
      { assetProductId: "headphones", assetTagId: 10, tagPath: ["Shared"] },
      { assetProductId: "headphones", assetTagId: 20, tagPath: ["Headphones"] },
    ]);
  });

  it("does not query or show legacy product tags when the accepted list is explicitly empty", async () => {
    const result = await responseData([]);
    expect(mocks.findProductTags).not.toHaveBeenCalled();
    expect(result.data.productLinkedTags).toEqual([]);
  });
});
