"use server";
import { checkUserPermission } from "@/app/(auth)/lib";
import { withAuth } from "@/app/(auth)/withAuth";
import { TAGGING_CONFIG_KEYS } from "@/app/(tagging)/types";
import type { MetadataPrediction } from "@/lib/metadata/types";
import { slugToId } from "@/lib/slug";
import {
  applyMetadataPredictions,
  fetchMetadataContext,
  fetchMetadataFieldDefinitions,
  fetchMetadataValues,
} from "@/musedam/metadata";
import { Prisma, type TaggingAuditStatus } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { getTaggingSettings } from "../settings/lib";
import { getMetadataFieldStatus } from "./metadata-field-status";
import { metadataReviewWhere, type MetadataReviewFilters } from "./metadata-review-query";

export async function fetchMetadataReviews(page = 1, status: TaggingAuditStatus = "pending") {
  return withAuth(async ({ team, user }) => {
    await checkUserPermission({ team, user });
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000 ||
      !["pending", "approved", "rejected"].includes(status)
    )
      throw new Error("Invalid query");
    const where = { teamId: team.id, status };
    const [rows, total] = await Promise.all([
      prisma.metadataAuditItem.findMany({
        where,
        include: { assetObject: { select: { name: true, slug: true } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * 20,
        take: 20,
      }),
      prisma.metadataAuditItem.count({ where }),
    ]);
    // Refresh per-asset field definitions once so deleted/disabled/changed fields cannot be added.
    const contexts = new Map(
      await Promise.all(
        [...new Set(rows.map((r) => r.assetObject.slug))].map(
          async (slug) =>
            [
              slug,
              await fetchMetadataContext(team, slugToId("assetObject", slug).toString()),
            ] as const,
        ),
      ),
    );
    return {
      rows: rows.map((row) => {
        const prediction = row.prediction as unknown as MetadataPrediction;
        const context = contexts.get(row.assetObject.slug)!;
        const current = context.fields.find((f) => f.fieldId === row.fieldId);
        return {
          id: row.id,
          assetObjectId: row.assetObjectId,
          name: row.assetObject.name,
          status: row.status,
          prediction,
          available:
            context.enabled &&
            !!current &&
            current.fieldVersion === prediction.expectedFieldVersion &&
            (prediction.optionIds ?? []).every((id) =>
              current.options.some((option) => option.id === id),
            ),
        };
      }),
      total,
    };
  });
}

export async function reviewMetadata(ids: number[], action: "approve" | "reject") {
  return withAuth(async ({ team, user }) => {
    await checkUserPermission({ team, user });
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      ids.some((id) => !Number.isSafeInteger(id)) ||
      !["approve", "reject"].includes(action)
    )
      throw new Error("Invalid review");
    const rows = await prisma.metadataAuditItem.findMany({
      where: { teamId: team.id, id: { in: [...new Set(ids)] } },
      include: { assetObject: true },
    });
    if (rows.length !== new Set(ids).size) throw new Error("Invalid review items");
    const settings = await getTaggingSettings(team.id);
    if (action === "approve" && !settings.isMetadataEnabled)
      throw new Error("Metadata filling paused");
    let applied = 0,
      skipped = 0;
    for (const row of rows.sort((a, b) => a.id - b.id)) {
      const accepted = await prisma.$transaction(
        async (tx) => {
          // Row lock serializes approve/reject across workers. The remote request uses a stable receipt key;
          // if remote succeeds and this transaction fails, retry safely reads that receipt.
          await tx.$queryRaw(
            Prisma.sql`SELECT "id" FROM "MetadataAuditItem" WHERE "id" = ${row.id} AND "teamId" = ${team.id} FOR UPDATE`,
          );
          const current = await tx.metadataAuditItem.findUniqueOrThrow({ where: { id: row.id } });
          if (current.status !== "pending") return null;
          if (action === "reject") {
            await tx.metadataAuditItem.update({
              where: { id: row.id },
              data: { status: "rejected" },
            });
            return false;
          }
          const currentSwitch = await tx.teamConfig.findUnique({
            where: {
              teamId_key: { teamId: team.id, key: TAGGING_CONFIG_KEYS.IS_METADATA_ENABLED },
            },
          });
          if (currentSwitch?.value !== true) throw new Error("Metadata filling paused");
          const prediction = current.prediction as unknown as MetadataPrediction;
          const result = await applyMetadataPredictions(
            team,
            slugToId("assetObject", row.assetObject.slug).toString(),
            [prediction],
            `metadata:review:${row.id}`,
          );
          const written = result.applied.includes(row.fieldId);
          if (!written && !result.skipped.includes(row.fieldId)) {
            throw new Error("Unexpected metadata write receipt");
          }
          const skipReason = result.skipReasons?.[row.fieldId];
          await tx.metadataAuditItem.update({
            where: { id: row.id },
            // Like deleted tags, a field explicitly skipped by MuseDAM has been reviewed.
            data: written
              ? { status: "approved" }
              : {
                  status: "approved",
                  prediction: {
                    ...prediction,
                    reviewWriteSkipped: true,
                    ...(skipReason ? { reviewWriteSkipReason: skipReason } : {}),
                  },
                },
          });
          return written;
        },
        { timeout: 35000 },
      );
      if (accepted === true) applied++;
      else if (accepted === false) skipped++;
    }
    return { applied, skipped };
  });
}

