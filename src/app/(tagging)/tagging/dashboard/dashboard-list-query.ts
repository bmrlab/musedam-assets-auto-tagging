import { MAX_VIDEO_CREDIT_FRAMES } from "@/lib/tagging-credit";
import { Prisma, TaggingQueueStatus } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import type { DashboardTaskListItem } from "./dashboard-list-data";

type DashboardTaskRow = {
  id: number;
  status: TaggingQueueStatus;
  startsAt: Date | null;
  endsAt: Date | null;
  creditCost: Prisma.JsonValue;
  featureRetryInPlace: Prisma.JsonValue;
  featureImageMode: Prisma.JsonValue;
  creditPricingVersion: Prisma.JsonValue;
  creditFrameCount: Prisma.JsonValue;
  result: Prisma.JsonValue;
  assetObjectId: number;
  assetName: string;
  assetSlug: string;
  assetExtra: Prisma.JsonValue;
};

function getDashboardCreditCost(row: DashboardTaskRow): number | null {
  const { creditCost, featureRetryInPlace, featureImageMode, creditPricingVersion, creditFrameCount } = row;
  if (creditCost === 0 && featureRetryInPlace === true) {
    // Older in-place retries overwrote only the price itself. Recover it from the saved pricing inputs.
    if (
      (creditPricingVersion === "video-duration-v1" || creditPricingVersion === "video-duration-v2") &&
      typeof featureImageMode === "boolean" &&
      typeof creditFrameCount === "number" && Number.isSafeInteger(creditFrameCount) &&
      creditFrameCount >= 1 && creditFrameCount <= MAX_VIDEO_CREDIT_FRAMES
    ) {
      return creditFrameCount * (featureImageMode ? 2 : 1);
    }
    return null;
  }
  return typeof creditCost === "number" && Number.isSafeInteger(creditCost) && creditCost >= 0
    ? creditCost
    : null;
}

/**
 * 按已排好序的 id 列表回表，只投影看板展示字段。
 * 避免 include 整行 result / assetObject.extra（主站素材快照）。
 */
export async function loadDashboardTaskListItems(
  teamId: number,
  ids: number[],
): Promise<DashboardTaskListItem[]> {
  if (ids.length === 0) return [];

  const rows = await prisma.$queryRaw<DashboardTaskRow[]>(
    Prisma.sql`
      SELECT
        q."id",
        q."status",
        q."startsAt",
        q."endsAt",
        q."extra" -> 'creditCost' AS "creditCost",
        q."extra" -> 'featureRetryInPlace' AS "featureRetryInPlace",
        q."extra" -> 'featureImageMode' AS "featureImageMode",
        q."extra" -> 'creditPricingVersion' AS "creditPricingVersion",
        q."extra" -> 'creditFrameCount' AS "creditFrameCount",
        CASE
          WHEN q."status" = 'failed' THEN jsonb_build_object(
            'error', CASE
              WHEN q."result" ->> 'message' = 'Asset not found'
                THEN to_jsonb('ASSET_NOT_FOUND'::text)
              ELSE q."result" -> 'error'
            END
          )
          ELSE '{}'::jsonb
        END AS "result",
        a."id" AS "assetObjectId",
        a."name" AS "assetName",
        a."slug" AS "assetSlug",
        jsonb_strip_nulls(
          jsonb_build_object(
            'thumbnailAccessUrl', a."extra" -> 'thumbnailAccessUrl',
            'extension', a."extra" -> 'extension',
            'size', a."extra" -> 'size'
          )
        ) AS "assetExtra"
      FROM "TaggingQueueItem" q
      INNER JOIN "AssetObject" a ON a."id" = q."assetObjectId"
      WHERE q."teamId" = ${teamId}
        AND q."id" IN (${Prisma.join(ids)})
    `,
  );

  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    return [
      {
        id: row.id,
        status: row.status,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        creditCost: getDashboardCreditCost(row),
        result: (row.result ?? {}) as DashboardTaskListItem["result"],
        assetObject: {
          id: row.assetObjectId,
          name: row.assetName,
          slug: row.assetSlug,
          extra: (row.assetExtra ?? {}) as DashboardTaskListItem["assetObject"]["extra"],
        },
      },
    ];
  });
}
