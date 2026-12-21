"use server";
import { withAuth } from "@/app/(auth)/withAuth";
import { getBrandRecommendationFromQueueResult } from "@/app/(tagging)/brand-recommendation";
import { recordContentOnlyRejectionFeedbackBatch } from "@/app/(tagging)/evidence-policy-server";
import { getIpRecommendationFromQueueResult } from "@/app/(tagging)/ip-recommendation";
import { recordKeywordRejectionFeedbackBatch } from "@/app/(tagging)/keyword-feedback";
import { getPersonRecommendationFromQueueResult } from "@/app/(tagging)/person-recommendation";
import { getProductRecommendationFromQueueResult } from "@/app/(tagging)/product-recommendation";
import {
  FeatureLibraryFeatures,
  filterFeatureLibraryRecommendations,
  isFeatureTypeEnabled,
} from "@/lib/feature-library";
import { getServerFeatureLibraryFeatures } from "@/lib/feature-library-server";
import { ServerActionResult } from "@/lib/serverAction";
import { idToSlug, slugToId } from "@/lib/slug";
import { getFeatureThresholds } from "@/lib/tagging/feature-threshold-settings";
import { rethresholdFeatures } from "@/lib/tagging/rethreshold-features";
import { buildParentSelect, buildTagNamePath, TagWithParentChain } from "@/lib/tagging/tag-level";
import { retrieveTeamCredentials } from "@/musedam/apiKey";
import {
  batchSyncAssetThumbnails,
  bindFeatureMaterialToMuseDAM,
  bindFeatureMaterialsToMuseDAM,
  getFeatureByAssetFromMuseDAM,
  setAssetTagsToMuseDAM,
  setAssetsTagsItemsToMuseDAM,
  syncSingleAssetFromMuseDAM,
} from "@/musedam/assets";
import { requestMuseDAMAPI } from "@/musedam/lib";
import { fetchMetadataFieldDefinitions } from "@/musedam/metadata";
import type { MuseDAMMaterialFeatureSnapshot } from "@/musedam/query-features-by-materials-types";
import { MuseDAMID } from "@/musedam/types";
import {
  AssetObject,
  AssetObjectTags,
  Prisma,
  TaggingAuditItem,
  TaggingAuditStatus,
  TaggingQueueItem,
  TaggingQueueItemResult,
} from "@/prisma/client";
import prisma from "@/prisma/prisma";
import {
  createFeatureReviewSnapshot,
  isScopedFeatureReviewComplete,
  FEATURE_REVIEW_CHANGED,
  featureKey,
  getFeatureReviewVersion,
  getReviewedFeatureResult,
  getReviewedManualFeatures,
  hydrateReviewFeatures,
  mergeManualReviewFeatures,
  selectReviewFeatures,
  type FeatureReviewVersions,
  type FeatureThumbnails,
  type ReviewFeatureSearchResult,
  type ReviewFeatureType,
} from "./feature-review";
import {
  loadFeatureThumbnails,
  loadManualReviewFeatures,
  loadReviewFeatureLibrary,
  searchReviewFeatureLibrary,
} from "./feature-review-server";
import { getMetadataFieldStatus, type MetadataFieldStatus } from "./metadata-field-status";
import { createTagReviewSnapshot, mergeAppliedBy, readAppliedBy, REVIEW_ITEMS_CHANGED } from "./tag-review";

import { attachReviewQueues, reviewQueueItemsQuery } from "./review-list-data";
import {
  compareQueueSortTimes,
  pushReviewTimeFilters,
  reviewListOrderSql,
  type ReviewSortField,
  type ReviewSortOrder,
  type ReviewTimeRange,
} from "./review-time-sort";

export type ReviewAvailableFeatureIds = {
  brand: string[];
  ip: string[];
  product: string[];
  person: string[];
};

function hasEnabledFeatureRecommendation(
  result: Prisma.JsonValue,
  features: FeatureLibraryFeatures,
) {
  return Boolean(
    (features.featureBrand && getBrandRecommendationFromQueueResult(result)) ||
      (features.featureIp && getIpRecommendationFromQueueResult(result)) ||
      (features.featureProduct && getProductRecommendationFromQueueResult(result)) ||
      (features.featurePerson && getPersonRecommendationFromQueueResult(result)),
  );
}

/** 列表里会展示的审核项：标签还在，或当前启用的特征库在打标结果里有推荐。 */
function isDisplayedAuditItem(
  item: { leafTagId: number | null; tagPath: Prisma.JsonValue },
  queueResult: Prisma.JsonValue | null | undefined,
  features: FeatureLibraryFeatures,
) {
  // 标签树变更后 leafTagId 会被置空，但 tagPath 快照仍在，历史记录照常展示（只读，无法再应用）
  const hasTagPathSnapshot = Array.isArray(item.tagPath) && item.tagPath.length > 0;
  return (
    item.leafTagId != null ||
    hasTagPathSnapshot ||
    hasEnabledFeatureRecommendation(queueResult ?? null, features)
  );
}

/**
 * 与 isDisplayedAuditItem 同一条件，给计数和分页用。
 * 别名固定为审核项 a、打标任务 q。
 */
function displayedAuditItemSql(features: FeatureLibraryFeatures): Prisma.Sql {
  const featureClauses: Prisma.Sql[] = [];
  if (features.featureBrand) {
    featureClauses.push(Prisma.sql`jsonb_typeof(q."result"->'brandRecommendation') = 'object'`);
  }
  if (features.featureIp) {
    featureClauses.push(Prisma.sql`jsonb_typeof(q."result"->'ipRecommendation') = 'object'`);
  }
  if (features.featureProduct) {
    featureClauses.push(Prisma.sql`jsonb_typeof(q."result"->'productRecommendation') = 'object'`);
  }
  if (features.featurePerson) {
    featureClauses.push(Prisma.sql`jsonb_typeof(q."result"->'personRecommendation') = 'object'`);
  }
  const tagClause = Prisma.sql`(a."leafTagId" IS NOT NULL OR jsonb_array_length(a."tagPath") > 0)`;
  if (featureClauses.length === 0) {
    return tagClause;
  }
  return Prisma.sql`(${tagClause} OR ${Prisma.join(featureClauses, " OR ")})`;
}

// 辅助函数：从 MuseDAM 标签构建 AssetObjectTags
async function buildAssetObjectTags(
  musedamTags: { id: MuseDAMID; name: string }[],
): Promise<AssetObjectTags> {
  const tagSlugs = musedamTags.map(({ id: musedamTagId }) => idToSlug("assetTag", musedamTagId));
  const fields = { id: true, slug: true, name: true } as const;
  const assetTags = await prisma.assetTag.findMany({
    where: { deletedAt: null, slug: { in: tagSlugs } },
    // 向上取完整祖先链（MAX_TAG_LEVEL - 1 层）以拼出完整 tagPath；动态深度无法推导类型，按 fields 声明
    select: { ...fields, ...buildParentSelect(fields) } as typeof fields,
  });
  return (assetTags as TagWithParentChain<{ id: number; slug: string | null; name: string }>[]).map(
    (tag) => ({
      tagId: tag.id,
      tagSlug: tag.slug!, // 因为有 where { slug }，这里不可能为空
      tagPath: buildTagNamePath(tag),
    }),
  );
}

export type AssetWithAuditItemsBatch = {
  metadataReviews?: {
    id: number;
    fieldStatus?: MetadataFieldStatus;
    status: TaggingAuditStatus;
    prediction: import("@/lib/metadata/types").MetadataPrediction;
  }[];
  assetObject: AssetObject;
  existingFeatures: MuseDAMMaterialFeatureSnapshot[];
  availableFeatureIds: ReviewAvailableFeatureIds;
  featureThumbnails: FeatureThumbnails;
  batch: {
    queueItem: TaggingQueueItem;
    reviewSummary?: { reviewed: boolean; approved: number; rejected: number };
    taggingAuditItems: (Omit<TaggingAuditItem, "tagPath"> & {
      tagPath: string[];
      /** Soft-deleted or missing from the tag tree; shown after review completes. */
      tagDeleted?: boolean;
    })[];
  }[];
  onSuccess?: () => void;
};