export async function fetchReviewMetadataValues(assetObjectId: number) {
  return withAuth(async ({ team, user }) => {
    await checkUserPermission({ team, user });
    if (!Number.isSafeInteger(assetObjectId) || assetObjectId <= 0)
      throw new Error("Invalid asset");
    const asset = await prisma.assetObject.findFirstOrThrow({
      where: { id: assetObjectId, teamId: team.id },
      select: { slug: true },
    });
    const materialId = slugToId("assetObject", asset.slug).toString();
    const records = await fetchMetadataValues(team, materialId);
    return records[materialId] || {};
  });
}

/** Paginate assets, then load all matching fields for those assets; never split a card across pages. */
export async function fetchMetadataReviewAssets(
  page: number,
  pageSize: number,
  filters: MetadataReviewFilters,
) {
  return withAuth(async ({ team, user }) => {
    await checkUserPermission({ team, user });
    if (!Number.isInteger(page) || page < 1 || page > 100000 || ![20, 40, 80].includes(pageSize))
      throw new Error("Invalid query");
    let where = metadataReviewWhere(team.id, filters);
    if (filters.search.trim()) {
      const literal = `%${filters.search.trim().replace(/[\\%_]/g, "\\$&")}%`;
      const matches = await prisma.$queryRaw<{ id: number }[]>(
        Prisma.sql`SELECT "id" FROM "AssetObject" WHERE "teamId" = ${team.id} AND "tags"::text ILIKE ${literal}`,
      );
      where = metadataReviewWhere(
        team.id,
        filters,
        new Date(),
        matches.map((asset) => asset.id),
      );
    }
    const sortField = filters.sortField ?? "initiated";
    const sortOrder = filters.sortOrder ?? "desc";
    const counted = await prisma.metadataAuditItem.groupBy({ by: ["assetObjectId"], where });
    const allAssetIds = counted.map((group) => group.assetObjectId);
    if (!allAssetIds.length) return { assets: [], total: 0 };
    const sortExpr =
      sortField === "completed" ? Prisma.sql`MAX(q."endsAt")` : Prisma.sql`MAX(q."createdAt")`;
    const sortDir = sortOrder === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const sortNulls = sortField === "completed" ? Prisma.sql`NULLS LAST` : Prisma.empty;
    const pageRows = await prisma.$queryRaw<{ assetObjectId: number }[]>(Prisma.sql`
      SELECT a."assetObjectId"
      FROM "MetadataAuditItem" a
      JOIN "TaggingQueueItem" q ON q."id" = a."queueItemId"
      WHERE a."teamId" = ${team.id}
        AND a."assetObjectId" IN (${Prisma.join(allAssetIds)})
      GROUP BY a."assetObjectId"
      ORDER BY ${sortExpr} ${sortDir} ${sortNulls}, a."assetObjectId" DESC
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    `);
    const pageIds = pageRows.map((row) => row.assetObjectId);
    const rows = pageIds.length
      ? await prisma.metadataAuditItem.findMany({
          where: { ...where, assetObjectId: { in: pageIds } },
          include: {
            assetObject: { select: { id: true, name: true, slug: true, extra: true } },
            queueItem: { select: { createdAt: true, endsAt: true } },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        })
      : [];
    const fields = rows.length ? fetchMetadataFieldDefinitions(team).catch(() => undefined) : undefined;
    const assets = await Promise.all(
      pageIds.map(async (assetObjectId) => {
        const items = rows.filter((row) => row.assetObjectId === assetObjectId);
        const asset = items[0].assetObject;
        const [context, fieldDefinitions] = await Promise.all([
          fetchMetadataContext(team, slugToId("assetObject", asset.slug).toString()),
          fields,
        ]);
        return {
          assetObject: asset,
          createdAt: items[0].queueItem.createdAt,
          endsAt: items[0].queueItem.endsAt,
          rows: items.map((row) => {
            const prediction = row.prediction as unknown as MetadataPrediction;
            const current = context.fields.find((f) => f.fieldId === row.fieldId);
            return {
              id: row.id,
              status: row.status,
              fieldStatus: getMetadataFieldStatus(fieldDefinitions, row.fieldId),
              prediction,
              available:
                context.enabled &&
                !!current &&
                current.fieldVersion === prediction.expectedFieldVersion &&
                (prediction.optionIds ?? []).every((id) =>
                  current.options.some((option) => option.id === id),
                ),
            };
          }),
        };
      }),
    );
    return { assets, total: counted.length };
  });
}
