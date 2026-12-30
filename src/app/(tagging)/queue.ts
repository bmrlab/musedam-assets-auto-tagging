import { getQueueFeatureBudgetMs, getVideoRetrievalDeadline } from "@/lib/feature-decision/config";
import { redirectSupersededFeatureRetry, saveFeatureRetry } from "./tagging/review/feature-retry-worker";
import { JinaUnavailableError } from "@/lib/brand/jina-circuit";
import { FeatureBudgetExceededError, withFeatureBudget } from "@/lib/tagging/operation-budget";
import { getAssetFeatureImageMode, getTaggingCreditQuote } from "@/lib/tagging-credit";
import { assertTeamTaggingEnabled, TeamTaggingSuspendedError } from "@/lib/tagging/team-suspension";
import { runWithQueueExecution, throwIfQueueAborted } from "@/lib/tagging/queue-execution";
import { getTagConfigVersion } from "@/lib/tagging/tag-config-version";
import { createVersionedTagTreeCache } from "@/lib/tagging/tag-tree-cache";
import { randomUUID } from "node:crypto";
import "server-only";

import { isTagTreeJob, processTagTreeQueueItem } from "@/app/tags/tagTreeQueue";
import { isTagImportJob, processTagImportQueueItem } from "@/app/tags/tagImportJobs";
import {
  isPersonImportJob,
  PERSON_IMPORT_JOB_KIND,
  processPersonImportQueueItem,
} from "@/lib/person/person-import-jobs";
import { getFeatureThresholds } from "@/lib/tagging/feature-threshold-settings";
import { rethresholdFeatures } from "@/lib/tagging/rethreshold-features";
import { classifyAssetBrandRecommendation } from "@/lib/brand/tagging-brand-classification";
import { classifyAssetFeatures, getFeatureDecisionMode } from "@/lib/feature-decision/classify";
import { hasFeatureRecognitionFailure, isVideoFeatureCoverageIncomplete } from "@/lib/feature-decision/completion";
import { refreshQueuedAsset } from "@/lib/tagging/refresh-asset";
import { extractVideoOcrFrame } from "@/lib/tagging/video-frame";
import { getAssetOcrSegments } from "@/lib/feature-decision/asset-ocr";
import { buildFeatureRecommendations } from "@/lib/feature-decision/recommendations";
import type { FeatureDecisionDiagnostics } from "@/lib/feature-decision/types";
import { classifyVideoAssetFeatures, prepareVideoAssetEvidence } from "@/lib/feature-decision/video-classification";
import {
  isVideoClassificationBusy,
  tryAcquireVideoClassificationSlot,
} from "@/lib/feature-decision/video-classification-slot";
import {
  FeatureClassificationFlags,
  isFeatureLibrarySupportedAsset,
  isVideoAssetExtension,
  resolveFeatureClassificationFlags,
} from "@/lib/feature-library";
import { classifyAssetIpRecommendation } from "@/lib/ip/tagging-ip-classification";
import { rootLogger } from "@/lib/logging";
import {
  evaluatePersonMatchCandidates,
  getPersonFaceBestRawSimilarity,
  isAcceptedPersonFace,
  isReviewablePersonFace,
  personSimilarityToConfidence,
} from "@/lib/person/person-match-policy";
import {
  classifyAssetPersonRecommendation,
  detectAssetPersonFaces,
} from "@/lib/person/tagging-person-classification";
import { getAcceptedProductMatches } from "@/lib/product/product-match-policy";
import { classifyAssetProductRecommendation } from "@/lib/product/tagging-product-classification";
import { idToSlug, slugToId } from "@/lib/slug";
import {
  fetchRemoteImageSource,
  prepareImageInput,
  preparePersonImageInput,
  readRemoteImageDimensions,
  type RemoteImageSource,
} from "@/lib/tagging/classification-image";
import { buildParentSelect, buildTagNamePath, TagWithParentChain } from "@/lib/tagging/tag-level";
import { retrieveTeamCredentials } from "@/musedam/apiKey";
import { bindFeatureIdentifiersToMuseDAMMaterial, setAssetTagsToMuseDAM } from "@/musedam/assets";
import { collectMuseFeatureIdentifierIdsForQueueItem } from "@/musedam/collect-muse-feature-identifier-ids";
import { requestMuseDAMAPI } from "@/musedam/lib";
import { MuseDAMID } from "@/musedam/types";
import {
  AssetObject,
  AssetObjectExtra,
  AssetObjectTags,
  Prisma,
  TaggingAuditStatus,
  TaggingBrandRecommendation,
  TaggingFaceFeatures,
  TaggingIpRecommendation,
  TaggingPersonRecommendation,
  TaggingProductRecommendation,
  TaggingQueueItem,
  TaggingQueueItemExtra,
  TaggingQueueItemResult,
  TagWithChildren,
} from "@/prisma/client";
import prisma from "@/prisma/prisma";
import pLimit from "p-limit";
import { detectAspectRatioGroups, mergeAiSizeTags, resolveAspectRatioTags } from "./aspect-ratio";
import { getBrandRecommendationTagIdsFromQueueResult } from "./brand-recommendation";
import { fetchTagsTreeForTagging } from "./evidence-policy-server";
import {
  collectFeatureTagCandidates,
  fillRequiredGroupsFromFeatures,
  resolveExclusiveSiblingsAcrossSources,
} from "./exclusive-siblings";
import { getIpRecommendationTagIdsFromQueueResult } from "./ip-recommendation";
import {
  getAcceptedPersonRecommendationTagIds,
  getReviewablePersonRecommendationTagIds,
} from "./person-recommendation";
import { flushMetadataSettingAudits } from "@/musedam/metadata-settings-audit";
import { createHash } from "node:crypto";
import { predictMetadata } from "@/lib/metadata/predict";
import { applyMetadataPredictions } from "@/musedam/metadata";
import { predictAssetTags, predictUnparsedSizeTags } from "./predict";
import { getProductRecommendationTagIdsFromQueueResult } from "./product-recommendation";
import { RECOGNITION_ACCURACY_CONFIG } from "./prompt";
import { loadFairQueueCandidates } from "./queue-candidates";
import { getPendingQueueLogSummary } from "./queue-log-summary";
import {
  ASSET_TAGGING_CONCURRENCY,
  PROCESSING_TIMING_VERSION,
  TAG_TREE_RESERVED_CONCURRENCY,
  TEST_TAGGING_CONCURRENCY,
  TOTAL_QUEUE_CONCURRENCY,
} from "./queue-config";
import { IS_QUEUE_WORKER_CHILD, QUEUE_PAUSED_BY_ENV, USE_QUEUE_WORKER_PROCESS } from "./queue-role";
import { pickPendingQueueItems } from "./queue-schedule";
import { getTaggingSettings } from "./tagging/settings/lib";
import { SourceBasedTagPredictions, SourceWeights, TagWithScore } from "./types";

function normalizeTaggingErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const maybeCode = (error as { code?: unknown }).code;
    if (typeof maybeCode === "string" && maybeCode.length > 0) return maybeCode;
  }
  if (typeof error === "string" && error.length > 0) return error;
  return "UNKNOWN";
}