/** Writable MuseDAM tags vs recommendations that left the local tag tree. */
async function resolveApprovedMuseDAMTags({
  teamId,
  combinedApprovedTagIds,
}: {
  teamId: number;
  combinedApprovedTagIds: number[];
}): Promise<{
  writableTags: Array<{ id: number; slug: string }>;
  musedamTagIds: MuseDAMID[];
  skippedDeletedTagIds: number[];
}> {
  if (combinedApprovedTagIds.length === 0) {
    return { writableTags: [], musedamTagIds: [], skippedDeletedTagIds: [] };
  }
  const tags = await prisma.assetTag.findMany({
    where: { teamId, id: { in: combinedApprovedTagIds } },
    select: { id: true, slug: true, deletedAt: true },
  });
  const byId = new Map(tags.map((tag) => [tag.id, tag]));
  const writableTags: Array<{ id: number; slug: string }> = [];
  const skippedDeletedTagIds: number[] = [];
  for (const id of new Set(combinedApprovedTagIds)) {
    const tag = byId.get(id);
    if (!tag || tag.deletedAt != null || !tag.slug) {
      skippedDeletedTagIds.push(id);
      continue;
    }
    writableTags.push({ id: tag.id, slug: tag.slug });
  }
  return {
    writableTags,
    musedamTagIds: Array.from(
      new Set(writableTags.map((tag) => slugToId("assetTag", tag.slug))),
    ),
    skippedDeletedTagIds,
  };
}

type BatchApproveAssetRef = Pick<AssetObject, "id" | "slug"> & {
  featureReviewVersions: FeatureReviewVersions;
  rejectedFeatureKeys: string[];
  manualFeatureKeys?: string[];
  manualTagIds?: number[];
};

export type ReviewTagSearchResult = { id: number; tagPath: string[] };

export type ReviewTagNode = {
  id: number;
  parentId: number | null;
  name: string;
  selectable: boolean;
};

/** Include structural parents so every selectable tag is reachable in the hierarchy. */
export async function fetchReviewTagTreeAction(): Promise<ServerActionResult<ReviewTagNode[]>> {
  return withAuth(async ({ team: { id: teamId } }) => {
    const tags = await prisma.assetTag.findMany({
      where: { deletedAt: null, teamId },
      select: { id: true, parentId: true, name: true, slug: true },
      orderBy: [{ sort: "asc" }, { id: "asc" }],
    });
    return {
      success: true,
      data: tags.map(({ slug, ...tag }) => ({ ...tag, selectable: slug !== null })),
    };
  });
}

