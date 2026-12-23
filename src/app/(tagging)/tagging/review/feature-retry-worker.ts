import { CANCELLED_TASK_ERROR_CODE, SUPERSEDED_FEATURE_RETRY_CODE } from "@/app/(tagging)/queue-config";
import { isFeatureRecognitionIncomplete } from "@/lib/feature-decision/completion";
import { resolveFeatureClassificationFlags, type FeatureClassificationFlags } from "@/lib/feature-library";
import { assertQueueExecutionOwned } from "@/lib/tagging/queue-execution";
import { assertTeamTaggingEnabled } from "@/lib/tagging/team-suspension";
import type { Prisma, TaggingQueueItem, TaggingQueueItemExtra, TaggingQueueItemResult } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import "server-only";
import { isScopedFeatureReviewComplete } from "./feature-review";

export function buildFeatureRetryExtra(
  source: Pick<TaggingQueueItem, "id" | "extra" | "startsAt">,
  flags: Pick<FeatureClassificationFlags, "brand" | "product" | "ip">,
): Prisma.InputJsonObject {
  // Keep the receiving batch's original input mode, points and ordinary evidence.
  return {
    ...(source.extra as TaggingQueueItemExtra),
    featureRetryInPlace: true,
    featureRetryJobId: source.id,
    featureRetrySourceQueueItemId: source.id,
    featureRetrySourceStartedAt: source.startsAt?.toISOString() ?? null,
    featureClassify: true,
    featureBrand: flags.brand,
    featureProduct: flags.product,
    featureIp: flags.ip,
    featurePerson: false,
    interruptedAttempts: 0,
    rerunRequested: false,
  } as Prisma.InputJsonObject;
}

const newerAuditWhere = (source: Pick<TaggingQueueItem, "teamId" | "assetObjectId" | "createdAt">, jobId: number) => ({
  teamId: source.teamId,
  assetObjectId: source.assetObjectId,
  queueItem: {
    teamId: source.teamId,
    assetObjectId: source.assetObjectId,
    createdAt: { gt: source.createdAt },
    id: { not: jobId },
  },
});

/** Resolve an obsolete in-place retry before spending another recognition call. */
export async function redirectSupersededFeatureRetry(queueItem: TaggingQueueItem) {
  const extra = queueItem.extra as TaggingQueueItemExtra;
  if (!extra?.featureRetryInPlace || extra.featureRetrySourceQueueItemId !== queueItem.id || queueItem.assetObjectId === null) return null;
  const where = newerAuditWhere(queueItem, queueItem.id);
  if (!await prisma.taggingAuditItem.findFirst({ where, select: { id: true } })) return null;

  await assertQueueExecutionOwned();
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Team" WHERE "id" = ${queueItem.teamId} FOR UPDATE`;
    await assertTeamTaggingEnabled(queueItem.teamId, tx);
    const current = await tx.taggingQueueItem.findFirstOrThrow({
      where: { id: queueItem.id, teamId: queueItem.teamId },
    });
    const currentExtra = current.extra as TaggingQueueItemExtra;
    if (current.status !== "processing" || current.startsAt?.getTime() !== queueItem.startsAt?.getTime() ||
        currentExtra?.executionAttempt !== extra.executionAttempt || currentExtra?.rerunRequested) return null;

    const newest = (await tx.taggingAuditItem.findFirst({
      where,
      orderBy: [{ queueItem: { createdAt: "desc" } }, { queueItemId: "desc" }],
      select: { queueItem: true },
    }))?.queueItem;
    if (!newest) return null;

    const newestExtra = newest.extra as TaggingQueueItemExtra | null;
    const newestResult = newest.result as TaggingQueueItemResult | null;
    const flags = resolveFeatureClassificationFlags(newestExtra?.featureClassify === true, {
      brand: extra.featureBrand !== false && newestExtra?.featureBrand !== false,
      product: extra.featureProduct !== false && newestExtra?.featureProduct !== false,
      ip: extra.featureIp !== false && newestExtra?.featureIp !== false,
      person: false,
    });
    const hasScopedReview = (newestExtra as { featureReview?: { scoped?: boolean } } | null)?.featureReview?.scoped === true;
    const canForward =
      (newest.status === "completed" || (newest.status === "failed" && newestExtra?.featureRetryInPlace)) &&
      newestResult?.error !== CANCELLED_TASK_ERROR_CODE && newestResult?.error !== SUPERSEDED_FEATURE_RETRY_CODE &&
      !hasScopedReview &&
      isFeatureRecognitionIncomplete(newestResult?.featureDecision) &&
      (flags.brand || flags.product || flags.ip);
    if (canForward) {
      // The worker's Prisma guard confines model mutations to its own row. This
      // handoff checks both rows explicitly and rolls back if retiring the old row loses ownership.
      const pending = await tx.$executeRaw`
        UPDATE "TaggingQueueItem" AS target
        SET "status" = 'pending', "startsAt" = NULL, "endsAt" = NULL, "updatedAt" = now(),
            "extra" = ${JSON.stringify(buildFeatureRetryExtra(newest, flags))}::jsonb
        WHERE target."id" = ${newest.id} AND target."teamId" = ${current.teamId}
          AND target."assetObjectId" = ${current.assetObjectId}
          AND target."status" = ${newest.status}::"TaggingQueueStatus"
          AND target."updatedAt" = ${newest.updatedAt}
          AND EXISTS (
            SELECT 1 FROM "TaggingQueueItem" AS active
            WHERE active."id" = ${current.id} AND active."teamId" = ${current.teamId}
              AND active."status" = 'processing'
              AND active."startsAt" IS NOT DISTINCT FROM ${current.startsAt}::timestamptz
              AND active."extra"->>'executionAttempt' IS NOT DISTINCT FROM ${extra.executionAttempt ?? null}::text
          )
      `;
      if (pending !== 1) throw Error("FEATURE_REVIEW_CHANGED");
    }

    const skipped = await tx.taggingQueueItem.updateMany({
      where: {
        id: current.id, teamId: current.teamId, status: "processing", startsAt: current.startsAt,
        ...(extra.executionAttempt && { extra: { path: ["executionAttempt"], equals: extra.executionAttempt } }),
      },
      data: {
        status: "failed",
        endsAt: new Date(),
        result: {
          ...(current.result as TaggingQueueItemResult),
          error: SUPERSEDED_FEATURE_RETRY_CODE,
          message: "Retry superseded by a newer review batch",
          supersededByQueueItemId: newest.id,
        } as Prisma.InputJsonObject,
      },
    });
    if (!skipped.count) throw Error("FEATURE_REVIEW_CHANGED");
    return { newestQueueItemId: newest.id, forwarded: Boolean(canForward) };
  });
}