// 辅助函数：从 MuseDAM 标签构建 AssetObjectTags
async function buildAssetObjectTags(
  teamId: number,
  musedamTags: { id: MuseDAMID; name: string }[],
): Promise<AssetObjectTags> {
  const tagSlugs = musedamTags.map(({ id: musedamTagId }) => idToSlug("assetTag", musedamTagId));
  const fields = { id: true, slug: true, name: true } as const;
  const assetTags = await prisma.assetTag.findMany({
    where: { deletedAt: null, teamId, slug: { in: tagSlugs } },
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

function hasBrandRecommendedTags(
  brandRecommendation: TaggingBrandRecommendation | null,
): brandRecommendation is TaggingBrandRecommendation {
  return Boolean(
    brandRecommendation &&
      Array.isArray(brandRecommendation.recommendedTags) &&
      brandRecommendation.recommendedTags.length > 0,
  );
}

function hasIpRecommendedTags(
  ipRecommendation: TaggingIpRecommendation | null,
): ipRecommendation is TaggingIpRecommendation {
  return Boolean(
    ipRecommendation &&
      Array.isArray(ipRecommendation.recommendedTags) &&
      ipRecommendation.recommendedTags.length > 0,
  );
}

function hasProductRecommendedTags(
  productRecommendation: TaggingProductRecommendation | null,
): productRecommendation is TaggingProductRecommendation {
  return Boolean(
    productRecommendation &&
      getProductRecommendationTagIdsFromQueueResult({ productRecommendation }).length > 0,
  );
}

function hasPersonRecommendedTags(
  personRecommendation: TaggingPersonRecommendation | null,
): personRecommendation is TaggingPersonRecommendation {
  return getReviewablePersonRecommendationTagIds(personRecommendation).length > 0;
}

function getBestPersonRecommendationConfidence(
  personRecommendation: TaggingPersonRecommendation | null,
) {
  return Math.max(
    0,
    ...(personRecommendation?.faces
      .filter(isReviewablePersonFace)
      .map((face) =>
        personSimilarityToConfidence(getPersonFaceBestRawSimilarity(face) ?? Number.NaN),
      ) ?? []),
  );
}

export async function enqueueTaggingTask({
  assetObject,
  matchingSources,
  recognitionAccuracy,
  sourceWeights,
  featureClassify = true,
  featureClassifications,
  taskType = "default",
  featureImageMode,
}: {
  assetObject: AssetObject;
  matchingSources?: {
    basicInfo: boolean;
    materializedPath: boolean;
    contentAnalysis: boolean;
    tagKeywords: boolean;
  };
  recognitionAccuracy?: "precise" | "balanced" | "broad";
  /** Test-page weights; queued test tasks score with this snapshot instead of team settings. */
  sourceWeights?: SourceWeights;
  featureClassify?: boolean;
  featureClassifications?: Partial<FeatureClassificationFlags>;
  taskType?: "default" | "test" | "manual" | "scheduled";
  featureImageMode?: boolean;
}): Promise<TaggingQueueItem> {
  const teamId = assetObject.teamId;
  const classifications = resolveFeatureClassificationFlags(
    featureClassify,
    featureClassifications,
  );

  const imageMode = featureImageMode ?? getAssetFeatureImageMode(await getTaggingSettings(teamId), assetObject);
  const creditQuote = getTaggingCreditQuote(imageMode, assetObject);
  const taggingQueueItem = await prisma.$transaction(async (tx) => {
    // Serialize enqueue with administrative suspension, including concurrent batches.
    await tx.$queryRaw`SELECT "id" FROM "Team" WHERE "id" = ${teamId} FOR UPDATE`;
    await assertTeamTaggingEnabled(teamId, tx);
    return tx.taggingQueueItem.create({
      data: {
        teamId: teamId,
        assetObjectId: assetObject.id,
        status: "pending",
        taskType,
        extra: {
          featureImageMode: imageMode,
          ...creditQuote,
          matchingSources,
          recognitionAccuracy,
          ...(sourceWeights ? { sourceWeights } : {}),
          featureClassify,
          featureBrand: classifications.brand,
          featureProduct: classifications.product,
          featurePerson: classifications.person,
          featureIp: classifications.ip,
        } as TaggingQueueItemExtra,
      },
    });
  });

  const assetExtra = assetObject.extra as AssetObjectExtra | null;
  const extension = assetExtra?.extension?.trim() || assetObject.name.split(".").at(-1);
  const isVideo = isVideoAssetExtension(extension);
  const isImage = !isVideo && isFeatureLibrarySupportedAsset(extension);
  rootLogger.info({
    msg: "Tagging task enqueued",
    teamId,
    assetObjectId: assetObject.id,
    queueItemId: taggingQueueItem.id,
    taskType,
    imageCount: Number(isImage),
    videoCount: Number(isVideo),
    otherCount: Number(!isImage && !isVideo),
    featureImageMode: imageMode,
    summary: `图片${Number(isImage)}，视频${Number(isVideo)}，图像模式${imageMode ? "开启" : "关闭"}`,
  });

  // 入队后立即触发一次队列处理，不必等外部调度器的下一轮 tick（线上 15s）。
  kickQueueProcessing();

  return taggingQueueItem;
}

// 入队触发的节流闸：同一进程内 2 秒内的多次 kick 合并为一次（尾沿触发），
// 批量入队几百条也只会按每 2 秒一次的节奏触发处理，而不是每条触发一次。
// 不按"上一轮跑完"来合并，因为一轮会等所有领取到的任务处理完（可能几分钟），
// 期间新入队的任务不该被卡住。多轮重叠是安全的：任务领取靠数据库条件更新
// （pending -> processing），并发上限由进程级 queueConcurrencyLimit 兜底。
// 本进程不处理打标队列、不跑特征向量补算（任务留在 pending 不丢）的两种情况：
// QUEUE_PAUSED=true 紧急暂停；或者队列已交给 worker 子进程（见 queue-role.ts）。
export const IS_QUEUE_PAUSED = QUEUE_PAUSED_BY_ENV || USE_QUEUE_WORKER_PROCESS;

const KICK_THROTTLE_MS = 2000;
let lastKickAt = 0;
let pendingKick: ReturnType<typeof setTimeout> | null = null;

export function kickQueueProcessing(): void {
  if (IS_QUEUE_PAUSED || pendingKick) return;
  const delay = Math.max(0, lastKickAt + KICK_THROTTLE_MS - Date.now());
  pendingKick = setTimeout(() => {
    pendingKick = null;
    lastKickAt = Date.now();
    processPendingQueueItems().catch((error) => {
      rootLogger.error({ msg: "kickQueueProcessing failed", err: error });
    });
  }, delay);
}

export async function processQueueItem({
  assetObject: queuedAssetObject,
  tagsTreeLoader,
  ...queueItem
}: TaggingQueueItem & {
  assetObject: AssetObject | null;
  /** 同一批次内按团队复用标签树；未传时每次预测各自查库。 */
  tagsTreeLoader?: TagsTreeLoader;
}): Promise<void> {
  const logger = rootLogger.child({
    teamId: queueItem.teamId,
    assetObjectId: queueItem.assetObjectId,
    queueItemId: queueItem.id,
  });
  if (!queuedAssetObject) {
    logger.warn("assetObject is missing, skip processQueueItem");
    return;
  }

  let assetObject: AssetObject = queuedAssetObject;
  logger.info("processQueueItem started");
  // 每个并行步骤结束时记一条（距任务开始的耗时）：任务卡住时，没出现"finished"的那一步就是卡住的地方
  const taskStartedAt = Date.now();
  const logStepFinished = <T>(step: string, promise: Promise<T>): Promise<T> =>
    promise.finally(() =>
      logger.info({
        msg: "processQueueItem step finished",
        step,
        elapsedMs: Date.now() - taskStartedAt,
      }),
    );
  let featureDecision: FeatureDecisionDiagnostics | undefined;
  let tagImageEvidence: TaggingQueueItemExtra["tagImageEvidence"];

  try {
    await assertTeamTaggingEnabled(queueItem.teamId);
    const extra = queueItem.extra as TaggingQueueItemExtra;
    if (extra?.featureRetryInPlace) {
      const redirect = await redirectSupersededFeatureRetry(queueItem);
      if (redirect) {
        logger.info({ msg: "Feature retry superseded by newer review batch", ...redirect });
        return;
      }
    }
    assetObject = await logStepFinished("refreshMuseDAMAsset", refreshQueuedAsset(queueItem.teamId, assetObject));
    throwIfQueueAborted();
    const featureRetrySourceId = extra?.featureRetrySourceQueueItemId;
    const featureClassify = extra?.featureClassify === true;
    // Missing child fields are legacy queue items, for which all classifications were enabled.
    const featureClassifications = resolveFeatureClassificationFlags(featureClassify, {
      brand: extra?.featureBrand,
      product: extra?.featureProduct,
      person: extra?.featurePerson,
      ip: extra?.featureIp,
    });
    const assetExtra = assetObject.extra as AssetObjectExtra | null;
    const supportsFeatureClassification = isFeatureLibrarySupportedAsset(assetExtra?.extension);
    const hasFeatureClassifications =
      supportsFeatureClassification && Object.values(featureClassifications).some(Boolean);
    const thumbnailUrl = assetExtra?.thumbnailAccessUrl;
    const isVideo = isVideoAssetExtension(assetExtra?.extension);
    const downloadUrl = assetExtra?.downloadUrl?.trim();
    const detectionImageUrl = isVideo ? undefined : downloadUrl || thumbnailUrl;
    // 人脸检测和画幅比例仍可复用缩略图；URL-based 目标检测共用原图。
    let thumbnailSourcePromise: Promise<RemoteImageSource> | null = null;
    const getThumbnailSource = (url: string) =>
      (thumbnailSourcePromise ??= fetchRemoteImageSource(url, "task thumbnail"));
    // Feature classification (brand/IP/product/person): first skip empty feature libraries.
    // Brand/IP/product share the prepared image or sampled video frames.
    // Person independently keeps the dimensions of its source.
    // Person path only: detect faces first (for AI faceFeatures + reused matching), then run AI
    // tagging in parallel with person matching. Other paths keep starting AI tagging early.
    const teamId = queueItem.teamId;
    // 权重在处理时按团队当前设置读取，修改后对排队中的任务立即生效；测试任务使用入队时的测试页权重。
    // 每次运行都会把实际权重写回 extra，非测试任务不能据此读取，否则重置重跑会沿用旧权重。
    const teamSetting = await getTaggingSettings(teamId);
    const tagsEnabledForTask = !featureRetrySourceId && (teamSetting.isTaggingEnabled || queueItem.taskType === "test" && !teamSetting.isMetadataEnabled);
    const tagsTree = tagsEnabledForTask && tagsTreeLoader ? await tagsTreeLoader(teamId) : undefined;
    const metadataTeam = await prisma.team.findUniqueOrThrow({ where: { id: teamId }, select: { id: true, slug: true } });
    let metadataEligibleForTask = false;
    const metadataPredictions = !featureRetrySourceId && teamSetting.isMetadataEnabled
      ? await predictMetadata(assetObject, metadataTeam, { ...teamSetting, matchingSources: extra?.matchingSources ?? teamSetting.matchingSources, recognitionAccuracy: extra?.recognitionAccuracy ?? teamSetting.recognitionAccuracy }, eligible => { metadataEligibleForTask = eligible; }) : [];
    const prepareDetectionInput = (source: RemoteImageSource) =>
      prepareImageInput(source, "feature classification", {
        preserveOriginal: featureClassifications.product,
      });
    let sharedImagePromise: ReturnType<typeof loadSharedImage> | undefined;
    const getSharedImage = () => sharedImagePromise ??= loadSharedImage();
    const loadSharedImage = () => detectionImageUrl
      ? (
          detectionImageUrl === thumbnailUrl
            ? getThumbnailSource(detectionImageUrl)
            : fetchRemoteImageSource(detectionImageUrl, "feature classification")
        )
          .then(prepareDetectionInput)
          .catch(async (error) => {
            if (!thumbnailUrl || detectionImageUrl === thumbnailUrl) throw error;
            logger.warn({
              msg: "Original image unavailable for feature classification, falling back to thumbnail",
              error: error instanceof Error ? error.message : String(error),
            });
            return prepareDetectionInput(await getThumbnailSource(thumbnailUrl));
          })
          .catch((error) => {
            logger.warn({
              msg: "feature classification image fetch failed, skipping feature classification",
              err: error,
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          })
      : Promise.resolve(null);
    let sharedThumbnailImagePromise: ReturnType<typeof prepareDetectionInput> | undefined;
    const getPreparedThumbnail = () => sharedThumbnailImagePromise ??=
      getThumbnailSource(thumbnailUrl!).then(prepareDetectionInput);
    const imageMode = extra?.featureImageMode ?? getAssetFeatureImageMode(teamSetting, assetObject);
    let sharedVideoPromise: ReturnType<typeof prepareVideoAssetEvidence> | undefined;
    let sharedVideoStage: string | undefined;
    let observeSharedVideo: ((stage: string) => void) | undefined;
    const getSharedVideo = (onProgress?: (stage: string) => void) => {
      if (onProgress) {
        observeSharedVideo = onProgress;
        if (sharedVideoStage) onProgress(sharedVideoStage);
      }
      return sharedVideoPromise ??= prepareVideoAssetEvidence({
        teamId, queueItemId: queueItem.id, assetObjectId: assetObject.id,
        videoUrl: downloadUrl!, imageMode: true,
        enabledTypes: featureClassifications.product ? ["product"] : [],
        onProgress: (stage) => {
          sharedVideoStage = stage;
          observeSharedVideo?.(stage);
        },
        preparationTimeoutMs: Math.max(0, Math.min(60_000,
          QUEUE_ITEM_TIMEOUT_MS - (Date.now() - taskStartedAt) - 30_000)),
      });
    };
    const loadTagImage = async () => {
      if (isVideo && downloadUrl) {
        try {
          const { sourceImage } = (await getSharedVideo()).video;
          if (sourceImage) return sourceImage;
          logger.warn({ msg: "Tag image video contact sheet unavailable, falling back to thumbnail" });
        } catch (error) {
          throwIfQueueAborted();
          logger.warn({ msg: "Tag image video sampling failed, falling back to thumbnail",
            error: error instanceof Error ? error.message : String(error) });
        }
      }
      const image = isVideo && thumbnailUrl
        ? await getPreparedThumbnail()
        : await getSharedImage();
      return image?.dataUrl ?? null;
    };
    const emptyTags = { predictions: [], tagsWithScore: [], extra: {} };
    const runTagPrediction: typeof predictAssetTags = (...args) => tagsEnabledForTask
      ? predictAssetTags(...args) : Promise.resolve(emptyTags);
    const predictOptionsBase = {
      allowEmptyResult: true,
      ...(imageMode && supportsFeatureClassification ? { loadImage: loadTagImage } : {}),
      matchingSources: extra?.matchingSources,
      recognitionAccuracy: extra?.recognitionAccuracy,
      sourceWeights: (queueItem.taskType === "test" && extra?.sourceWeights) || teamSetting.sourceWeights,
      ...(tagsTree ? { tagsTree } : {}),
    };
    // Defer AI tagging only when person face features may be needed; otherwise preserve old timing.
    const mayNeedFaceFeatures =
      supportsFeatureClassification && featureClassifications.person && Boolean(thumbnailUrl);
    let predictTagsPromise: ReturnType<typeof predictAssetTags> | null = mayNeedFaceFeatures
      ? null
      : runTagPrediction(assetObject, predictOptionsBase);
    let brandRecommendationPromise: Promise<
      Awaited<ReturnType<typeof classifyAssetBrandRecommendation>>
    > = Promise.resolve(null);
    let ipRecommendationPromise: Promise<
      Awaited<ReturnType<typeof classifyAssetIpRecommendation>>
    > = Promise.resolve(null);
    let productRecommendationPromise: Promise<
      Awaited<ReturnType<typeof classifyAssetProductRecommendation>>
    > = Promise.resolve(null);
    let personRecommendationPromise: Promise<
      Awaited<ReturnType<typeof classifyAssetPersonRecommendation>>
    > = Promise.resolve(null);
    let unacceptedIdentityTagIds: number[] = [];

    if (hasFeatureClassifications && (isVideo || thumbnailUrl || detectionImageUrl)) {
      const [logoCount, productCount, ipCount, personCount] = await Promise.all([
        featureClassifications.brand
          ? prisma.logoVector.count({ where: { teamId, enabled: true, status: "completed" } })
          : 0,
        featureClassifications.product
          ? prisma.productVector.count({ where: { teamId, enabled: true, status: "completed" } })
          : 0,
        featureClassifications.ip
          ? prisma.ipVector.count({ where: { teamId, enabled: true, status: "completed" } })
          : 0,
        featureClassifications.person
          ? prisma.personVector.count({ where: { teamId, enabled: true, status: "completed" } })
          : 0,
      ]);

      if (logoCount + productCount + ipCount + personCount > 0) {
        const featureBudgetMs = Math.max(
          0,
          Math.min(
            getQueueFeatureBudgetMs(isVideo, extra?.featureImageMode ?? getAssetFeatureImageMode(teamSetting, assetObject)),
            QUEUE_ITEM_TIMEOUT_MS - (Date.now() - taskStartedAt) - 30_000,
          ),
        );
        const withFallback = <T>(p: Promise<T>, fn: string): Promise<T | null> =>
          logStepFinished(fn, p).catch((error) => {
            if (error instanceof JinaUnavailableError && getFeatureDecisionMode() === "legacy") {
              featureDecision = {
                mode: "legacy",
                degradation: { reason: "jina_unavailable", budgetMs: featureBudgetMs },
                ocr: { status: "disabled", segments: [] },
                decision: { status: "failed", error: error.message },
              };
            }
            logger.warn({
              msg: `${fn} failed, continuing without recommendation`,
              classificationFn: fn,
              err: error,
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          });

        // Start logo, product and IP classification without waiting for face detection.
        if (logoCount + ipCount + productCount > 0 && (isVideo || detectionImageUrl)) {

          const mode = getFeatureDecisionMode();
          if (isVideo || mode === "llm") {
            let completedOcr: FeatureDecisionDiagnostics["ocr"] | undefined;
            const featureStarted = Date.now();
            let featureStage = "preparation";
            const classificationInput = {
              allowTextFallback: true,
              onProgress: (stage: string) => {
                featureStage = stage;
                logger.info({ msg: "Feature stage started", stage, elapsedMs: Date.now() - featureStarted });
              },
              onOcr: (ocr: FeatureDecisionDiagnostics["ocr"]) => {
                if (completedOcr?.status !== "completed") completedOcr = ocr;
              },
              teamId,
              queueItemId: queueItem.id,
              assetObjectId: assetObject.id,
              fileName: extra?.matchingSources?.basicInfo === false ? undefined : assetObject.name,
              folderPath: assetObject.materializedPath,
              ocrSegments: getAssetOcrSegments(assetExtra, assetObject.content),
              // Legacy tasks without a snapshot use the current team setting.
              imageMode: extra?.featureImageMode ?? getAssetFeatureImageMode(teamSetting, assetObject),
              mode,
              enabledTypes: [
                ...(logoCount > 0 ? ["logo" as const] : []),
                ...(productCount > 0 ? ["product" as const] : []),
                ...(ipCount > 0 ? ["ip" as const] : []),
              ],
            };
            const combined = withFeatureBudget(featureBudgetMs, async () => {
              let result: Awaited<ReturnType<typeof classifyAssetFeatures>> | null = null;
              let videoSignal: AbortSignal | undefined;
              let usedVideoThumbnail = false;
              let videoRetrievalTimedOut = false;
              if (isVideo && downloadUrl) {
                videoSignal = AbortSignal.timeout(
                  Math.max(0, QUEUE_ITEM_TIMEOUT_MS - (Date.now() - taskStartedAt) - VIDEO_QUEUE_FINISH_BUFFER_MS),
                );
                const retrievalDeadlineAt = mode === "llm"
                  ? getVideoRetrievalDeadline(featureStarted, featureBudgetMs, imageMode)
                  : undefined;
                result = await withFallback(
                  classifyVideoAssetFeatures({ ...classificationInput, videoUrl: downloadUrl, signal: videoSignal,
                    ...(retrievalDeadlineAt === undefined ? {} : {
                      retrievalDeadlineAt,
                      featureDeadlineAt: featureStarted + featureBudgetMs,
                      preparationTimeoutMs: Math.max(0, Math.min(60_000, retrievalDeadlineAt - Date.now())),
                    }),
                    ...(imageMode ? { prepareVideo: () => getSharedVideo(classificationInput.onProgress) } : {}) })
                    .catch((error: unknown) => {
                      videoRetrievalTimedOut = error instanceof FeatureBudgetExceededError ||
                        (error instanceof Error && error.name === "TimeoutError");
                      throw error;
                    }),
                  "classifyVideoAssetFeatures",
                );
                throwIfQueueAborted();
              }
              if (!result && !videoSignal?.aborted) {
                const imageInput = isVideo && thumbnailUrl
                  ? await withFallback(getPreparedThumbnail(), "prepareVideoThumbnail")
                  : await getSharedImage();
                if (imageInput) {
                  usedVideoThumbnail = isVideo;
                  let ocrImage: string | undefined;
                  if (isVideo && downloadUrl && !videoRetrievalTimedOut && mode === "llm" && !classificationInput.ocrSegments.length && process.env.OCR_MODEL?.trim()) {
                    try {
                      ocrImage = await extractVideoOcrFrame(downloadUrl, assetExtra?.duration);
                    } catch (error) {
                      throwIfQueueAborted();
                      logger.warn({ msg: "Video OCR frame unavailable, using thumbnail", err: error });
                    }
                  }
                  result = await withFallback(
                    classifyAssetFeatures({
                      ...classificationInput, imageInput, ocrImage,
                      // The remaining budget is for recall and decision, including thumbnail fallback.
                      ...(videoRetrievalTimedOut ? { boxes: { logo: [], product: [], ip: [] } } : {}),
                    }),
                    "classifyAssetFeatures",
                  );
                } else if (!videoSignal) {
                  featureDecision = {
                    mode,
                    ocr: { status: "skipped", segments: [] },
                    decision: { status: "skipped", error: "Source image unavailable" },
                  };
                  return null;
                }
              }
              if (!result) {
                featureDecision = {
                  mode,
                  ...(videoRetrievalTimedOut ? {
                    degradation: { reason: "budget_exceeded", budgetMs: featureBudgetMs },
                    progress: { stage: featureStage, elapsedMs: Date.now() - featureStarted },
                  } : {}),
                  ocr: completedOcr ?? { status: "skipped", segments: [] },
                  decision: {
                    status: "failed",
                    error: isVideo
                      ? "Video feature classification failed"
                      : "Feature candidate processing failed; no embedding fallback applied",
                  },
                };
                return null;
              }
              featureDecision = result.diagnostics;
              const video = featureDecision.video;
              const framesRequested = video?.retrievalFrameTimestamps?.length ?? video?.frameTimestamps.length;
              const partialFrames = video?.framesRetrieved !== undefined &&
                framesRequested !== undefined && video.framesRetrieved < framesRequested;
              if (partialFrames || usedVideoThumbnail) {
                featureDecision.progress = {
                  stage: usedVideoThumbnail ? "thumbnail_fallback" : "partial_video_retrieval",
                  elapsedMs: Date.now() - featureStarted,
                };
                logger.warn({ msg: "Video feature coverage incomplete",
                  stage: featureDecision.progress.stage,
                  framesRetrieved: video?.framesRetrieved, framesRequested });
              }
              if (featureDecision.timings || featureDecision.imageFallback) {
                logger.info({ msg: "Feature decision stages completed", timings: featureDecision.timings,
                  decisionInputMode: featureDecision.decisionInputMode,
                  textFallbackUsed: featureDecision.imageFallback?.used ?? false,
                  fallbackReason: featureDecision.imageFallback?.reason,
                  framesRetrieved: video?.framesRetrieved, framesRequested,
                  ...(video && {
                    sampling: video.sampling, frameTimestamps: video.frameTimestamps,
                    retrievalFrameTimestamps: video.retrievalFrameTimestamps,
                    frameLoadFailures: video.frameLoadFailures,
                    detectorFallbacks: video.detectorFallbacks,
                    candidatesRetrieved: featureDecision.retrieval?.candidatesRetrieved,
                    candidatesSentToDecision: video.candidatesSentToDecision,
                    rejectedByVideoEvidence: video.rejectedByVideoEvidence,
                    evidenceRechecks: video.evidenceRechecks,
                    decidedCandidates: featureDecision.decision.result?.matches.map(({ candidateId, confidence }) =>
                      ({ candidateId, confidence })),
                  }) });
              }
              if (result.diagnostics.retrieval?.errors.length && result.diagnostics.retrieval.errors.every(error => error.includes("JINA_UNAVAILABLE:"))) {
                featureDecision.degradation = { reason: "jina_unavailable", budgetMs: featureBudgetMs };
                featureDecision.decision = { status: "failed", error: "Jina unavailable; ordinary tag prediction retained" };
                return null;
              }
              unacceptedIdentityTagIds = result.unacceptedIdentityTagIds ?? [];
              return buildFeatureRecommendations(result);
            }).catch(error => {
              // Queue cancellation still fails the task. Only the feature deadline is degradable.
              throwIfQueueAborted();
              if (!(error instanceof FeatureBudgetExceededError)) throw error;
              featureDecision = {
                mode,
                degradation: { reason: "budget_exceeded", budgetMs: featureBudgetMs },
                progress: { stage: featureStage, elapsedMs: Date.now() - featureStarted },
                ocr: completedOcr ?? (classificationInput.ocrSegments.length
                  ? { status: "completed", segments: classificationInput.ocrSegments, source: "musedam" }
                  : { status: "skipped", segments: [] }),
                decision: { status: "failed", error: error.message },
              };
              logger.warn({ msg: "Feature budget exhausted; retaining ordinary tag prediction", featureBudgetMs, stage: featureStage });
              return null;
            });
            brandRecommendationPromise = combined.then(
              (result) => result?.brandRecommendation ?? null,
            );
            ipRecommendationPromise = combined.then((result) => result?.ipRecommendation ?? null);
            productRecommendationPromise = combined.then(
              (result) => result?.productRecommendation ?? null,
            );
          } else {
            featureDecision = {
              mode: "legacy",
              ocr: { status: "disabled", segments: [] },
              decision: { status: "skipped", error: "Explicit embedding-only legacy mode" },
            };
            const combined = withFeatureBudget(featureBudgetMs, async () => {
              const imageInput = await getSharedImage();
              if (!imageInput) return null;
              const [brandRecommendation, ipRecommendation, productRecommendation] = await Promise.all([
                logoCount > 0 ? withFallback(classifyAssetBrandRecommendation({ teamId, imageInput }), "classifyAssetBrandRecommendation") : null,
                ipCount > 0 ? withFallback(classifyAssetIpRecommendation({ teamId, imageInput }), "classifyAssetIpRecommendation") : null,
                productCount > 0 ? withFallback(classifyAssetProductRecommendation({
                  teamId, imageInput,
                  fileName: extra?.matchingSources?.basicInfo === false ? undefined : assetObject.name,
                }), "classifyAssetProductRecommendation") : null,
              ]);
              if (featureDecision?.degradation) return null;
              return { brandRecommendation, ipRecommendation, productRecommendation };
            }).catch(error => {
              throwIfQueueAborted();
              if (!(error instanceof FeatureBudgetExceededError)) throw error;
              featureDecision = {
                mode: "legacy",
                degradation: { reason: "budget_exceeded", budgetMs: featureBudgetMs },
                ocr: { status: "disabled", segments: [] },
                decision: { status: "failed", error: error.message },
              };
              return null;
            });
            brandRecommendationPromise = combined.then(result => result?.brandRecommendation ?? null);
            ipRecommendationPromise = combined.then(result => result?.ipRecommendation ?? null);
            productRecommendationPromise = combined.then(result => result?.productRecommendation ?? null);
          }
        }

        // Person: detect once, feed faceCount into AI tagging, reuse detection for matching.
        if (personCount > 0 && thumbnailUrl) {
          const personDetection = await getThumbnailSource(thumbnailUrl)
            .then((source) => preparePersonImageInput(source, "person classification"))
            .then((imageInput) => detectAssetPersonFaces({ imageInput }))
            .catch((error) => {
              logger.warn({
                msg: "detectAssetPersonFaces failed, continuing without person face features",
                err: error,
                error: error instanceof Error ? error.message : String(error),
              });
              return null;
            });

          let faceFeatures: TaggingFaceFeatures | undefined;
          if (personDetection) {
            faceFeatures = {
              faceCount: personDetection.faceCount,
              found: personDetection.found,
            };
            personRecommendationPromise = withFallback(
              classifyAssetPersonRecommendation({
                teamId,
                teamSlug: metadataTeam.slug,
                imageUrl: thumbnailUrl,
                detection: personDetection,
                assetMaterializedPath: assetObject.materializedPath,
                assetFolderIds: Array.isArray(assetExtra?.parentIds)
                  ? assetExtra.parentIds.map((id) => String(id))
                  : [],
              }),
              "classifyAssetPersonRecommendation",
            );
          }
          predictTagsPromise = runTagPrediction(assetObject, {
            ...predictOptionsBase,
            ...(faceFeatures ? { faceFeatures } : {}),
          });
        } else {
          // No person library: keep legacy timing — start AI tagging without waiting on detection.
          predictTagsPromise ??= runTagPrediction(assetObject, predictOptionsBase);
        }
      } else {
        predictTagsPromise ??= runTagPrediction(assetObject, predictOptionsBase);
      }
    }

    const [
      predictionResult,
      brandRecommendation,
      ipRecommendation,
      productRecommendation,
      rawPersonRecommendation,
    ] = await Promise.all([
      logStepFinished(
        "predictAssetTags",
        predictTagsPromise ?? runTagPrediction(assetObject, predictOptionsBase),
      )
        .then((value) => ({ value }))
        .catch((error: unknown) => ({ error })),
      brandRecommendationPromise,
      ipRecommendationPromise,
      productRecommendationPromise,
      personRecommendationPromise,
    ]);
    if (featureRetrySourceId) {
      if (!featureDecision || featureDecision.degradation || isVideoFeatureCoverageIncomplete(featureDecision) || (featureDecision.decision.status !== "completed" && featureDecision.mode !== "legacy") || hasFeatureRecognitionFailure(featureDecision)) {
        throw Object.assign(new Error("Feature retry incomplete"), { code: "FEATURE_RECOGNITION_FAILED" });
      }
      await saveFeatureRetry(teamId, featureRetrySourceId, queueItem.id, {
        featureDecision, brandRecommendation, ipRecommendation, productRecommendation,
      } as TaggingQueueItemResult, extra.featureRetryInPlace ? queueItem.startsAt?.toISOString() ?? null : extra.featureRetrySourceStartedAt);
      logger.info({ msg: "Feature retry completed", sourceQueueItemId: featureRetrySourceId });
      return;
    }
    const hasFeatureFailure = hasFeatureRecognitionFailure(featureDecision) && !featureDecision?.degradation;
    if (hasFeatureFailure && !isVideo) {
      throw Object.assign(new Error("特征识别未完整完成，请重试；已保留诊断记录"), { code: "FEATURE_RECOGNITION_FAILED" });
    }
    const personRecommendation = rawPersonRecommendation
      ? rethresholdFeatures({ personRecommendation: rawPersonRecommendation }, await getFeatureThresholds(teamId)).personRecommendation ?? null
      : null;
    if ("error" in predictionResult) throw predictionResult.error;
    const {
      predictions,
      tagsWithScore: predictedTagsWithScore,
      extra: newExtra,
    } = predictionResult.value;
    tagImageEvidence = newExtra.tagImageEvidence;
    if (newExtra.tagImageEvidence) logger.info({ msg: "Tag prediction image evidence", ...newExtra.tagImageEvidence });
    // 同级互斥硬约束（AI vs 特征库）：特征库认出了互斥组里的某个分支时，AI 仅凭内容猜到的同组其他分支要让位。
    // 放在这里是因为审核项创建、直接写回、结果持久化都从 tagsWithScore 出发，改一处三处一致。
    const exclusiveTagsTree = tagsEnabledForTask ? tagsTree ?? (await fetchTagsTreeForTagging({ teamId })) : [];
    const featureCandidates = collectFeatureTagCandidates({
      brandRecommendation,
      ipRecommendation,
      productRecommendation,
      personRecommendation,
    });
    const exclusiveResolved = resolveExclusiveSiblingsAcrossSources({
      tagsTree: exclusiveTagsTree,
      tagsWithScore: predictedTagsWithScore.filter(
        (tag) => !unacceptedIdentityTagIds.includes(tag.leafTagId),
      ),
      featureCandidates,
    });
    if (featureDecision && unacceptedIdentityTagIds.length) {
      featureDecision.reconciliation = { suppressedIdentityTagIds: unacceptedIdentityTagIds };
    }
    // 必打分类被特征库挤掉后留空时，采用特征库匹配上的标签
    const requiredFromFeatures = fillRequiredGroupsFromFeatures({
      tagsTree: exclusiveTagsTree,
      tagsWithScore: exclusiveResolved.tagsWithScore,
      featureCandidates,
    });
    const crossSource = {
      tagsWithScore: requiredFromFeatures.tagsWithScore,
      dropped: exclusiveResolved.dropped,
    };
    if (requiredFromFeatures.added.length > 0) {
      logger.info({
        msg: "Required groups filled from feature-library matches",
        added: requiredFromFeatures.added.map((tag) => tag.tagPath.join(" > ")),
      });
    }
    if (crossSource.dropped.length > 0) {
      logger.info({
        msg: "Exclusive siblings: AI tags dropped in favor of feature-library matches",
        dropped: crossSource.dropped,
      });
    }
    // 画幅比例确定性打标：标签树里有画幅组（子标签名为 1:1 / 9:16 / 横版 等）时，按素材真实宽高直接打上，
    // 优先用 MuseDAM 同步下来的像素宽高，缺失时退回缩略图（缩放不改变比例）。
    const aspectRatioTags = await resolveAspectRatioTagsForAsset({
      tagsTree: exclusiveTagsTree,
      assetExtra,
      assetName: assetObject.name,
      teamId,
      recognitionAccuracy: newExtra.recognitionAccuracy,
      getThumbnailSource: thumbnailUrl ? () => getThumbnailSource(thumbnailUrl) : undefined,
      logger,
    });
    const tagsWithScore = tagsEnabledForTask ? [...crossSource.tagsWithScore, ...aspectRatioTags] : [];
    const hasAiTags = tagsWithScore.length > 0;
    const effectiveMetadata = metadataPredictions.filter(p => p.effective);
    const acceptedPersonTagIds = getAcceptedPersonRecommendationTagIds(personRecommendation);
    if (personRecommendation?.faces.length) {
      logger.info({
        msg: "Person match acceptance evaluated",
        acceptedFaceCount: personRecommendation.faces.filter(isAcceptedPersonFace).length,
        detectedFaceCount: personRecommendation.faceCount,
        faceDecisions: personRecommendation.faces.map((face) => ({
          detectionIndex: face.detectionIndex,
          classifierRejected: face.noConfidentMatch,
          ...evaluatePersonMatchCandidates(face.topMatches),
        })),
      });
    }
    const brandRecommendationWithTags = hasBrandRecommendedTags(brandRecommendation)
      ? brandRecommendation
      : null;
    const ipRecommendationWithTags = hasIpRecommendedTags(ipRecommendation)
      ? ipRecommendation
      : null;
    const productRecommendationWithTags = hasProductRecommendedTags(productRecommendation)
      ? productRecommendation
      : null;
    const personRecommendationWithTags = hasPersonRecommendedTags(personRecommendation)
      ? personRecommendation
      : null;
    const hasBrandTags = brandRecommendationWithTags !== null;
    const hasIpTags = ipRecommendationWithTags !== null;
    const hasProductTags = productRecommendationWithTags !== null;
    const hasPersonTags = personRecommendationWithTags !== null;

    const hasOrdinaryOutput = exclusiveResolved.tagsWithScore.length > 0 || aspectRatioTags.length > 0 || effectiveMetadata.length > 0;
    if (hasFeatureFailure && !hasOrdinaryOutput) {
      throw Object.assign(new Error("特征识别未完整完成，请重试；已保留诊断记录"), { code: "FEATURE_RECOGNITION_FAILED" });
    }
    if (hasFeatureFailure) {
      logger.warn({ msg: "Video feature recognition incomplete; retaining ordinary output" });
    }
    if (!hasAiTags && !hasBrandTags && !hasIpTags && !hasProductTags && !hasPersonTags && !teamSetting.isMetadataEnabled) {
      throw Object.assign(new Error("No valid tags predicted"), { code: "NO_VALID_TAGS" });
    }
    logger.info({
      msg: "processQueueItem completed",
      tagsWithScoreCount: tagsWithScore.length,
      featureClassify,
      featureClassifications,
      hasBrandTags,
      hasIpTags,
      hasProductTags,
      hasPersonTags,
    });

    // 如果是测试内容，不需要进入审核
    if (queueItem.taskType !== "test") {
      const needsManualReview =
        newExtra.evidencePoliciesPending === true ||
        hasFeatureFailure ||
        isVideoFeatureCoverageIncomplete(featureDecision) ||
        (newExtra.requiredGroupFallback?.unresolved?.length ?? 0) > 0 ||
        newExtra.candidateSelection?.matched === 0;
      const isDirect = teamSetting.taggingMode === "direct" && !needsManualReview;
      if (needsManualReview)
        logger.warn({
          msg: "Tagging result requires manual review",
          teamId,
          unresolved: newExtra.requiredGroupFallback?.unresolved,
          candidateSelection: newExtra.candidateSelection,
        });

      logger.info({
        msg: "Creating review items",
        isDirect,
        tagsWithScoreCount: tagsWithScore.length,
        hasBrandTags,
        hasIpTags,
        hasProductTags,
        hasPersonTags,
        mode: isDirect ? "direct" : "review",
      });

      if (teamSetting.isMetadataEnabled) {
        const metadataApplied = isDirect && effectiveMetadata.length && (await getTaggingSettings(teamId)).isMetadataEnabled
          ? await applyMetadataPredictions(metadataTeam, slugToId("assetObject", assetObject.slug).toString(), effectiveMetadata,
            `metadata:queue:${queueItem.id}:${createHash("sha256").update(JSON.stringify(effectiveMetadata)).digest("hex").slice(0,24)}`) : null;
        await prisma.$transaction(async tx => {
          await tx.metadataAuditItem.updateMany({ where: { teamId, assetObjectId: assetObject.id, status: "pending", queueItemId: { not: queueItem.id } }, data: { status: "rejected" } });
          for (const prediction of effectiveMetadata) {
            const applied = metadataApplied?.applied.includes(prediction.fieldId);
            const skipped = !applied && metadataApplied?.skipped.includes(prediction.fieldId);
            const skipReason = metadataApplied?.skipReasons?.[prediction.fieldId];
            const payload = {
              prediction: skipped ? {
                ...prediction,
                reviewWriteSkipped: true,
                ...(skipReason ? { reviewWriteSkipReason: skipReason } : {}),
              } : prediction,
              status: applied || skipped ? "approved" as const : "pending" as const,
            };
            await tx.metadataAuditItem.upsert({
              where: { queueItemId_fieldId: { queueItemId: queueItem.id, fieldId: prediction.fieldId } },
              create: { teamId, assetObjectId: assetObject.id, queueItemId: queueItem.id, fieldId: prediction.fieldId, ...payload },
              update: payload,
            });
          }
        });
      }
      const createAuditResult = hasAiTags
        ? await createAuditItems({
            assetObject,
            taggingQueueItem: queueItem,
            predictions,
            tagsWithScore,
            status: isDirect ? "approved" : "pending",
          })
        : null;

      if (createAuditResult) {
        if (!createAuditResult.success) {
          logger.error({
            msg: "createAuditItems failed",
            error: createAuditResult.error,
            mode: isDirect ? "direct" : "review",
          });
          // 审核模式依赖 review items；创建失败则标记任务失败，避免出现“任务完成但审核列表为空”
          if (!isDirect) {
            throw new Error("createAuditItems failed");
          }
        } else if (createAuditResult.createdCount === 0) {
          logger.warn({
            msg: "createAuditItems: no audit items created",
            tagsWithScoreCount: tagsWithScore.length,
            mode: isDirect ? "direct" : "review",
          });
        } else {
          logger.info({
            msg: "createAuditItems completed successfully",
            createdCount: createAuditResult.createdCount,
            mode: isDirect ? "direct" : "review",
          });
        }
      }

      if (!isDirect) {
        const hasCreatedAiAuditItems =
          createAuditResult?.success === true && createAuditResult.createdCount > 0;

        if (
          !hasCreatedAiAuditItems &&
          (hasBrandTags || hasIpTags || hasProductTags || hasPersonTags)
        ) {
          const recommendationOnlyReviewResult = await createRecommendationOnlyReviewItem({
            assetObject,
            taggingQueueItem: queueItem,
            brandRecommendation: brandRecommendationWithTags,
            ipRecommendation: ipRecommendationWithTags,
            productRecommendation: productRecommendationWithTags,
            personRecommendation: personRecommendationWithTags,
          });

          if (!recommendationOnlyReviewResult.success) {
            logger.error({
              msg: "createRecommendationOnlyReviewItem failed",
              error: recommendationOnlyReviewResult.error,
            });
            throw new Error("createRecommendationOnlyReviewItem failed");
          }

          logger.info({
            msg: "createRecommendationOnlyReviewItem completed successfully",
            createdCount: recommendationOnlyReviewResult.createdCount,
          });
        } else if (!hasCreatedAiAuditItems && !teamSetting.isMetadataEnabled) {
          throw new Error("No review items created");
        }
      }

      if (isDirect) {
        logger.info({ msg: "Direct mode: starting tag application" });
        const team = await prisma.team.findUniqueOrThrow({
          where: { id: queueItem.teamId },
          select: { id: true, slug: true },
        });
        // 特征库推荐必须过置信度门槛才能直接写回，与审核路径（get*RecommendationTagIdsFromQueueResult）
        // 和 MuseDAM 特征绑定保持同一口径；之前这里直接取 recommendedTags，低置信 Logo/IP/产品会被直接打上。
        const combinedLeafTagIds = Array.from(
          new Set([
            ...tagsWithScore.map((tag) => tag.leafTagId),
            ...getBrandRecommendationTagIdsFromQueueResult({ brandRecommendation }),
            ...getIpRecommendationTagIdsFromQueueResult({ ipRecommendation }),
            ...getProductRecommendationTagIdsFromQueueResult({ productRecommendation }),
            ...acceptedPersonTagIds,
          ]),
        );
        // 先查询对应的 AssetTag 获取 slug
        const approvedAssetTags = await prisma.assetTag.findMany({
          where: {
            deletedAt: null,
            teamId: queueItem.teamId,
            id: {
              in: combinedLeafTagIds,
            },
            slug: {
              not: null,
            },
          },
          select: { id: true, slug: true },
        });

        logger.info({
          msg: "Direct mode: found asset tags",
          requestedTagIds: combinedLeafTagIds,
          foundAssetTagsCount: approvedAssetTags.length,
        });

        const musedamTagIds = Array.from(
          new Set(approvedAssetTags.map((tag) => slugToId("assetTag", tag.slug!))),
        );

        // 如果没有有效的标签，跳过打标
        if (musedamTagIds.length === 0) {
          logger.warn({
            msg: "No valid tags found for direct tagging, skipping",
            requestedTagIds: combinedLeafTagIds,
            foundAssetTagsCount: approvedAssetTags.length,
          });
        } else {
          const musedamAssetId = slugToId("assetObject", assetObject.slug);
          logger.info({
            msg: "Direct mode: setting tags to MuseDAM",
            musedamAssetId,
            musedamTagIdsCount: musedamTagIds.length,
          });
          await setAssetTagsToMuseDAM({
            musedamAssetId,
            musedamTagIds,
            team,
            append: true,
          });
          logger.info({ msg: "Direct mode: tags set to MuseDAM successfully" });

          const approvedTagSet = new Set(combinedLeafTagIds);
          const brandTagIdsForBind = (brandRecommendation?.recommendedTags ?? [])
            .map((t) => t.assetTagId)
            .filter((id) => approvedTagSet.has(id));
          const ipTagIdsForBind = (ipRecommendation?.recommendedTags ?? [])
            .map((t) => t.assetTagId)
            .filter((id) => approvedTagSet.has(id));
          const productTagIdsForBind = getProductRecommendationTagIdsFromQueueResult({
            productRecommendation,
          }).filter((id) => approvedTagSet.has(id));
          const personTagIdsForBind = acceptedPersonTagIds.filter((id) => approvedTagSet.has(id));

          if (hasFeatureClassifications) {
            await bindFeatureIdentifiersToMuseDAMMaterial({
              team,
              musedamAssetId,
              identifierIds: collectMuseFeatureIdentifierIdsForQueueItem({
                brandRecommendation: brandRecommendation ?? undefined,
                ipRecommendation: ipRecommendation ?? undefined,
                productRecommendation: productRecommendation ?? undefined,
                personRecommendation: personRecommendation ?? undefined,
                brandTagIds: brandTagIdsForBind,
                ipTagIds: ipTagIdsForBind,
                productTagIds: productTagIdsForBind,
                personTagIds: personTagIdsForBind,
              }),
            });
          }

          // 从 MuseDAM 获取更新后的素材标签并同步到本地数据库
          const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
          logger.info({ msg: "Direct mode: fetching updated asset from MuseDAM" });
          const assets = await requestMuseDAMAPI<{ id: MuseDAMID }[]>("/api/muse/assets-by-ids", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${musedamTeamApiKey}`,
            },
            body: [musedamAssetId],
          });

          logger.info({
            msg: "Direct mode: received assets from MuseDAM",
            assetsCount: assets?.length ?? 0,
            hasAssets: !!(assets && assets.length > 0),
          });

          if (assets && assets.length > 0) {
            const musedamAsset = assets[0] as {
              id: MuseDAMID;
              tags: { id: MuseDAMID; name: string }[] | null;
            };
            const tags = await buildAssetObjectTags(queueItem.teamId, musedamAsset.tags ?? []);

            await prisma.assetObject.update({
              where: { id: assetObject.id },
              data: { tags },
            });
            logger.info({ msg: "Direct mode: local asset tags updated successfully" });
          } else {
            logger.warn({
              msg: "Direct mode: assets array is empty or null, skipping local update",
              assets: assets,
            });
          }
        }
      }
    }

    // 处理期间 API 可能又收到了同一素材的 default 请求（智能解析完成后的第二次回调）并打了 rerunRequested。
    // 这里必须重读数据库里的 extra，不能用 claim 时的快照，否则标记会被下面的 update 原样覆盖掉。
    const latestRow = await prisma.taggingQueueItem.findUnique({
      where: { id: queueItem.id },
      select: { extra: true },
    });
    const latestExtra = (latestRow?.extra ?? extra) as TaggingQueueItemExtra;
    const rerunRequested = latestExtra.rerunRequested === true;

    if (rerunRequested) {
      // 这一轮的结果建立在旧快照上，不落 completed：清掉刚生成的审核项，重置回 pending 用最新数据再跑。
      // 直接写回模式下已写到 MuseDAM 的标签会被下一轮结果覆盖。
      logger.info({
        msg: "Rerun requested during processing, resetting queue item to pending with latest asset data",
      });
      await prisma.$transaction([
        prisma.metadataAuditItem.deleteMany({ where: { queueItemId: queueItem.id } }),
        prisma.taggingAuditItem.deleteMany({ where: { queueItemId: queueItem.id } }),
        prisma.taggingQueueItem.update({
          where: { id: queueItem.id },
          data: {
            status: "pending",
            startsAt: null,
            endsAt: null,
            result: {},
            extra: {
              ...latestExtra,
              rerunRequested: false,
            },
          },
        }),
      ]);
      return;
    }

    await prisma.taggingQueueItem.update({
      where: { id: queueItem.id },
      data: {
        status: "completed",
        endsAt: new Date(),
        result: {
          outputTypes: {
            tags: tagsEnabledForTask,
            fields: metadataEligibleForTask,
            features: hasFeatureClassifications && !featureDecision?.degradation && !hasFeatureRecognitionFailure(featureDecision)
              && !isVideoFeatureCoverageIncomplete(featureDecision)
              && (featureDecision?.mode === "legacy" || featureDecision?.decision?.status === "completed"),
          },
          ...(teamSetting.isMetadataEnabled ? { metadataPredictions } : {}),
          predictions,
          tagsWithScore,
          brandRecommendation,
          ipRecommendation,
          productRecommendation,
          personRecommendation,
          ...(featureDecision ? { featureDecision } : {}),
        } as TaggingQueueItemResult,
        extra: {
          ...latestExtra,
          ...newExtra,
          featureClassify,
          featureBrand: featureClassifications.brand,
          featureProduct: featureClassifications.product,
          featurePerson: featureClassifications.person,
          featureIp: featureClassifications.ip,
        },
      },
    });
  } catch (error) {
    throwIfQueueAborted();
    const errorCode = normalizeTaggingErrorCode(error);
    if (
      errorCode === "NO_VALID_TAGS" ||
      errorCode === "NO_TAG_TREE" ||
      errorCode === "NO_MATCHING_SOURCES_ENABLED"
    ) {
      logger.warn({
        msg: "processQueueItem failed (expected)",
        errorCode,
      });
    } else {
      logger.error({
        msg: "processQueueItem failed",
        errorCode,
        error: String(error),
      });
    }
    // 同时把原始异常信息落库，前端才能把"后端异常"具体原因展示给用户，而不是只有一个 UNKNOWN。
    const errorMessage = error instanceof Error ? error.message : String(error);

    // 处理期间收到了新的 default 请求：这轮失败很可能就是因为旧快照缺内容（如 NO_VALID_TAGS），
    // 直接用最新数据重跑一轮，而不是落 failed 等人工重试。
    const latestRow = await prisma.taggingQueueItem
      .findUnique({ where: { id: queueItem.id }, select: { extra: true, result: true } })
      .catch(() => null);
    const latestExtra = (latestRow?.extra ?? queueItem.extra) as TaggingQueueItemExtra;
    if (latestExtra?.rerunRequested === true && !(error instanceof TeamTaggingSuspendedError)) {
      logger.info({
        msg: "Rerun requested during processing; retrying with latest asset data instead of marking failed",
        errorCode,
      });
      await prisma.taggingQueueItem.update({
        where: { id: queueItem.id },
        data: {
          status: "pending",
          startsAt: null,
          endsAt: null,
          result: {},
          extra: { ...latestExtra, rerunRequested: false },
        },
      });
      return;
    }

    await prisma.taggingQueueItem.update({
      where: { id: queueItem.id },
      data: {
        status: "failed",
        ...(tagImageEvidence ? { extra: { ...latestExtra, tagImageEvidence } } : {}),
        endsAt: new Date(),
        result: {
          ...((queueItem.extra as TaggingQueueItemExtra)?.featureRetryInPlace ? (latestRow?.result ?? queueItem.result) as TaggingQueueItemResult : {}),
          error: errorCode,
          message: errorMessage,
          ...(featureDecision ? { featureDecision } : {}),
        } as TaggingQueueItemResult,
      },
    });
  }
}

// 进程级单例并发闸：保证即使有多个重叠的 processPendingQueueItems 调用，
// 全局同时处理的队列项也不会超过 TOTAL_QUEUE_CONCURRENCY（每次调用新建 pLimit 无法做到这点）。
const queueConcurrencyLimit = pLimit(TOTAL_QUEUE_CONCURRENCY);
const activeQueueItems = new Map<number, "tree" | "test" | "production">();
let dispatchInProgress = false;
let dispatchRequested = false;
function activeQueueCounts() {
  const counts = { activeTagTrees: 0, activeTests: 0, activeProduction: 0 };
  for (const lane of activeQueueItems.values()) {
    if (lane === "tree") counts.activeTagTrees++;
    else if (lane === "test") counts.activeTests++;
    else counts.activeProduction++;
  }
  return counts;
}

// 处理中的任务每 30 秒刷新一次 updatedAt（心跳），超过 2 分钟没有心跳就说明处理它的进程已经没了
// （被看门狗重启、崩溃或 pod 被替换）。之前没有心跳，只能等 15 分钟才敢判定，正常但较慢的任务也可能被误判。
const PROCESSING_HEARTBEAT_MS = 30_000;
const PROCESSING_STALE_TIMEOUT_MS = Number(
  process.env.QUEUE_PROCESSING_STALE_TIMEOUT_MS ?? 2 * 60 * 1000,
);
// 被中断的任务自动放回队列重试的次数；再次中断才标记失败，避免会拖垮进程的任务无限重试
const MAX_INTERRUPTED_RETRIES = 1;
// 单个任务的整体处理上限。某个外部调用一直不返回时，任务会一直占着并发槽，心跳也照常在刷，
// 上面的回收逻辑认不出来；槽位占满后每轮都 "all slots busy"，调度器的请求也一直挂着，整个队列卡死。
// 超时后标记失败并释放槽位（底层 Promise 无法取消，会在后台继续跑完，迟到的结果仍会正常落库）。
const QUEUE_ITEM_TIMEOUT_MS = Number(process.env.QUEUE_ITEM_TIMEOUT_MS) || 10 * 60 * 1000;
// Leave time for the queue to save results after video classification stops.
const VIDEO_QUEUE_FINISH_BUFFER_MS = 15_000;

async function recoverStaleProcessingItems(): Promise<number> {
  const staleBefore = new Date(Date.now() - PROCESSING_STALE_TIMEOUT_MS);
  const failedResult = JSON.stringify({
    error: "PROCESSING_STALE_TIMEOUT",
    message: `处理中被中断（超过 ${PROCESSING_STALE_TIMEOUT_MS}ms 无心跳），已重试 ${MAX_INTERRUPTED_RETRIES} 次仍中断，自动标记失败`,
  });
  // 重试次数记在 extra.interruptedAttempts（extra 是 jsonb，不需要 migration）
  const failed = await prisma.$executeRaw`
    UPDATE "TaggingQueueItem"
    SET "status" = 'failed', "endsAt" = now(), "updatedAt" = now(), "result" =
      CASE WHEN "extra"->>'jobKind' = 'tag-tree-import'
        THEN jsonb_build_object('success', false, 'message', '导入处理中断，结果可能已写入，请核对标签树后再发起新任务。')
        WHEN "extra"->>'jobKind' = ${PERSON_IMPORT_JOB_KIND}
        THEN COALESCE("result", '{}'::jsonb) || jsonb_build_object('message', '人物库批量导入处理中断，部分记录可能已写入，请核对后再发起新任务。')
        WHEN "extra"->>'featureRetryInPlace' = 'true'
        THEN COALESCE("result", '{}'::jsonb) || ${failedResult}::jsonb
        ELSE ${failedResult}::jsonb END
    WHERE "status" = 'processing'
      AND "updatedAt" < ${staleBefore}
      AND ("extra"->>'jobKind' IN ('tag-tree-import', ${PERSON_IMPORT_JOB_KIND})
        OR COALESCE(("extra" ->> 'interruptedAttempts')::int, 0) >= ${MAX_INTERRUPTED_RETRIES})
  `;
  const requeued = await prisma.$executeRaw`
    UPDATE "TaggingQueueItem"
    SET "status" = 'pending', "startsAt" = NULL, "updatedAt" = now(),
        "extra" = jsonb_set(
          CASE WHEN jsonb_typeof("extra") = 'object' THEN "extra" ELSE '{}'::jsonb END,
          '{interruptedAttempts}',
          to_jsonb(COALESCE(("extra" ->> 'interruptedAttempts')::int, 0) + 1)
        )
    WHERE "status" = 'processing' AND "updatedAt" < ${staleBefore}
      AND COALESCE("extra"->>'jobKind', '') NOT IN ('tag-tree-import', ${PERSON_IMPORT_JOB_KIND})
  `;

  if (failed > 0 || requeued > 0) {
    rootLogger.warn({
      msg: "recoverStaleProcessingItems: interrupted processing items recovered",
      requeued,
      failed,
      staleBefore,
      timeoutMs: PROCESSING_STALE_TIMEOUT_MS,
    });
  }

  return failed + requeued;
}

type TagsTreeLoader = (teamId: number) => Promise<TagWithChildren[]>;

// 跨批次的标签树短缓存：积压时入队 kick 每 2 秒一轮、每轮只领两三条，批次内缓存几乎不生效，
// 结果几乎每个任务都要把整棵树（含 extra）重新查一遍、再跑一遍 ensureEvidencePolicies。
// 缓存 30 秒：标签改完最多 30 秒后生效；同一对象复用也让 predict 里按树缓存的硬匹配候选生效。
const fetchTagsTreeForTaggingCached = createVersionedTagTreeCache(
  (teamId) => fetchTagsTreeForTagging({ teamId }),
  getTagConfigVersion,
);

/**
 * 一次 processPendingQueueItems 批次内按团队复用标签树：同团队多条任务（含并发）只查一次库。
 * 默认的 load 还带 30 秒的跨批次缓存（见 fetchTagsTreeForTaggingCached）。
 */
export function createBatchTagsTreeLoader(
  load: (teamId: number) => Promise<TagWithChildren[]> = fetchTagsTreeForTaggingCached,
): TagsTreeLoader {
  const inflight = new Map<number, Promise<TagWithChildren[]>>();
  return (teamId) => {
    let promise = inflight.get(teamId);
    if (!promise) {
      promise = load(teamId).catch((error) => {
        // 失败不缓存，让同团队后续任务有机会重试
        inflight.delete(teamId);
        throw error;
      });
      inflight.set(teamId, promise);
    }
    return promise;
  };
}

async function markQueueItemTimedOut(queueItem: TaggingQueueItem): Promise<void> {
  rootLogger.error({
    msg: "Queue item timed out, requesting cancellation",
    teamId: queueItem.teamId,
    assetObjectId: queueItem.assetObjectId,
    queueItemId: queueItem.id,
    timeoutMs: QUEUE_ITEM_TIMEOUT_MS,
  });
  // 只改仍在 processing 的：如果恰好在超时那一刻已经落了 completed / failed，不覆盖
  await prisma.taggingQueueItem
    .updateMany({
      where: { id: queueItem.id, status: "processing" },
      data: {
        status: "failed",
        endsAt: new Date(),
        result: {
          ...((queueItem.extra as TaggingQueueItemExtra)?.featureRetryInPlace ? queueItem.result as TaggingQueueItemResult : {}),
          // 复用心跳超时的错误码，前端已有对应的「处理超时」文案
          error: "PROCESSING_STALE_TIMEOUT",
          message: `处理超过 ${QUEUE_ITEM_TIMEOUT_MS}ms 未完成，已自动标记失败`,
        } as TaggingQueueItemResult,
      },
    })
    .catch((error) => {
      rootLogger.error({
        msg: "Failed to mark timed-out queue item as failed",
        queueItemId: queueItem.id,
        err: error,
      });
    });
}

function hasVideoFrameClassification(queueItem: TaggingQueueItem) {
  const extra = queueItem.extra as TaggingQueueItemExtra | null;
  return (
    extra?.featureClassify === true &&
    [extra.featureBrand, extra.featureProduct, extra.featureIp].some(
      (enabled) => enabled !== false,
    )
  );
}

async function tryClaimAndProcess(
  queueItem: TaggingQueueItem & { assetObject?: AssetObject | null },
  onSuccess: () => void,
  onSkip: () => void,
  tagsTreeLoader?: TagsTreeLoader,
): Promise<void> {
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let releaseVideoSlot: (() => void) | undefined;
  const assetExtra = queueItem.assetObject?.extra as AssetObjectExtra | null;
  if (
    !isTagTreeJob(queueItem) && !isTagImportJob(queueItem) && !isPersonImportJob(queueItem) &&
    hasVideoFrameClassification(queueItem) &&
    isVideoAssetExtension(assetExtra?.extension)
  ) {
    releaseVideoSlot = tryAcquireVideoClassificationSlot();
    if (!releaseVideoSlot) {
      // Leave it pending so the processing deadline starts only after admission.
      onSkip();
      return;
    }
  }
  try {
    const startsAt = new Date();
    const extra = {
      ...(queueItem.extra as TaggingQueueItemExtra),
      processingTimingVersion: PROCESSING_TIMING_VERSION,
      executionAttempt: randomUUID(),
    } as TaggingQueueItemExtra & { processingTimingVersion: number; executionAttempt: string };
    const updated = await prisma.taggingQueueItem.updateMany({
      where: { id: queueItem.id, status: "pending" },
      data: {
        status: "processing",
        startsAt,
        endsAt: null,
        extra,
      },
    });
    if (updated.count > 0) {
      const controller = new AbortController();
      rootLogger.info({
        msg: "Queue item claimed",
        queueItemId: queueItem.id,
        teamId: queueItem.teamId,
        waitMs: Math.max(0, startsAt.getTime() - queueItem.createdAt.getTime()),
        ...activeQueueCounts(),
      });
      // 心跳：处理期间定时刷新 updatedAt，让回收逻辑能区分"还在跑"和"进程已经没了"
      heartbeat = setInterval(() => {
        void prisma.taggingQueueItem
          .updateMany({
            where: {
              id: queueItem.id,
              status: "processing",
              extra: { path: ["executionAttempt"], equals: extra.executionAttempt },
            },
            data: { status: "processing" },
          })
          .then((result) => {
            if (!result.count)
              controller.abort(new Error("Queue execution was cancelled or superseded"));
          })
          .catch((error) => {
            rootLogger.warn({
              msg: "Queue item heartbeat failed",
              queueItemId: queueItem.id,
              err: error,
            });
          });
      }, PROCESSING_HEARTBEAT_MS);
      const assertOwned = async () => {
        const owned = await prisma.taggingQueueItem.findFirst({
          where: {
            id: queueItem.id,
            status: "processing",
            extra: { path: ["executionAttempt"], equals: extra.executionAttempt },
          },
          select: { id: true },
        });
        if (!owned) {
          controller.abort(new Error("Queue execution was superseded or cancelled"));
          controller.signal.throwIfAborted();
        }
      };
      const work = runWithQueueExecution(
        {
          queueItemId: queueItem.id,
          attempt: extra.executionAttempt!,
          signal: controller.signal,
          assertOwned,
        },
        () =>
          isPersonImportJob(queueItem)
            ? processPersonImportQueueItem({ ...queueItem, status: "processing", startsAt, extra })
            : isTagImportJob(queueItem)
            ? processTagImportQueueItem({ ...queueItem, status: "processing", startsAt, extra })
            : isTagTreeJob(queueItem)
            ? processTagTreeQueueItem({ ...queueItem, status: "processing", startsAt, extra })
            : processQueueItem({
                ...(queueItem as TaggingQueueItem & { assetObject: AssetObject | null }),
                status: "processing",
                startsAt,
                extra,
                tagsTreeLoader,
              }),
      );
      // Observe failures immediately; cancellation must not leave an unhandled rejection.
      const settled = work.then(
        () => undefined,
        (error) => {
          if (!controller.signal.aborted) throw error;
        },
      );
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        settled.then(() => false),
        new Promise<true>((resolve) => {
          timeoutId = setTimeout(() => {
            controller.abort(new Error("Queue execution deadline exceeded"));
            resolve(true);
          }, QUEUE_ITEM_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timeoutId));
      if (timedOut) {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        await markQueueItemTimedOut(queueItem);
        // Keep the permit until underlying work really stops. An uncooperative SDK
        // must not create invisible extra concurrency after its caller times out.
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const stopped = await Promise.race([
          settled.then(() => true),
          new Promise<false>((resolve) => {
            graceTimer = setTimeout(
              () => resolve(false),
              Number(process.env.QUEUE_CANCELLATION_GRACE_MS) || 10_000,
            );
          }),
        ]).finally(() => clearTimeout(graceTimer));
        if (!stopped) {
          rootLogger.error({
            msg: "Queue cancellation did not settle; retaining resource permit",
            queueItemId: queueItem.id,
          });
          if (IS_QUEUE_WORKER_CHILD) process.exit(1); // Supervisor restarts only the isolated worker.
          await settled; // Web-mode fallback protects the page process from excess concurrency.
        }
        onSkip();
        return;
      }
      onSuccess();
    } else {
      onSkip();
    }
  } catch (error) {
    rootLogger.error({
      teamId: queueItem.teamId,
      assetObjectId: queueItem.assetObjectId,
      queueItemId: queueItem.id,
      msg: `Failed to process queue item: ${error}`,
    });
    onSkip();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    releaseVideoSlot?.();
  }
}

// 候选池大小：需要足够大，才能在"某个团队短时间内堆积大量任务"时，
// 仍然覆盖到其他团队较早创建的任务，避免被单一团队的任务淹没（见 selectRoundRobinByTeam）。
const CANDIDATE_POOL_SIZE = 200;
const candidateCursors = { tree: 0, test: 0, production: 0 };

const PENDING_SUMMARY_LOG_INTERVAL_MS = 30_000;
let lastPendingSummaryLoggedAt = 0;

/**
 * 按团队汇总排队中（pending）的任务数并打一条日志，方便在观测云里搜 "Queue pending summary" 看积压。
 * 进程内最多每 30s 一次、不阻塞主流程；数据库按团队、媒体类型和模式聚合，不加载素材内容。
 */
function logPendingSummaryThrottled(): void {
  const now = Date.now();
  if (now - lastPendingSummaryLoggedAt < PENDING_SUMMARY_LOG_INTERVAL_MS) return;
  lastPendingSummaryLoggedAt = now;
  void (async () => {
    rootLogger.info({
      msg: "Queue pending summary",
      ...await getPendingQueueLogSummary(),
    });
  })().catch((error) => {
    rootLogger.error({ msg: "logPendingSummary failed", err: error });
  });
}

export async function processPendingQueueItems(): Promise<{
  processing: number;
  skipped: number;
}> {
  if (IS_QUEUE_PAUSED) {
    // 队列交给子进程时，外部调度器打到主进程的调用直接跳过，不刷 warn 日志
    if (QUEUE_PAUSED_BY_ENV) {
      rootLogger.warn(`processPendingQueueItems skipped: queue is paused (QUEUE_PAUSED)`);
    }
    return { processing: 0, skipped: 0 };
  }
  void flushMetadataSettingAudits().catch(() => rootLogger.warn("Metadata audit delivery remains pending"));
  if (dispatchInProgress) {
    dispatchRequested = true;

    return { processing: 0, skipped: 0 };
  }
  dispatchInProgress = true;
  let processing = 0;
  let skipped = 0;
  let processTasks: Promise<void>[] = [];
  let pickedCounts = { tagTreePicked: 0, normalPicked: 0, testPicked: 0, productionPicked: 0 };
  try {
    logPendingSummaryThrottled();
    // 本进程的槽位已经占满（含已排进 pLimit 等待的）时直接跳过：处理一个任务要几十秒，
    // 而 queue-processor 调用 / 入队 kick 每几秒就来一轮，不跳过的话一轮接一轮排在 pLimit 后面，
    // 每轮都攥着自己的候选和素材数据，积压时内存持续上涨直到堆溢出、进程崩溃。
    const freeSlots =
      TOTAL_QUEUE_CONCURRENCY -
      (queueConcurrencyLimit.activeCount + queueConcurrencyLimit.pendingCount);
    if (freeSlots <= 0) {
      rootLogger.info({
        msg: "processPendingQueueItems skipped: all slots busy",
        ...activeQueueCounts(),
      });
      return { processing: 0, skipped: 0 };
    }
    rootLogger.info(`processPendingQueueItems`);
    await recoverStaleProcessingItems();

    // 测试和正式分开查：正式积压超过候选池时，测试任务也不会被挡在池子外面。
    // 候选池不带 assetObject：素材的 content/extra 是整条 MuseDAM 素材 JSON，全拉下来
    // 再在主线程解析很重，而每轮只会领走空闲槽位那么多条；选定之后再只查被选中那几条的素材。
    const deferVideo = isVideoClassificationBusy();
    const [tagTreeCandidates, testCandidates, productionCandidates] = await Promise.all([
      loadFairQueueCandidates(
        "tree",
        candidateCursors.tree,
        TAG_TREE_RESERVED_CONCURRENCY,
        CANDIDATE_POOL_SIZE,
      ),
      loadFairQueueCandidates(
        "test",
        candidateCursors.test,
        ASSET_TAGGING_CONCURRENCY,
        CANDIDATE_POOL_SIZE,
        deferVideo,
      ),
      loadFairQueueCandidates(
        "production",
        candidateCursors.production,
        ASSET_TAGGING_CONCURRENCY,
        CANDIDATE_POOL_SIZE,
        deferVideo,
      ),
    ]);

    // 按团队轮询挑选，避免某个团队短时间内堆积大量任务时把其他团队"饿死"。
    // 只领空闲槽位数量的任务，不多领去 pLimit 里排队。
    const { tagTreeItems, testItems, productionItems } = pickPendingQueueItems({
      tagTreeCandidates,
      testCandidates,
      productionCandidates,
      freeSlots,
      tagTreeReserved: TAG_TREE_RESERVED_CONCURRENCY,
      testReserved: TEST_TAGGING_CONCURRENCY,
      assetConcurrency: ASSET_TAGGING_CONCURRENCY,
      ...activeQueueCounts(),
    });
    if (tagTreeItems.length) candidateCursors.tree = tagTreeItems.at(-1)!.teamId;
    if (testItems.length) candidateCursors.test = testItems.at(-1)!.teamId;
    if (productionItems.length) candidateCursors.production = productionItems.at(-1)!.teamId;
    const normalItems = [...testItems, ...productionItems];
    const ids = [...tagTreeItems, ...normalItems].map((item) => item.id);
    const allItems = ids.length
      ? await prisma.taggingQueueItem.findMany({
          where: { id: { in: ids }, status: "pending" },
          include: { assetObject: true },
        })
      : [];
    // Keep the selected order so an unordered lookup cannot change who gets the video slot.
    const itemsById = new Map(allItems.map((item) => [item.id, item]));
    const orderedItems = ids.map((id) => itemsById.get(id)).filter((item) => item !== undefined);

    const tagsTreeLoader = createBatchTagsTreeLoader();

    pickedCounts = {
      tagTreePicked: tagTreeItems.length,
      normalPicked: normalItems.length,
      testPicked: testItems.length,
      productionPicked: productionItems.length,
    };
    processTasks = orderedItems.map((queueItem) => {
      activeQueueItems.set(
        queueItem.id,
        isTagTreeJob(queueItem) ? "tree" : queueItem.taskType === "test" ? "test" : "production",
      );
      return queueConcurrencyLimit(() =>
        tryClaimAndProcess(
          queueItem,
          () => {
            processing++;
          },
          () => {
            skipped++;
          },
          tagsTreeLoader,
        ),
      ).finally(() => {
        activeQueueItems.delete(queueItem.id);
        // Refill as each slot is released: an embedded/external scheduler may still be
        // awaiting a slow sibling in this batch, and therefore cannot poll again itself.
        kickQueueProcessing();
      });
    });
  } finally {
    // Serialize only candidate selection/dispatch, never model execution.
    dispatchInProgress = false;
    if (dispatchRequested) {
      dispatchRequested = false;
      kickQueueProcessing();
    }
  }

  await Promise.all(processTasks);

  rootLogger.info({
    msg: `processPendingQueueItems`,
    processing,
    skipped,
    ...pickedCounts,
  });

  return { processing, skipped };
}

/** 画幅比例确定性打标（见 aspect-ratio.ts）：没有画幅组或拿不到宽高时返回空数组，绝不抛错影响主流程。 */
async function resolveAspectRatioTagsForAsset({
  tagsTree,
  assetExtra,
  assetName,
  teamId,
  recognitionAccuracy,
  getThumbnailSource,
  logger,
}: {
  tagsTree: TagWithChildren[];
  assetExtra: AssetObjectExtra | null;
  assetName: string;
  teamId: number;
  recognitionAccuracy: keyof typeof RECOGNITION_ACCURACY_CONFIG | undefined;
  getThumbnailSource: (() => Promise<RemoteImageSource>) | undefined;
  logger: typeof rootLogger;
}): Promise<TagWithScore[]> {
  const groups = detectAspectRatioGroups(tagsTree);
  if (groups.length === 0) return [];
  let width = assetExtra?.width;
  let height = assetExtra?.height;
  if ((!width || !height) && getThumbnailSource) {
    try {
      // 只读图片头拿宽高，不做完整解码和重新编码
      const image = await readRemoteImageDimensions(await getThumbnailSource());
      width = image.width;
      height = image.height;
      logger.info({
        msg: "Aspect ratio: width/height missing in asset extra, derived from thumbnail",
        width,
        height,
      });
    } catch (error) {
      logger.warn({
        msg: "Aspect ratio: thumbnail fetch failed, skipping aspect ratio tagging",
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }
  const systemTags = resolveAspectRatioTags({ groups, width, height });
  // 系统解析不了的规格标签（如"长1600、宽度自适应"）交给模型按像素尺寸判断；
  // 只在有原图宽高时做，缩略图缩放过，判断不了像素规格。
  const originalWidth = assetExtra?.width;
  const originalHeight = assetExtra?.height;
  const aiTags =
    originalWidth && originalHeight && groups.some((group) => group.unparsedChildren.length > 0)
      ? await predictUnparsedSizeTags({
          groups,
          width: originalWidth,
          height: originalHeight,
          assetName,
          teamId,
          minConfidence:
            RECOGNITION_ACCURACY_CONFIG[recognitionAccuracy ?? "balanced"].minConfidence,
        })
      : [];
  const tags = mergeAiSizeTags({ groups, systemTags, aiTags });
  logger.info({
    msg: "Aspect ratio tagging resolved",
    width,
    height,
    groups: groups.map((group) => group.parentPath.join(" > ")),
    tags: tags.map((tag) => tag.tagPath.join(" > ")),
    aiSizeTags: aiTags.map((tag) => tag.tagPath.join(" > ")),
  });
  return tags;
}

async function createAuditItems({
  assetObject,
  taggingQueueItem,
  // predictions,
  tagsWithScore,
  status,
}: {
  assetObject: AssetObject;
  taggingQueueItem: TaggingQueueItem;
  predictions: SourceBasedTagPredictions;
  tagsWithScore: TagWithScore[];
  status?: TaggingAuditStatus;
}): Promise<{ success: boolean; createdCount: number; error?: unknown }> {
  const logger = rootLogger.child({
    teamId: assetObject.teamId,
    assetObjectId: assetObject.id,
    queueItemId: taggingQueueItem.id,
  });

  try {
    const finalStatus = status ?? "pending";

    // 检查 tagsWithScore 是否为空
    if (tagsWithScore.length === 0) {
      logger.warn({
        msg: "createAuditItems: tagsWithScore is empty, no audit items will be created",
      });
      return { success: true, createdCount: 0 };
    }

    const data: Prisma.TaggingAuditItemCreateManyInput[] = [];
    // TODO: 要做一下加权，暂时先跳过
    for (const { leafTagId, tagPath, score } of tagsWithScore) {
      // 验证必要字段
      if (!leafTagId) {
        logger.warn({
          msg: "createAuditItems: skipping tag with missing leafTagId",
          tagPath,
          score,
        });
        continue;
      }
      if (!tagPath || !Array.isArray(tagPath) || tagPath.length === 0) {
        logger.warn({
          msg: "createAuditItems: skipping tag with invalid tagPath",
          leafTagId,
          tagPath,
          score,
        });
        continue;
      }
      data.push({
        queueItemId: taggingQueueItem.id,
        assetObjectId: assetObject.id,
        teamId: assetObject.teamId,
        status: finalStatus,
        score,
        tagPath,
        leafTagId,
      });
    }

    if (data.length === 0) {
      logger.warn({
        msg: "createAuditItems: no valid data after validation, no audit items will be created",
        originalTagsCount: tagsWithScore.length,
      });
      return { success: true, createdCount: 0 };
    }

    logger.info({
      msg: "createAuditItems: creating audit items",
      dataCount: data.length,
      status: finalStatus,
    });

    // 新一轮打标记录生成后，同一素材上旧记录里仍待审核的项自动作废（标为 rejected），
    // 避免审核页批量应用时把历史错误猜测一并应用上；旧记录本身保留，审核页折叠展示、可手动恢复。
    const superseded = await prisma.taggingAuditItem.updateMany({
      where: {
        assetObjectId: assetObject.id,
        teamId: assetObject.teamId,
        status: "pending",
        queueItemId: { not: taggingQueueItem.id },
      },
      data: { status: "rejected" },
    });
    if (superseded.count > 0) {
      logger.info({
        msg: "createAuditItems: superseded pending audit items from earlier runs",
        supersededCount: superseded.count,
      });
    }

    const result = await prisma.taggingAuditItem.createMany({
      data,
    });

    logger.info({
      msg: "createAuditItems: audit items created successfully",
      createdCount: result.count,
      expectedCount: data.length,
    });

    if (result.count !== data.length) {
      logger.warn({
        msg: "createAuditItems: created count mismatch",
        createdCount: result.count,
        expectedCount: data.length,
      });
    }

    return { success: true, createdCount: result.count };
  } catch (error) {
    logger.error({
      msg: `createAuditItems failed: ${error}`,
      error,
      tagsWithScoreCount: tagsWithScore.length,
      status: status ?? "pending",
    });
    return { success: false, createdCount: 0, error };
  }
}

async function createRecommendationOnlyReviewItem({
  assetObject,
  taggingQueueItem,
  brandRecommendation,
  ipRecommendation,
  productRecommendation,
  personRecommendation,
  status = "pending",
}: {
  assetObject: AssetObject;
  taggingQueueItem: TaggingQueueItem;
  brandRecommendation: TaggingBrandRecommendation | null;
  ipRecommendation: TaggingIpRecommendation | null;
  productRecommendation: TaggingProductRecommendation | null;
  personRecommendation: TaggingPersonRecommendation | null;
  status?: TaggingAuditStatus;
}): Promise<{ success: boolean; createdCount: number; error?: unknown }> {
  const logger = rootLogger.child({
    teamId: assetObject.teamId,
    assetObjectId: assetObject.id,
    queueItemId: taggingQueueItem.id,
  });

  try {
    const hasBrandRecommendation = hasBrandRecommendedTags(brandRecommendation);
    const hasIpRecommendation = hasIpRecommendedTags(ipRecommendation);
    const hasProductRecommendation = hasProductRecommendedTags(productRecommendation);
    const hasPersonRecommendation = hasPersonRecommendedTags(personRecommendation);

    if (
      !hasBrandRecommendation &&
      !hasIpRecommendation &&
      !hasProductRecommendation &&
      !hasPersonRecommendation
    ) {
      logger.warn({
        msg: "createRecommendationOnlyReviewItem: no confident recommendation available",
      });
      return { success: true, createdCount: 0 };
    }

    const score = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          Math.max(
            hasBrandRecommendation ? (brandRecommendation.bestMatch?.confidence ?? 0) : 0,
            hasIpRecommendation ? (ipRecommendation.bestMatch?.confidence ?? 0) : 0,
            ...(hasProductRecommendation
              ? getAcceptedProductMatches(productRecommendation).map((match) => match.confidence)
              : [0]),
            hasPersonRecommendation
              ? getBestPersonRecommendationConfidence(personRecommendation)
              : 0,
          ),
        ),
      ),
    );

    await prisma.taggingAuditItem.create({
      data: {
        queueItemId: taggingQueueItem.id,
        assetObjectId: assetObject.id,
        teamId: assetObject.teamId,
        status,
        score,
        tagPath: [],
        leafTagId: null,
      },
    });

    logger.info({
      msg: "createRecommendationOnlyReviewItem: placeholder created",
      score,
      status,
    });

    return { success: true, createdCount: 1 };
  } catch (error) {
    logger.error({
      msg: `createRecommendationOnlyReviewItem failed: ${error}`,
      error,
      status,
    });
    return { success: false, createdCount: 0, error };
  }
}