async function validateManualTagIds(teamId: number, ids: number[]) {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return [];
  if (uniqueIds.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error("Invalid manual tags");
  const tags = await prisma.assetTag.findMany({
    where: { deletedAt: null, teamId, id: { in: uniqueIds }, slug: { not: null } },
    select: { id: true },
  });
  if (tags.length !== uniqueIds.length)
    throw new Error("Selected tags changed. Please select them again.");
  return tags.map(({ id }) => id);
}

/** Search the enabled feature libraries so a reviewer can add a feature the AI missed. */
export async function searchReviewFeaturesAction({
  query,
  featureType,
}: {
  query: string;
  featureType?: ReviewFeatureType;
}): Promise<ServerActionResult<ReviewFeatureSearchResult[]>> {
  return withAuth(async ({ team: { id: teamId } }) => {
    const featureLibraryFeatures = await getServerFeatureLibraryFeatures();
    const features = await searchReviewFeatureLibrary(
      teamId,
      query,
      featureLibraryFeatures,
      featureType,
    );
    return { success: true, data: features };
  });
}

export async function fetchAssetsWithAuditItems(
  page: number = 1,
  limit: number = 10,
  statusFilter?: TaggingAuditStatus,
  confidenceFilter?: "high" | "medium" | "low",
  searchQuery?: string,
  timeFilter?: ReviewTimeRange,
  windowOffset: number = 0,
  windowLimit?: number,
  content: "all" | "tags" | "features" = "all",
  /** ISO time; only audit items created at or before it are listed. */
  createdBefore?: string,
  completedTimeFilter?: ReviewTimeRange,
  sortField: ReviewSortField = "initiated",
  sortOrder: ReviewSortOrder = "desc",
): Promise<
  ServerActionResult<{
    assets: AssetWithAuditItemsBatch[];
    total: number;
    hasMore: boolean;
    currentPage: number;
    totalPages: number;
    nextWindowOffset: number | null;
  }>
> {
  return withAuth(async ({ team: { id: teamId, slug: teamSlug } }) => {
    try {
      const featureLibraryFeatures = await getServerFeatureLibraryFeatures();
      const hasEnabledFeatures =
        featureLibraryFeatures.featureBrand ||
        featureLibraryFeatures.featureIp ||
        featureLibraryFeatures.featureProduct ||
        featureLibraryFeatures.featurePerson;
      page = Math.max(1, Math.floor(page) || 1);
      limit = Math.min(100, Math.max(1, Math.floor(limit) || 10));
      windowOffset = Math.min(limit, Math.max(0, Math.floor(windowOffset) || 0));
      const take = Math.min(
        limit - windowOffset,
        Math.max(1, Math.floor(windowLimit ?? limit) || 10),
      );
      const offset = (page - 1) * limit + windowOffset;

      // 审核项筛选条件，直接拼成 SQL：Prisma 的 distinct 是在内存里去重的，
      // 会把团队全部审核项拉出来两遍（算总数、取当前页），数据量大时非常慢。
      const conditions: Prisma.Sql[] = [
        Prisma.sql`a."teamId" = ${teamId}`,
        Prisma.sql`a."assetObjectId" IS NOT NULL`,
        Prisma.sql`a."queueItemId" IS NOT NULL`,
      ];
      // 和列表组装用同一条「能展示」条件，避免标签被清空后总数仍把这些素材算进去
      conditions.push(
        Prisma.sql`(a."isMetadata" OR ${displayedAuditItemSql(featureLibraryFeatures)})`,
      );
      const scopedFeatureReviewComplete = Prisma.sql`(q."extra"->'featureReview'->'scoped' = 'true'::jsonb AND (q."extra"->'featureReview'->>'runStartedAt')::timestamp IS NOT DISTINCT FROM q."startsAt")`;
      if (content === "tags") {
        conditions.push(
          Prisma.sql`NOT a."isMetadata" AND (a."leafTagId" IS NOT NULL OR jsonb_array_length(a."tagPath") > 0)`,
        );
      } else if (content === "features") {
        // Reuse the enabled-library predicate without its tag branch.
        const featureOnly = Prisma.sql`(${displayedAuditItemSql(featureLibraryFeatures)})`;
        conditions.push(Prisma.sql`NOT a."isMetadata" AND ${featureOnly} AND (
          ${featureLibraryFeatures.featureBrand} AND jsonb_typeof(q."result"->'brandRecommendation') = 'object'
          OR ${featureLibraryFeatures.featureIp} AND jsonb_typeof(q."result"->'ipRecommendation') = 'object'
          OR ${featureLibraryFeatures.featureProduct} AND jsonb_typeof(q."result"->'productRecommendation') = 'object'
          OR ${featureLibraryFeatures.featurePerson} AND jsonb_typeof(q."result"->'personRecommendation') = 'object'
        )`);
        if (statusFilter === "pending")
          conditions.push(Prisma.sql`NOT COALESCE(${scopedFeatureReviewComplete}, false)`);
        conditions.push(
          Prisma.sql`(NOT COALESCE(${scopedFeatureReviewComplete}, false) OR (a."leafTagId" IS NULL AND jsonb_array_length(a."tagPath") = 0) OR NOT EXISTS (SELECT 1 FROM "TaggingAuditItem" carrier WHERE carrier."queueItemId" = q."id" AND carrier."teamId" = ${teamId} AND carrier."leafTagId" IS NULL AND jsonb_array_length(carrier."tagPath") = 0))`,
        );
      }

      // “全部”保留已删除素材作为可追溯记录，普通拒绝项仍按原规则排除。
      conditions.push(
        statusFilter
          ? Prisma.sql`a."status" = ${statusFilter}::"TaggingAuditStatus"`
          : Prisma.sql`(a."status" <> 'rejected'::"TaggingAuditStatus" OR EXISTS (
              SELECT 1 FROM "AssetObject" deleted_asset
              WHERE deleted_asset."id" = a."assetObjectId"
                AND deleted_asset."teamId" = ${teamId}
                AND deleted_asset."extra"->'reviewAssetDeleted' = 'true'::jsonb
            ))`,
      );

      switch (confidenceFilter) {
        case "high":
          conditions.push(Prisma.sql`a."score" >= 80`);
          break;
        case "medium":
          conditions.push(Prisma.sql`a."score" >= 70 AND a."score" < 80`);
          break;
        case "low":
          conditions.push(Prisma.sql`a."score" < 70`);
          break;
      }

      if (searchQuery) {
        const pattern = `%${searchQuery}%`;
        conditions.push(Prisma.sql`EXISTS (
          SELECT 1 FROM "AssetObject" o
          WHERE o."id" = a."assetObjectId"
            AND (o."name" ILIKE ${pattern}
              OR o."description" ILIKE ${pattern}
              OR o."materializedPath" ILIKE ${pattern})
        )`);
      }

      pushReviewTimeFilters(conditions, timeFilter, completedTimeFilter);
      const listOrderSql = reviewListOrderSql(
        sortField === "completed" ? "completed" : "initiated",
        sortOrder === "asc" ? "asc" : "desc",
      );
      if (createdBefore !== undefined) {
        const cutoff = new Date(createdBefore);
        if (Number.isNaN(cutoff.getTime())) throw new Error("Invalid createdBefore");
        conditions.push(Prisma.sql`a."createdAt" <= ${cutoff}`);
      }

      // 见 dashboard/actions.ts：整条 SQL 用 Prisma.sql 拼好后再传给 $queryRaw
      const whereSql = Prisma.join(conditions, " AND ");
      const reviewItems = Prisma.sql`WITH review_items AS (
        SELECT "teamId", "assetObjectId", "queueItemId", "status", "score", "leafTagId", "tagPath", false AS "isMetadata", "createdAt"
        FROM "TaggingAuditItem" WHERE "teamId" = ${teamId}
        UNION ALL
        SELECT "teamId", "assetObjectId", "queueItemId", "status", ("prediction"->>'score')::integer AS "score", NULL::integer AS "leafTagId", '[]'::jsonb AS "tagPath", true AS "isMetadata", "createdAt"
        FROM "MetadataAuditItem" WHERE "teamId" = ${teamId}
      )`;
      const [[{ count }], pageRows] = await Promise.all([
        prisma.$queryRaw<[{ count: bigint }]>(
          Prisma.sql`
          ${reviewItems}
          SELECT COUNT(DISTINCT a."assetObjectId") AS count
          FROM review_items a
          JOIN "TaggingQueueItem" q ON q."id" = a."queueItemId"
          WHERE ${whereSql}
        `,
        ),
        // 每个资产按其最新一次打标任务的时间倒序（与原来按 queueItem.createdAt 倒序后
        // 取每个资产首条的语义一致），assetObjectId 作次序键保证翻页稳定。
        prisma.$queryRaw<{ assetObjectId: number }[]>(
          Prisma.sql`
          ${reviewItems}
          SELECT a."assetObjectId"
          FROM review_items a
          JOIN "TaggingQueueItem" q ON q."id" = a."queueItemId"
          WHERE ${whereSql}
          GROUP BY a."assetObjectId"
          ORDER BY ${listOrderSql}
          LIMIT ${take} OFFSET ${offset}
        `,
        ),
      ]);
      const totalCount = Number(count);
      const assetObjectIds = pageRows.map((row) => row.assetObjectId);

      const totalPages = Math.ceil(totalCount / limit);
      const hasMore = page < totalPages;
      const consumed = windowOffset + pageRows.length;
      const nextWindowOffset =
        consumed < Math.min(limit, Math.max(0, totalCount - (page - 1) * limit)) ? consumed : null;

      if (assetObjectIds.length === 0) {
        return {
          success: true,
          data: {
            assets: [],
            total: totalCount,
            hasMore: false,
            currentPage: page,
            totalPages,
            nextWindowOffset: null,
          },
        };
      }

      // assetIds 已经过滤好，也限制了数量，这里可以直接使用了
      const assetRows = await prisma.assetObject.findMany({
        where: { teamId, id: { in: assetObjectIds } },
        include: {
          metadataAuditItems: {
            where: { status: statusFilter ?? { not: "rejected" } },
            orderBy: { createdAt: "desc" },
          },
          taggingAuditItems: {
            where: { teamId },
            orderBy: [{ score: "desc" }, { createdAt: "desc" }],
          },
        },
      });
      const queueIds = [
        ...new Set(
          assetRows.flatMap((asset) =>
            asset.taggingAuditItems.flatMap((audit) =>
              audit.queueItemId === null ? [] : [audit.queueItemId],
            ),
          ),
        ),
      ];
      const queues = queueIds.length
        ? await prisma.$queryRaw<TaggingQueueItem[]>(reviewQueueItemsQuery(teamId, queueIds))
        : [];
      const assetObjects = attachReviewQueues(assetRows, queues);

      const team = { id: teamId, slug: teamSlug };
      const metadataFieldsPromise =
        content === "all" && assetRows.some((asset) => asset.metadataAuditItems?.length)
          ? fetchMetadataFieldDefinitions(team).catch(() => undefined)
          : undefined;
      // 批量同步资产缩略图URL（防止签名过期）
      const materialIdByAssetObjectId = new Map<number, MuseDAMID>();
      if (hasEnabledFeatures) {
        for (const asset of assetObjects) {
          try {
            materialIdByAssetObjectId.set(asset.id, slugToId("assetObject", asset.slug));
          } catch {
            /* Local test inputs have no MuseDAM material ID. */
          }
        }
      }
      const existingFeaturesPromise =
        hasEnabledFeatures && materialIdByAssetObjectId.size
          ? getFeatureByAssetFromMuseDAM({
              team,
              materialIds: [...materialIdByAssetObjectId.values()],
            }).catch((error) => {
              console.error("批量获取资产已有特征失败:", error);
              return [];
            })
          : Promise.resolve([]);
      const musedamAssetIds = assetObjects
        .map((assetObject) => {
          try {
            return slugToId("assetObject", assetObject.slug);
          } catch {
            return null;
          }
        })
        .filter((id): id is NonNullable<typeof id> => id !== null);

      if (musedamAssetIds.length > 0) {
        await batchSyncAssetThumbnails({
          musedamAssetIds,
          team,
        }).catch((error) => {
          // 同步失败不影响主流程，只记录错误
          console.error("批量同步资产缩略图失败:", error);
        });
      }

      // 缩略图同步只改了 extra，这里只重新读 extra 合并回去，不再把审核项和任务结果整体重查一遍
      const syncedExtraById =
        musedamAssetIds.length > 0
          ? new Map(
              (
                await prisma.assetObject.findMany({
                  where: { teamId, id: { in: assetObjectIds } },
                  select: { id: true, extra: true },
                })
              ).map(({ id, extra }) => [id, extra]),
            )
          : new Map<number, Prisma.JsonValue>();
      const assetObjectsById = new Map(
        assetObjects.map((assetObject) => [
          assetObject.id,
          syncedExtraById.has(assetObject.id)
            ? { ...assetObject, extra: syncedExtraById.get(assetObject.id)! }
            : assetObject,
        ]),
      );

      // 按照分页查询的顺序组装资产列表
      const updatedAssetObjects = assetObjectIds
        .map((id) => assetObjectsById.get(id))
        .filter(
          (assetObject): assetObject is NonNullable<typeof assetObject> =>
            assetObject !== undefined,
        );

      const thresholds = await getFeatureThresholds(teamId);
      const pendingQueueIds = new Set(
        updatedAssetObjects.flatMap((asset) =>
          asset.taggingAuditItems
            .filter((audit) => audit.status === "pending")
            .map((audit) => audit.queueItemId),
        ),
      );
      for (const queue of queues) {
        if (pendingQueueIds.has(queue.id))
          queue.result = rethresholdFeatures(queue.result, thresholds) as Prisma.JsonObject;
      }
      const featureLibrary = await loadReviewFeatureLibrary(
        teamId,
        queues.map((queue) => queue.result),
        featureLibraryFeatures,
      );
      const availableFeatureIds: ReviewAvailableFeatureIds = {
        brand: [],
        ip: [],
        product: [],
        person: [],
      };
      for (const feature of featureLibrary.values())
        availableFeatureIds[feature.featureType].push(feature.id);
      // 识别出的特征 + 已应用审核里手动添加的特征，首图一次性签好，前端不再逐个请求
      const thumbnailIds: Record<ReviewFeatureType, string[]> = {
        brand: [...availableFeatureIds.brand],
        ip: [...availableFeatureIds.ip],
        product: [...availableFeatureIds.product],
        person: [...availableFeatureIds.person],
      };
      for (const asset of updatedAssetObjects) {
        for (const { queueItem } of asset.taggingAuditItems) {
          for (const feature of queueItem ? getReviewedManualFeatures(queueItem.extra) : []) {
            thumbnailIds[feature.featureType]?.push(feature.id);
          }
        }
      }
      const featureThumbnails = await loadFeatureThumbnails(thumbnailIds);

      const featuresByMaterialId = new Map<number, MuseDAMMaterialFeatureSnapshot[]>();
      for (const entry of await existingFeaturesPromise) {
        featuresByMaterialId.set(
          entry.materialId,
          (entry.features ?? []).filter((feature) =>
            isFeatureTypeEnabled(featureLibraryFeatures, feature.featureType),
          ),
        );
      }

      const results: AssetWithAuditItemsBatch[] = [];

      const leafTagIdsForDeleteCheck = [
        ...new Set(
          updatedAssetObjects.flatMap((asset) =>
            asset.taggingAuditItems.flatMap((item) =>
              item.leafTagId === null ? [] : [item.leafTagId],
            ),
          ),
        ),
      ];
      const deletedLeafTagIds = new Set(
        leafTagIdsForDeleteCheck.length === 0
          ? []
          : (
              await prisma.assetTag.findMany({
                where: {
                  teamId,
                  id: { in: leafTagIdsForDeleteCheck },
                  deletedAt: { not: null },
                },
                select: { id: true },
              })
            ).map((tag) => tag.id),
      );

      const updatedById = new Map(updatedAssetObjects.map((asset) => [asset.id, asset]));
      const metadataFields = await metadataFieldsPromise;
      for (const assetObjectId of assetObjectIds) {
        const assetObject = updatedById.get(assetObjectId);
        if (!assetObject) continue;
        const { taggingAuditItems, ...assetRecord } = assetObject;
        const batch: AssetWithAuditItemsBatch["batch"] = [];
        for (const { queueItem, tagPath, ...taggingAuditItem } of taggingAuditItems) {
          if (!queueItem) continue;
          if (content === "tags" && !(Array.isArray(tagPath) && tagPath.length) && taggingAuditItem.leafTagId === null)
            continue;
          if (
            content === "features" &&
            (!hasEnabledFeatureRecommendation(queueItem.result, featureLibraryFeatures) ||
              (statusFilter === "pending" &&
                isScopedFeatureReviewComplete(queueItem)))
          )
            continue;
          if (content === "features" && isScopedFeatureReviewComplete(queueItem)
            && (taggingAuditItem.leafTagId !== null || (Array.isArray(tagPath) && tagPath.length > 0))
            && taggingAuditItems.some(row => row.queueItem?.id === queueItem.id && row.leafTagId === null && Array.isArray(row.tagPath) && row.tagPath.length === 0)) continue;
          if (
            !isDisplayedAuditItem(
              { ...taggingAuditItem, tagPath: tagPath as Prisma.JsonValue },
              queueItem.result,
              featureLibraryFeatures,
            )
          ) {
            continue;
          }

          let group = batch.find((group) => group.queueItem.id === queueItem.id);
          if (!group) {
            group = {
              queueItem: {
                ...queueItem,
                result: filterFeatureLibraryRecommendations(
                  !isScopedFeatureReviewComplete(queueItem) &&
                    taggingAuditItems.some(
                      (item) => item.queueItem?.id === queueItem.id && item.status === "pending",
                    )
                    ? hydrateReviewFeatures(queueItem.result, featureLibrary)
                    : getReviewedFeatureResult(queueItem.result, queueItem.extra),
                  featureLibraryFeatures,
                ) as Prisma.JsonObject,
              },
              taggingAuditItems: [],
            };
            batch.push(group);
          }
          const pathSnapshot = Array.isArray(tagPath) && tagPath.length > 0;
          group.taggingAuditItems.push({
            tagPath: tagPath as string[],
            ...taggingAuditItem,
            tagDeleted:
              taggingAuditItem.leafTagId === null
                ? pathSnapshot
                : deletedLeafTagIds.has(taggingAuditItem.leafTagId),
          });
        }
        // rejected 审核项的取舍：这一批还有 pending 项（尚未应用）时保留，前端以虚线展示、可点对勾恢复；
        // 这一批已经应用过（没有 pending 项）时剔除，避免历史上早已拒绝的标签再冒出来。
        for (const group of batch) {
          // Count before hiding historical rejected tags so the summary stays accurate.
          group.reviewSummary = {
            reviewed:
              group.taggingAuditItems.length > 0 &&
              group.taggingAuditItems.every((item) => item.status !== "pending"),
            approved: group.taggingAuditItems.filter(
              (item) => item.tagPath.length > 0 && item.status === "approved",
            ).length,
            rejected: group.taggingAuditItems.filter(
              (item) => item.tagPath.length > 0 && item.status === "rejected",
            ).length,
          };
          const hasPending = group.taggingAuditItems.some((item) => item.status === "pending");
          const sourceDeleted =
            (assetObject.extra as Prisma.JsonObject)?.reviewAssetDeleted === true;
          if (!hasPending && statusFilter !== "rejected" && !sourceDeleted) {
            group.taggingAuditItems = group.taggingAuditItems.filter(
              (item) => item.status !== "rejected",
            );
          }
        }
        // 过滤掉没有审核项的 batch（所有审核项都被过滤掉了）
        const filteredBatch = batch.filter((group) => group.taggingAuditItems.length > 0);

        // 同一资产内多批次与列表排序字段/方向一致
        filteredBatch.sort((a, b) =>
          compareQueueSortTimes(a.queueItem, b.queueItem, sortField, sortOrder),
        );

        // const finalBatch = filteredBatch;

        // 只有当有有效的 batch 时才添加到结果中
        if (filteredBatch.length > 0 || assetObject.metadataAuditItems?.length) {
          const materialId = materialIdByAssetObjectId.get(assetObject.id);
          const existingFeatures =
            hasEnabledFeatures && materialId !== undefined
              ? (featuresByMaterialId.get(Number(materialId.toString())) ?? [])
              : [];

          results.push({
            // Do not serialize the entire joined audit/queue graph again inside the asset.
            assetObject: assetRecord,
            existingFeatures,
            availableFeatureIds,
            featureThumbnails,
            batch: filteredBatch.map((group) =>
              content === "features"
                ? {
                    ...group,
                    taggingAuditItems: group.taggingAuditItems.map((item) => ({
                      ...item,
                      tagPath: [],
                    })),
                  }
                : group,
            ),
            metadataReviews: (content === "all" ? assetObject.metadataAuditItems || [] : []).map(
              (item) => ({
                id: item.id,
                status: item.status,
                fieldStatus: getMetadataFieldStatus(metadataFields, item.fieldId),
                prediction:
                  item.prediction as unknown as import("@/lib/metadata/types").MetadataPrediction,
              }),
            ),
          });
        }
      }

      return {
        success: true,
        data: {
          assets: results,
          total: totalCount,
          hasMore,
          currentPage: page,
          totalPages,
          nextWindowOffset,
        },
      };
    } catch (error) {
      console.error("获取审核资产失败:", error);
      return {
        success: false,
        message: "获取审核数据失败",
      };
    }
  });
}

export async function approveAuditItemsAction({
  assetSlug,
  auditItems,
  featureReviewVersions,
  rejectedFeatureKeys = [],
  manualFeatureKeys = [],
  manualTagIds = [],
  append = true,
  contentScope = "all",
  rejectFeatures = false,
}: {
  contentScope?: "all" | "tags" | "features";
  rejectFeatures?: boolean;
  assetSlug: string;
  auditItems: { id: number; leafTagId: number | null; status: TaggingAuditStatus }[];
  featureReviewVersions: FeatureReviewVersions;
  rejectedFeatureKeys?: string[];
  manualFeatureKeys?: string[];
  manualTagIds?: number[];
  append?: boolean;
}): Promise<ServerActionResult<{ skippedDeletedTagCount: number }>> {
  return withAuth(async ({ user, team: { id: teamId } }) => {
    let stage = "prepare";
    try {
      const featureLibraryFeatures = await getServerFeatureLibraryFeatures();
      const team = await prisma.team.findUniqueOrThrow({
        where: { id: teamId },
        select: { id: true, slug: true },
      });
      const reviewActor = await loadReviewActor(user.id);

      const musedamAssetId = slugToId("assetObject", assetSlug);

      // Missing query results do not prove deletion; keep review pending for retry.
      stage = "sync-asset";
      let existingTagSlugs: string[] | null = null;
      try {
        const synced = await syncSingleAssetFromMuseDAM({ musedamAssetId, team });
        if (synced?.musedamAsset && "tags" in synced.musedamAsset) {
          existingTagSlugs = (synced.musedamAsset.tags ?? []).map(({ id }) =>
            idToSlug("assetTag", id),
          );
        }
      } catch (error) {
        if (error instanceof Error && error.message === "Asset not found") {
          console.warn("审核添加时未查询到 MuseDAM 素材:", {
            teamId,
            assetSlug,
            musedamAssetId: musedamAssetId.toString(),
            stage,
          });
          return {
            success: false,
            message: "开放接口暂未查询到素材，请检查应用权限后重试",
          };
        }
        throw error;
      }
      stage = "resolve-review";

      // Resolve tags on the server from current, team-owned features. Client tag IDs
      // and the classifier's historical tag associations are never approval inputs.
      const storedAuditItems = await prisma.taggingAuditItem.findMany({
        where: {
          id: { in: auditItems.map(({ id }) => id) },
          teamId,
          assetObject: { slug: assetSlug },
        },
        include: { queueItem: true },
      });
      if (storedAuditItems.length !== new Set(auditItems.map(({ id }) => id)).size) {
        return { success: false, message: REVIEW_ITEMS_CHANGED };
      }
      if (manualTagIds.length > 0 && storedAuditItems.length === 0) {
        return { success: false, message: "Invalid review items" };
      }
      if (contentScope === "features" && storedAuditItems.some(row => row.queueItem
        && !isScopedFeatureReviewComplete(row.queueItem)
        && hasEnabledFeatureRecommendation(row.queueItem.result, featureLibraryFeatures)
        && featureReviewVersions[row.queueItem.id] === undefined)) {
        return { success: false, message: FEATURE_REVIEW_CHANGED };
      }
      const requestedAuditItems =
        contentScope === "all"
          ? auditItems
          : auditItems.map((item) => {
              const stored = storedAuditItems.find((row) => row.id === item.id)!;
              const isTag =
                stored.leafTagId !== null ||
                (Array.isArray(stored.tagPath) && stored.tagPath.length > 0);
              return {
                ...item,
                status:
                  (contentScope === "features" && isTag) || (contentScope === "tags" && !isTag)
                    ? stored.status
                    : item.status,
              };
            });
      const queueResults = [
        ...new Map(
          storedAuditItems.flatMap(({ queueItem }) =>
            queueItem ? [[queueItem.id, queueItem] as const] : [],
          ),
        ).values(),
      ].filter(
        (queueItem) =>
          contentScope !== "tags" &&
          featureReviewVersions[queueItem.id] !== undefined &&
          !isScopedFeatureReviewComplete(queueItem),
      );
      const thresholds = await getFeatureThresholds(teamId);
      const pendingIds = new Set(
        storedAuditItems.filter((a) => a.status === "pending").map((a) => a.queueItemId),
      );
      for (const queue of queueResults) {
        if (pendingIds.has(queue.id))
          queue.result = rethresholdFeatures(queue.result, thresholds) as Prisma.JsonObject;
      }
      const featureLibrary = await loadReviewFeatureLibrary(
        teamId,
        queueResults.map(({ result }) => result),
        featureLibraryFeatures,
      );
      const currentResults = queueResults.map((queueItem) => ({
        ...queueItem,
        result: hydrateReviewFeatures(queueItem.result, featureLibrary),
      }));
      if (
        currentResults.some(
          ({ id, result }) => getFeatureReviewVersion(result) !== featureReviewVersions[id],
        )
      ) {
        return { success: false, message: FEATURE_REVIEW_CHANGED };
      }
      const manualFeatures = await loadManualReviewFeatures(
        teamId,
        contentScope === "tags" ? [] : manualFeatureKeys,
        featureLibraryFeatures,
      );
      const selectedFeatures = rejectFeatures
        ? []
        : mergeManualReviewFeatures(
            selectReviewFeatures(
              currentResults.map(({ result }) => result),
              rejectedFeatureKeys,
            ),
            manualFeatures,
          );
      const validatedManualTagIds = await validateManualTagIds(
        teamId,
        contentScope === "features" ? [] : manualTagIds,
      );
      const requestedStatus = new Map(requestedAuditItems.map(({ id, status }) => [id, status]));
      const combinedApprovedTagIds = Array.from(
        new Set([
          ...storedAuditItems.flatMap(({ id, leafTagId }) =>
            contentScope !== "features" && requestedStatus.get(id) === "approved" && leafTagId
              ? [leafTagId]
              : [],
          ),
          ...selectedFeatures.flatMap((feature) => feature.tags.map((tag) => tag.assetTagId)),
          ...validatedManualTagIds,
        ]),
      );

      const {
        writableTags: approvedAsetTags,
        musedamTagIds,
        skippedDeletedTagIds,
      } = await resolveApprovedMuseDAMTags({ teamId, combinedApprovedTagIds });
      // Tags removed from the tree are skipped successfully; only fail when nothing remains to apply.
      if (
        combinedApprovedTagIds.length > 0 &&
        musedamTagIds.length === 0 &&
        selectedFeatures.length === 0 &&
        skippedDeletedTagIds.length === 0
      ) {
        throw new Error("Approved tags could not be resolved to MuseDAM tag ids");
      }

      stage = "set-tags";
      const skippedDeletedTagIdSet = new Set(skippedDeletedTagIds);
      if (musedamTagIds.length > 0 || !append) {
        const writeResult = await setAssetTagsToMuseDAM({
          musedamAssetId,
          musedamTagIds,
          team,
          append,
        });
        for (const id of writeResult.skippedDeletedTagIds) {
          skippedDeletedTagIdSet.add(Number(id.toString()));
        }
      }
      const writeSkippedDeletedTagCount = skippedDeletedTagIdSet.size;
      stage = "bind-features";
      for (const feature of selectedFeatures) {
        const bound = await bindFeatureMaterialToMuseDAM({
          team,
          materialId: Number(musedamAssetId.toString()),
          identifierId: feature.id,
        });
        if (!bound) throw new Error("Failed to bind feature to asset");
      }

      stage = "refresh-tags";
      // 从 MuseDAM 获取更新后的素材标签并同步到本地数据库
      const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
      const assets = await requestMuseDAMAPI<{ id: MuseDAMID }[]>("/api/muse/assets-by-ids", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${musedamTeamApiKey}`,
        },
        body: [musedamAssetId],
      });

      if (assets && assets.length > 0) {
        const musedamAsset = assets[0] as {
          id: MuseDAMID;
          tags: { id: MuseDAMID; name: string }[] | null;
        };
        const tags = await buildAssetObjectTags(musedamAsset.tags ?? []);

        // 更新本地素材的 tags 字段
        await prisma.assetObject.update({
          where: { slug: assetSlug },
          data: { tags },
        });
      }

      // 只对"本次才变成 rejected"的审核项跑反馈闭环：点 x 时已经即时持久化并跑过反馈的项，
      // 这里再收到 rejected 状态属于重复提交，不能再计一次数。
      const previousStatusById = new Map(
        (
          await prisma.taggingAuditItem.findMany({
            where: { id: { in: auditItems.map(({ id }) => id) }, teamId },
            select: { id: true, status: true },
          })
        ).map(({ id, status }) => [id, status]),
      );
      const newlyRejectedAuditItemIds = requestedAuditItems
        .filter(
          ({ id, status }) => status === "rejected" && previousStatusById.get(id) !== "rejected",
        )
        .map(({ id }) => id);

      const tagReview = createTagReviewSnapshot({
        existingTagSlugs,
        appliedTags: approvedAsetTags,
        manualTagIds: [
          ...validatedManualTagIds,
          ...manualFeatures.flatMap((feature) => feature.tags.map((tag) => tag.assetTagId)),
        ],
      });
      const recordActor = requestedAuditItems.some((item) => item.status === "approved");
      stage = "save-review";
      await prisma.$transaction(async (tx) => {
        // Tag and feature recommendations historically share review rows. Retain a
        // feature-only carrier when tags are reviewed separately, so features stay pending.
        if (contentScope !== "all") {
          const queues = [
            ...new Map(
              storedAuditItems.flatMap((row) =>
                row.queueItem ? [[row.queueItem.id, row.queueItem] as const] : [],
              ),
            ).values(),
          ];
          for (const queue of queues) {
            if (
              isScopedFeatureReviewComplete(queue) ||
              !hasEnabledFeatureRecommendation(queue.result, featureLibraryFeatures)
            )
              continue;
            const carrier = await tx.taggingAuditItem.findFirst({
              where: { teamId, queueItemId: queue.id, leafTagId: null, tagPath: { equals: [] } },
            });
            if (!carrier)
              await tx.taggingAuditItem.create({
                data: {
                  teamId,
                  queueItemId: queue.id,
                  assetObjectId: storedAuditItems[0].assetObjectId,
                  leafTagId: null,
                  tagPath: [],
                  score: Math.max(
                    ...storedAuditItems
                      .filter((row) => row.queueItemId === queue.id)
                      .map((row) => row.score),
                  ),
                  status:
                    contentScope === "tags" ? "pending" : rejectFeatures ? "rejected" : "approved",
                },
              });
          }
        }
        for (const { id, status } of requestedAuditItems) {
          await tx.taggingAuditItem.update({
            where: { id, teamId },
            data: { status },
          });
        }
        const tagOnlyQueues = contentScope === "tags" ? [...new Map(storedAuditItems.flatMap(row => row.queueItem ? [[row.queueItem.id, row.queueItem] as const] : [])).values()] : [];
        for (const queueItem of tagOnlyQueues) {
          await tx.taggingQueueItem.update({ where: { id: queueItem.id, teamId }, data: { extra: {
            ...(recordActor ? mergeAppliedBy(queueItem.extra, reviewActor) : (queueItem.extra as Prisma.JsonObject)),
            tagReview: (queueItem.extra as Prisma.JsonObject | null)?.tagReview ?? tagReview,
          } } });
        }
        for (const queueItem of currentResults) {
          await tx.taggingQueueItem.update({
            where: { id: queueItem.id, teamId },
            data: {
              extra: {
                ...(recordActor ? mergeAppliedBy(queueItem.extra, reviewActor) : (queueItem.extra as Prisma.JsonObject)),
                ...(contentScope === "features"
                  ? {}
                  : {
                      tagReview:
                        (queueItem.extra as Prisma.JsonObject | null)?.tagReview ?? tagReview,
                    }),
                featureReview: {
                  ...createFeatureReviewSnapshot(queueItem.result, selectedFeatures, manualFeatures),
                  ...(contentScope === "features" ? { scoped: true, runStartedAt: queueItem.startsAt?.toISOString() ?? null } : {}),
                },
              },
            },
          });
        }
      });

      await recordRejectionFeedbackForAuditItems({
        teamId,
        auditItemIds: newlyRejectedAuditItemIds,
      });

      return {
        success: true,
        data: { skippedDeletedTagCount: writeSkippedDeletedTagCount },
      };
    } catch (error) {
      console.error("添加 AI 打标审核结果失败:", { teamId, assetSlug, stage }, error);
      // Never expose upstream response bodies or database details to the browser.
      return { success: false, message: "添加失败，请稍后重试；若持续失败请联系管理员" };
    }
  });
}

/**
 * 审核反馈闭环，对一批"刚刚被人工拒绝"的审核项执行（失败不影响审核主流程）：
 * 1) 关键词负反馈：反推是否由自动拆词关键词硬匹配触发，累计拒绝次数，达到阈值后自动加入该标签的排除关键词；
 * 2) 证据策略反馈：如果这条推荐只有 contentAnalysis 一个来源在支撑，累计到阈值后把该标签降级为"字面型"。
 */
async function recordRejectionFeedbackForAuditItems({
  teamId,
  auditItemIds,
}: {
  teamId: number;
  auditItemIds: number[];
}): Promise<void> {
  if (auditItemIds.length === 0) return;
  try {
    const rejectedAuditItems = await prisma.taggingAuditItem.findMany({
      where: { id: { in: auditItemIds }, teamId, leafTagId: { not: null } },
      select: {
        leafTagId: true,
        assetObject: { select: { materializedPath: true, name: true } },
        queueItem: { select: { result: true } },
      },
    });

    await recordKeywordRejectionFeedbackBatch(
      rejectedAuditItems.flatMap(({ leafTagId, assetObject }) =>
        leafTagId && assetObject
          ? [
              {
                teamId,
                leafTagId,
                materializedPath: assetObject.materializedPath,
                assetName: assetObject.name,
              },
            ]
          : [],
      ),
    );

    await recordContentOnlyRejectionFeedbackBatch(
      rejectedAuditItems.flatMap(({ leafTagId, queueItem }) => {
        if (!leafTagId) return [];
        const tagsWithScore = (queueItem?.result as TaggingQueueItemResult | null)?.tagsWithScore;
        const scored = Array.isArray(tagsWithScore)
          ? tagsWithScore.find((tag) => tag.leafTagId === leafTagId)
          : undefined;
        // 必打兜底 / 画幅确定性标签不是模型"仅凭画面推测"的结果，被拒绝不应计入 literal 降级反馈
        if (scored?.origin) return [];
        return [{ teamId, leafTagId, confidenceBySources: scored?.confidenceBySources }];
      }),
    );
  } catch (error) {
    console.error("审核拒绝反馈闭环执行失败:", error);
  }
}

/**
 * 审核页点击标签上的 x（或再次点击恢复）时调用：立刻把这些审核项在数据库里标为 rejected / 恢复为 pending。
 * 之前 x 只是页面内存状态，只有点该卡片的"应用"才会落库；用户改用顶部"批量应用"时服务端看不到 x，
 * 会把 x 掉的标签也应用上。现在 x 即时持久化，批量应用与刷新页面都能看到正确状态。
 * - rejected=true：只把 pending 的项改为 rejected，并跑一次反馈闭环；
 * - rejected=false：只把 rejected 的项改回 pending（限定传入的 id，不会把历史上早已拒绝的项复活）。
 */
export async function setAuditItemsRejectedAction({
  assetSlug,
  auditItemIds,
  rejected,
}: {
  assetSlug: string;
  auditItemIds: number[];
  rejected: boolean;
}): Promise<ServerActionResult<{ updatedCount: number }>> {
  return withAuth(async ({ team: { id: teamId } }) => {
    try {
      if (auditItemIds.length === 0) {
        return { success: true, data: { updatedCount: 0 } };
      }
      const where: Prisma.TaggingAuditItemWhereInput = {
        id: { in: auditItemIds },
        teamId,
        assetObject: { slug: assetSlug },
        status: rejected ? "pending" : "rejected",
      };
      const targets = await prisma.taggingAuditItem.findMany({ where, select: { id: true } });
      const targetIds = targets.map(({ id }) => id);
      if (targetIds.length === 0) {
        return { success: true, data: { updatedCount: 0 } };
      }
      const updated = await prisma.taggingAuditItem.updateMany({
        where: { id: { in: targetIds } },
        data: { status: rejected ? "rejected" : "pending" },
      });
      if (rejected) {
        await recordRejectionFeedbackForAuditItems({ teamId, auditItemIds: targetIds });
      }
      return { success: true, data: { updatedCount: updated.count } };
    } catch (error) {
      console.error("更新审核项拒绝状态失败:", error);
      return { success: false, data: undefined, message: "更新审核项拒绝状态失败" };
    }
  });
}

export async function rejectAuditItemsAction({
  assetSlug,
}: {
  assetSlug: string;
}): Promise<ServerActionResult<void>> {
  return withAuth(async ({ team: { id: teamId } }) => {
    try {
      const assetObject = await prisma.assetObject.findUniqueOrThrow({
        where: { slug: assetSlug },
        select: { id: true },
      });

      await prisma.$transaction(async (tx) => {
        // 将该素材的所有待审核 的 AI 推荐标签都标记为 rejected
        await tx.taggingAuditItem.updateMany({
          where: {
            teamId,
            assetObjectId: assetObject.id,
            // status: {
            //   in: ["pending","approved"],
            // },
          },
          data: {
            status: "rejected",
          },
        });
      });

      return {
        success: true,
        data: undefined,
      };
    } catch (error) {
      console.error("删除 AI 打标记录失败:", error);
      return {
        success: false,
        data: undefined,
        message: "删除 AI 打标记录失败",
      };
    }
  });
}

async function loadReviewActor(userId: number) {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, slug: true },
  });
  return { userId, name: row?.name.trim() || row?.slug || String(userId) };
}

export async function batchApproveAuditItemsAction({
  assetObjects,
  append = true,
}: {
  assetObjects: BatchApproveAssetRef[];
  append?: boolean;
}): Promise<
  ServerActionResult<{
    failedCount: number;
    deletedCount: number;
    changedCount: number;
    handledCount: number;
    skippedDeletedTagCount: number;
  }>
> {
  return withAuth(async ({ user, team: { id: teamId } }) => {
    try {
      const team = await prisma.team.findUniqueOrThrow({
        where: { id: teamId },
        select: { id: true, slug: true },
      });
      const featureLibraryFeatures = await getServerFeatureLibraryFeatures();

      let failedCount = 0;
      let deletedCount = 0;
      let changedCount = 0;
      let handledCount = 0;
      const skippedDeletedTagIdSet = new Set<number>();
      const settledAssetIds: number[] = [];
      const deletedAssetIds: number[] = [];
      const unseenAssetIds: number[] = [];
      const reviewActor = await loadReviewActor(user.id);
      const assetRefs = assetObjects
        .map((assetObject) => {
          try {
            return {
              ...assetObject,
              musedamAssetId: slugToId("assetObject", assetObject.slug),
            };
          } catch {
            failedCount++;
            return null;
          }
        })
        .filter(
          (assetRef): assetRef is BatchApproveAssetRef & { musedamAssetId: MuseDAMID } =>
            assetRef !== null,
        );

      const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
      const existingMuseDAMAssets = await requestMuseDAMAPI<
        Array<{ id: MuseDAMID; tags?: { id: MuseDAMID; name: string }[] | null }>
      >("/api/muse/assets-by-ids", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${musedamTeamApiKey}`,
        },
        body: assetRefs.map(({ musedamAssetId }) => musedamAssetId),
      });
      const existingMuseDAMAssetIds = new Set(
        existingMuseDAMAssets.map((asset) => asset.id.toString()),
      );
      const approvedAssetRefs: typeof assetRefs = [];

      // 获取所有待审核的审核项
      const auditItems = await prisma.taggingAuditItem.findMany({
        where: {
          teamId,
          assetObjectId: { in: assetRefs.map((a) => a.id) },
          status: "pending",
        },
        include: {
          assetObject: true,
          queueItem: true,
        },
      });
      const thresholds = await getFeatureThresholds(teamId);
      for (const audit of auditItems) {
        if (audit.queueItem)
          audit.queueItem.result = rethresholdFeatures(
            audit.queueItem.result,
            thresholds,
          ) as Prisma.JsonObject;
      }
      const featureLibrary = await loadReviewFeatureLibrary(
        teamId,
        auditItems.flatMap(({ queueItem }) => (queueItem ? [queueItem.result] : [])),
        featureLibraryFeatures,
      );
      const manualFeatureMap = new Map(
        (
          await loadManualReviewFeatures(
            teamId,
            assetRefs.flatMap(({ manualFeatureKeys }) => manualFeatureKeys ?? []),
            featureLibraryFeatures,
          )
        ).map((feature) => [featureKey(feature.featureType, feature.id), feature]),
      );
      type ReadyWrite = {
        assetObject: (typeof assetRefs)[number];
        musedamAssetId: MuseDAMID;
        musedamTagIds: MuseDAMID[];
        selectedFeatures: ReturnType<typeof mergeManualReviewFeatures>;
        manualFeatures: ReturnType<typeof mergeManualReviewFeatures>;
        validatedManualTagIds: number[];
        approvedAssetTags: Array<{ id: number; slug: string }>;
        finalAssetAuditItems: typeof auditItems;
        filteredOutAuditItems: typeof auditItems;
        currentGroups: Array<{
          queueItem: NonNullable<(typeof auditItems)[number]["queueItem"]>;
          taggingAuditItems: typeof auditItems;
        }>;
      };
      const readyWrites: ReadyWrite[] = [];

      // 先校验并凑齐待写入项，再一次批量写 MuseDAM，避免每个素材多次往返
      for (const assetObject of assetRefs) {
        if (!existingMuseDAMAssetIds.has(assetObject.musedamAssetId.toString())) {
          deletedCount++;
          deletedAssetIds.push(assetObject.id);
          continue;
        }
        const assetAuditItems = auditItems.filter(
          (item) =>
            item.assetObjectId === assetObject.id &&
            item.assetObject?.slug === assetObject.slug &&
            isDisplayedAuditItem(item, item.queueItem?.result, featureLibraryFeatures),
        );

        // 列表上已经没有可展示的待审核项。稍后区分是其他成员已应用，还是只剩不可展示的残留。
        if (assetAuditItems.length === 0) {
          unseenAssetIds.push(assetObject.id);
          continue;
        }
        let validatedManualTagIds: number[];
        try {
          validatedManualTagIds = await validateManualTagIds(
            teamId,
            assetObject.manualTagIds ?? [],
          );
        } catch {
          failedCount++;
          continue;
        }

        // 参考 fetchAssetsWithAuditItems 的 batch 分组逻辑
        const batch: {
          queueItem: NonNullable<(typeof assetAuditItems)[number]["queueItem"]>;
          taggingAuditItems: typeof assetAuditItems;
        }[] = [];

        for (const auditItem of assetAuditItems) {
          const { queueItem } = auditItem;
          if (!queueItem) continue;

          let group = batch.find((g) => g.queueItem.id === queueItem.id);
          if (!group) {
            group = { queueItem, taggingAuditItems: [] };
            batch.push(group);
          }
          group.taggingAuditItems.push(auditItem);
        }

        // 按创建时间降序排序（最新在前）
        batch.sort((a, b) => {
          const ta = new Date(a.queueItem.createdAt).getTime();
          const tb = new Date(b.queueItem.createdAt).getTime();
          return tb - ta;
        });

        // 过滤掉旧的 default 类型的 batch，只保留最新的一个
        let hasDefaultBatch = false;
        const filteredOutAuditItems: typeof assetAuditItems = [];
        const finalAuditItems: typeof assetAuditItems = [];
        const finalGroups: typeof batch = [];

        batch.forEach((group) => {
          if (group.queueItem.taskType === "default") {
            if (hasDefaultBatch) {
              // 已经保留了一个 default batch，这个是旧的，标记为 rejected
              filteredOutAuditItems.push(...group.taggingAuditItems);
            } else {
              hasDefaultBatch = true;
              finalAuditItems.push(...group.taggingAuditItems);
              finalGroups.push(group);
            }
          } else {
            // 非 default 类型的都保留
            finalAuditItems.push(...group.taggingAuditItems);
            finalGroups.push(group);
          }
        });

        const currentGroups = finalGroups
          .filter((group) => !isScopedFeatureReviewComplete(group.queueItem))
          .map((group) => ({
            ...group,
            queueItem: {
              ...group.queueItem,
              result: hydrateReviewFeatures(group.queueItem.result, featureLibrary),
            },
          }));
        if (
          currentGroups.some(
            ({ queueItem }) =>
              getFeatureReviewVersion(queueItem.result) !==
              assetObject.featureReviewVersions[queueItem.id],
          )
        ) {
          changedCount++;
          continue;
        }
        const manualFeatures = (assetObject.manualFeatureKeys ?? []).flatMap((key) => {
          const feature = manualFeatureMap.get(key);
          return feature ? [feature] : [];
        });
        const selectedFeatures = mergeManualReviewFeatures(
          selectReviewFeatures(
            currentGroups.map(({ queueItem }) => queueItem.result),
            assetObject.rejectedFeatureKeys,
          ),
          manualFeatures,
        );
        const finalAssetAuditItems = finalAuditItems;
        const featureTagIds = selectedFeatures.flatMap((feature) =>
          feature.tags.map((tag) => tag.assetTagId),
        );

        if (
          finalAssetAuditItems.length === 0 &&
          selectedFeatures.length === 0 &&
          validatedManualTagIds.length === 0
        ) {
          settledAssetIds.push(assetObject.id);
          continue;
        }
        const { musedamAssetId } = assetObject;
        const combinedApprovedTagIds = Array.from(
          new Set([
            ...finalAssetAuditItems
              .map((item) => item.leafTagId)
              .filter((leafTagId): leafTagId is number => leafTagId !== null),
            ...featureTagIds,
            ...validatedManualTagIds,
          ]),
        );

        const {
          writableTags: approvedAssetTags,
          musedamTagIds,
          skippedDeletedTagIds: assetSkippedDeletedTagIds,
        } = await resolveApprovedMuseDAMTags({ teamId, combinedApprovedTagIds });
        for (const id of assetSkippedDeletedTagIds) skippedDeletedTagIdSet.add(id);
        // Tags removed from the tree are skipped successfully; fail only when nothing remains to apply.
        if (
          combinedApprovedTagIds.length > 0 &&
          musedamTagIds.length === 0 &&
          selectedFeatures.length === 0 &&
          assetSkippedDeletedTagIds.length === 0
        ) {
          failedCount++;
          continue;
        }

        readyWrites.push({
          assetObject,
          musedamAssetId,
          musedamTagIds,
          selectedFeatures,
          manualFeatures,
          validatedManualTagIds,
          approvedAssetTags,
          finalAssetAuditItems,
          filteredOutAuditItems,
          currentGroups,
        });
      }

      const museFailedIds = new Set<string>();
      try {
        const tagItems = readyWrites
          .filter((write) => write.musedamTagIds.length > 0 || !append)
          .map(({ musedamAssetId, musedamTagIds }) => ({ musedamAssetId, musedamTagIds }));
        const tagWrite = await setAssetsTagsItemsToMuseDAM({ team, append, items: tagItems });
        for (const id of tagWrite.failedAssetIds) {
          museFailedIds.add(id.toString());
        }
        const featureItems = readyWrites.flatMap(({ musedamAssetId, selectedFeatures }) =>
          selectedFeatures.map((feature) => ({
            materialId: Number(musedamAssetId.toString()),
            identifierId: feature.id,
          })),
        );
        for (const materialId of await bindFeatureMaterialsToMuseDAM({ team, items: featureItems })) {
          museFailedIds.add(String(materialId));
        }
      } catch (error) {
        console.error("批量设置素材标签或绑定素材特征失败:", error);
        failedCount += readyWrites.length;
        readyWrites.length = 0;
      }

      for (const write of readyWrites) {
        const {
          assetObject,
          musedamAssetId,
          selectedFeatures,
          manualFeatures,
          validatedManualTagIds,
          approvedAssetTags,
          finalAssetAuditItems,
          filteredOutAuditItems,
          currentGroups,
        } = write;
        if (museFailedIds.has(musedamAssetId.toString())) {
          failedCount++;
          continue;
        }

        const beforeAsset = existingMuseDAMAssets.find(
          (asset) => asset.id.toString() === musedamAssetId.toString(),
        );
        const tagReview = createTagReviewSnapshot({
          existingTagSlugs:
            beforeAsset && "tags" in beforeAsset
              ? (beforeAsset.tags ?? []).map(({ id }) => idToSlug("assetTag", id))
              : null,
          appliedTags: approvedAssetTags,
          manualTagIds: [
            ...validatedManualTagIds,
            ...manualFeatures.flatMap((feature) => feature.tags.map((tag) => tag.assetTagId)),
          ],
        });
        await prisma.$transaction(async (tx) => {
          await tx.taggingAuditItem.updateMany({
            where: { teamId, id: { in: finalAssetAuditItems.map((item) => item.id) } },
            data: { status: "approved" },
          });
          await tx.taggingAuditItem.updateMany({
            where: { teamId, id: { in: filteredOutAuditItems.map((item) => item.id) } },
            data: { status: "rejected" },
          });
          for (const { queueItem } of currentGroups) {
            await tx.taggingQueueItem.update({
              where: { id: queueItem.id, teamId },
              data: {
                extra: {
                  ...mergeAppliedBy(queueItem.extra, reviewActor),
                  tagReview: (queueItem.extra as Prisma.JsonObject | null)?.tagReview ?? tagReview,
                  featureReview: createFeatureReviewSnapshot(
                    queueItem.result,
                    selectedFeatures,
                    manualFeatures,
                  ),
                },
              },
            });
          }
        });
        approvedAssetRefs.push(assetObject);
      }

      if (unseenAssetIds.length > 0) {
        const approvedRows = await prisma.taggingAuditItem.findMany({
          where: { teamId, assetObjectId: { in: unseenAssetIds }, status: "approved" },
          select: { assetObjectId: true, status: true, queueItem: { select: { extra: true } } },
        });
        const appliedByOthers = new Set<number>();
        for (const row of approvedRows) {
          if (row.assetObjectId == null || row.status !== "approved") continue;
          const actor = readAppliedBy(row.queueItem?.extra);
          if (!actor || actor.userId !== user.id) appliedByOthers.add(row.assetObjectId);
        }
        handledCount = appliedByOthers.size;
        for (const assetId of unseenAssetIds) settledAssetIds.push(assetId);
      }
      if (settledAssetIds.length > 0) {
        await prisma.taggingAuditItem.updateMany({
          where: { teamId, assetObjectId: { in: settledAssetIds }, status: "pending" },
          data: { status: "approved" },
        });
      }
      if (deletedAssetIds.length > 0) {
        await prisma.$transaction(async (tx) => {
          await tx.taggingAuditItem.updateMany({
            where: { teamId, assetObjectId: { in: deletedAssetIds }, status: "pending" },
            data: { status: "rejected" },
          });
          await tx.metadataAuditItem.updateMany({
            where: { teamId, assetObjectId: { in: deletedAssetIds }, status: "pending" },
            data: { status: "rejected" },
          });
          const deletedAssets = await tx.assetObject.findMany({
            where: { teamId, id: { in: deletedAssetIds } },
            select: { id: true, extra: true },
          });
          for (const asset of deletedAssets) {
            await tx.assetObject.update({
              where: { id: asset.id },
              data: {
                extra: {
                  ...((asset.extra as Prisma.JsonObject | null) ?? {}),
                  reviewAssetDeleted: true,
                },
              },
            });
          }
        });
      }

      // 从 MuseDAM 批量获取更新后的素材标签并同步到本地数据库
      if (approvedAssetRefs.length > 0) {
        try {
          const assets = await requestMuseDAMAPI<
            Array<{ id: MuseDAMID; tags: { id: MuseDAMID; name: string }[] | null }>
          >("/api/muse/assets-by-ids", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${musedamTeamApiKey}`,
            },
            body: approvedAssetRefs.map(({ musedamAssetId }) => musedamAssetId),
          });

          const assetRefByMuseDAMId = new Map(
            approvedAssetRefs.map((assetRef) => [assetRef.musedamAssetId.toString(), assetRef]),
          );

          await Promise.all(
            assets.map(async (musedamAsset) => {
              const assetRef = assetRefByMuseDAMId.get(musedamAsset.id.toString());
              if (!assetRef) return;

              const tags = await buildAssetObjectTags(musedamAsset.tags ?? []);
              await prisma.assetObject.update({
                where: { id: assetRef.id },
                data: { tags },
              });
            }),
          );
        } catch (error) {
          console.error("批量更新素材标签失败:", error);
          // 不影响主流程，审核状态已经更新成功
        }
      }

      return {
        success: true,
        data: {
          failedCount,
          deletedCount,
          changedCount,
          handledCount,
          skippedDeletedTagCount: skippedDeletedTagIdSet.size,
        },
      };
    } catch (error) {
      console.error("批量添加失败:", error);
      return {
        success: false,
        message: "批量添加失败",
      };
    }
  });
}

export async function batchRejectAuditItemsAction({
  assetObjects,
}: {
  assetObjects: AssetObject[];
}): Promise<ServerActionResult<void>> {
  return withAuth(async ({ team: { id: teamId } }) => {
    try {
      await prisma.$transaction(async (tx) => {
        // 将选中素材的所有待审核的 AI 推荐标签都标记为 rejected
        await tx.taggingAuditItem.updateMany({
          where: {
            teamId,
            assetObjectId: { in: assetObjects.map((a) => a.id) },
            status: {
              in: ["pending"],
            },
          },
          data: {
            status: "rejected",
          },
        });
      });

      return {
        success: true,
        data: undefined,
      };
    } catch (error) {
      console.error("批量删除 AI 打标记录失败:", error);
      return {
        success: false,
        data: undefined,
        message: "批量删除 AI 打标记录失败",
      };
    }
  });
}

/** Review a material's selected content type without touching its other recommendations. */
export async function reviewScopedAssetsAction({
  assetObjects,
  content,
  decision,
}: {
  assetObjects: (BatchApproveAssetRef & { auditItemIds: number[] })[];
  content: "tags" | "features";
  decision: "approve" | "reject";
}): Promise<ServerActionResult<void>> {
  return withAuth(async ({ team: { id: teamId } }) => {
    if (
      !["tags", "features"].includes(content) ||
      !["approve", "reject"].includes(decision) ||
      assetObjects.length > 10
    ) {
      return { success: false, message: "Invalid review scope" };
    }
    for (const asset of assetObjects) {
      const rows = await prisma.taggingAuditItem.findMany({
        where: { teamId, id: { in: asset.auditItemIds }, assetObject: { id: asset.id, slug: asset.slug }, status: "pending" },
      });
      const targets =
        content === "tags"
          ? rows.filter(
              (row) =>
                row.leafTagId !== null || (Array.isArray(row.tagPath) && row.tagPath.length > 0),
            )
          : rows;
      if (!targets.length) continue;
      const result = await approveAuditItemsAction({
        assetSlug: asset.slug,
        auditItems: targets.map((row) => ({
          id: row.id,
          leafTagId: row.leafTagId,
          status: decision === "approve" ? "approved" : "rejected",
        })),
        featureReviewVersions: content === "features" ? asset.featureReviewVersions : {},
        manualTagIds: decision === "approve" && content === "tags" ? asset.manualTagIds : [],
        rejectedFeatureKeys: asset.rejectedFeatureKeys,
        manualFeatureKeys:
          decision === "approve" && content === "features" ? asset.manualFeatureKeys : [],
        contentScope: content,
        rejectFeatures: decision === "reject",
      });
      if (!result.success) return result;
    }
    return { success: true, data: undefined };
  });
}