/** Merge only feature evidence; keep tags, metadata, manual edits and reviewed rows intact. */
export async function saveFeatureRetry(
  teamId: number,
  sourceId: number,
  jobId: number,
  features: TaggingQueueItemResult,
  sourceStartedAt?: string | null,
) {
  await assertQueueExecutionOwned();
  await prisma.$transaction(async (tx) => {
    const source = await tx.taggingQueueItem.findFirstOrThrow({ where: { id: sourceId, teamId } });
    const inPlace = sourceId === jobId && (source.extra as TaggingQueueItemExtra)?.featureRetryInPlace === true;
    if (
      source.status !== (inPlace ? "processing" : "completed") ||
      (source.startsAt?.toISOString() ?? null) !== (sourceStartedAt ?? null)
    )
      throw Error("FEATURE_RETRY_SUPERSEDED");
    if (isScopedFeatureReviewComplete(source) || inPlace &&
        (source.extra as { featureReview?: { scoped?: boolean } })?.featureReview?.scoped === true) throw Error("FEATURE_REVIEW_ALREADY_COMPLETE");
    const newer = await tx.taggingAuditItem.findFirst({
      where: newerAuditWhere(source, jobId),
      select: { id: true },
    });
    if (newer) throw Error("FEATURE_RETRY_SUPERSEDED");
    const old = (source.result ?? {}) as TaggingQueueItemResult;
    const evidence = { ...old };
    delete evidence.error;
    delete evidence.message;
    const merged = { ...evidence, ...features, outputTypes: { ...old.outputTypes, features: true } };
    const updated = await tx.taggingQueueItem.updateMany({
      where: { id: sourceId, teamId, updatedAt: source.updatedAt },
      data: {
        result: merged as Prisma.InputJsonObject,
        ...(inPlace ? { status: "completed" as const, endsAt: new Date() } : {}),
      },
    });
    if (!updated.count) throw Error("FEATURE_REVIEW_CHANGED");
    const pending = await tx.taggingAuditItem.findFirst({
      where: { teamId, queueItemId: sourceId, status: "pending" },
      select: { id: true },
    });
    const hasCandidates =
      !!features.featureDecision?.decision.result?.matches.length ||
      !!features.brandRecommendation ||
      !!features.ipRecommendation ||
      !!features.productRecommendation;
    if (!pending && hasCandidates)
      await tx.taggingAuditItem.create({
        data: {
          teamId,
          assetObjectId: source.assetObjectId,
          queueItemId: sourceId,
          status: "pending",
          tagPath: [],
          leafTagId: null,
          score: 0,
        },
      });
    await assertQueueExecutionOwned();
    if (!inPlace) await tx.taggingQueueItem.update({
      where: { id: jobId, teamId },
      data: {
        status: "completed",
        endsAt: new Date(),
        result: { outputTypes: { tags: false, fields: false, features: true } },
      },
    });
  });
}
