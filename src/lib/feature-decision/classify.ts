import { runImageDecisionWithTextFallback } from "./image-fallback";
import { runInAbortableSlot } from "@/lib/tagging/abortable-slot";
import { queueAbortSignal, throwIfQueueAborted } from "@/lib/tagging/queue-execution";
import { FeatureBudgetExceededError, withFeatureBudget } from "@/lib/tagging/operation-budget";
import { recallProductsByMetadata, type ProductMetadataEvidence } from "@/lib/product/metadata-candidates";
import { selectProductRegionWinners } from "@/lib/product/product-match-policy";
import { prepareLogoReferenceSheet } from "./logo-reference-sheet";
import { filterVideoIdentityMatches, getScoredFeaturePredictions } from "./match-policy";
import { findProductNameMatches } from "@/lib/product/product-name-evidence";
import { trackClassificationEmbeddings } from "@/lib/brand/embedding-tracking";
import "server-only";
import { FEATURE_DECISION_MODE, isDecisionLlmImageUseEnabled } from "./config";

import {
  classifyBrandImageCrops,
  detectBrandLogoBoxes,
  type BrandClassificationResult,
  type BrandTopMatch,
} from "@/lib/brand/logo-classification";
import { fetchLogoDetectionLabelText } from "@/lib/brand/logo-detection-prompt";
import {
  classifyIpImageCrops,
  detectIpFigureBoxes,
  type IpClassificationResult,
  type IpTopMatch,
} from "@/lib/ip/ip-classification";
import type { MediaProcessRequestMode } from "@/lib/media-process/client";
import {
  classifyProductImageRegions,
  detectProductFigureBoxes,
  type ProductClassificationResult,
  type ProductTopMatch,
} from "@/lib/product/product-classification";
import { deduplicateProductMatches } from "@/lib/product/product-match-policy";
import { getCachedSignedS3ObjectUrl } from "@/lib/s3";
import {
  clampBox,
  cropImageToDataUrl,
  fetchRemoteImageInput,
  getFallbackBox,
  MAX_DETECTION_CROPS,
  type ClassificationDetectionBox,
  type ClassificationRemoteImageInput,
} from "@/lib/tagging/classification-image";
import { meetsFeatureConfidenceThreshold } from "@/lib/tagging/feature-confidence";
import { getFeatureThresholds } from "@/lib/tagging/feature-threshold-settings";
import prisma from "@/prisma/prisma";
import pLimit from "p-limit";
import { selectFeatureRegions, type DecisionFeatureType } from "./regions";
import { recognizeFeatureOcr, runFeatureDecision } from "./service";
import { allowsLogoFolderMatch, logoFolderAlias } from "./path-candidates";
import type {
  FeatureDecisionCandidate,
  FeatureDecisionDiagnostics,
  FeatureDecisionResponse,
  VideoDetectorFallback,
  FeatureLlmContext,
} from "./types";

export function getFeatureDecisionMode(): "llm" | "legacy" {
  return FEATURE_DECISION_MODE;
}

type WithDiagnostics<T> = T & { diagnostics?: FeatureDecisionDiagnostics };
export type AssetFeatureClassification = {
  brand: WithDiagnostics<BrandClassificationResult> | null;
  ip: WithDiagnostics<IpClassificationResult> | null;
  product: WithDiagnostics<ProductClassificationResult> | null;
  diagnostics: FeatureDecisionDiagnostics;
  confidenceThresholds?: import("@/lib/tagging/feature-confidence").FeatureThresholds;
  /** Exact catalog-identity tags contradicted by the completed decision; generic tags are excluded. */
  unacceptedIdentityTagIds?: number[];
};

type FeatureFrame = {
  imageInput: ClassificationRemoteImageInput;
  timestamp: number;
};

type FeatureClassificationInput = FeatureLlmContext & {
  enabledTypes: DecisionFeatureType[];
  imageMode?: boolean;
  allowTextFallback?: boolean;
  onProgress?: (stage: string) => void;
  fileName?: string;
  folderPath?: string;
  ocrSegments?: string[];
  ocrImage?: string;
  onOcr?: (ocr: FeatureDecisionDiagnostics["ocr"]) => void;
  mode?: "llm" | "legacy";
  boxes?: Partial<Record<DecisionFeatureType, ClassificationDetectionBox[]>>;
} & (
    | { imageInput: ClassificationRemoteImageInput; video?: never }
    | {
        imageInput?: never;
        video: {
          frames: FeatureFrame[];
          sourceImage: string;
          sheetColumns: number;
          frameLoadFailures: number;
          retrievalDeadlineAt?: number;
          featureDeadlineAt?: number;
          retrievalFrames?: FeatureFrame[];
          signal: AbortSignal;
          decisionSignal?: AbortSignal;
          requestMode?: MediaProcessRequestMode;
        };
      }
  );

const MAX_VIDEO_CANDIDATES = 15;
const videoRetrievalSlot = pLimit(2);
const QUEUE_VIDEO_DETECTION_BUDGET_MS = 45_000;
const VIDEO_EVIDENCE_RECHECK_BUDGET_MS = 30_000;
const VIDEO_EVIDENCE_FINISH_BUFFER_MS = 2_000;

/** Detection and crops supply candidates. One decision owns final identities for the asset. */
async function retrieveFrameFeatures({
  teamId,
  imageInput,
  enabledTypes,
  boxes,
  mode,
  signal,
  requestMode,
  videoFrame,
  detectionBudgetMs,
}: {
  teamId: number;
  imageInput: ClassificationRemoteImageInput;
  enabledTypes: DecisionFeatureType[];
  boxes?: FeatureClassificationInput["boxes"];
  mode: "llm" | "legacy";
  signal?: AbortSignal;
  requestMode?: MediaProcessRequestMode;
  videoFrame?: boolean;
  detectionBudgetMs?: number;
}) {
  signal?.throwIfAborted();
  const detectStartedAt = Date.now();
  const detectionOptions = {
    teamId,
    imageInput,
    ...(signal ? { signal } : {}),
    ...(requestMode ? { requestMode } : {}),
  };
  const errors: string[] = [];
  const detectorFallbacks: VideoDetectorFallback[] = [];
  const boxesByType: Partial<Record<DecisionFeatureType, ClassificationDetectionBox[]>> = {};
  await Promise.all(
    enabledTypes.map(async (type) => {
      try {
        if (boxes?.[type] !== undefined) {
          boxesByType[type] = boxes[type];
          return;
        }
        if (videoFrame && !imageInput.sourceImage) {
          boxesByType[type] = [];
          detectorFallbacks.push({ type, reason: "local_frame" });
          return;
        }
        const detect = async () => {
          const options = { ...detectionOptions, signal: queueAbortSignal(signal) };
          if (type === "logo") {
            return detectBrandLogoBoxes({
              ...options,
              detectionLabelText: await fetchLogoDetectionLabelText(teamId),
            });
          }
          return type === "product" ? detectProductFigureBoxes(options) : detectIpFigureBoxes(options);
        };
        const result = detectionBudgetMs !== undefined
          ? await withFeatureBudget(detectionBudgetMs, detect)
          : await detect();
        boxesByType[type] = result.detections;
      } catch (error) {
        signal?.throwIfAborted();
        if (detectionBudgetMs !== undefined) {
          // Reuse the same whole-frame retrieval as a detector with no boxes.
          // The candidate still needs evidence from the final decision.
          boxesByType[type] = [];
          detectorFallbacks.push({ type, reason: error instanceof FeatureBudgetExceededError ? "timeout" : "detector_error" });
          return;
        }
        errors.push(`${type} detection: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );

  signal?.throwIfAborted();
  const matchStartedAt = Date.now();

  // Embedding-only mode retains the original crop policy: all product boxes,
  // and the existing per-task crop limit for logo/IP, with whole-image fallback.
  const legacySelected =
    mode === "legacy"
      ? enabledTypes.flatMap((featureType) => {
          const raw = boxesByType[featureType];
          if (!raw) return [];
          const boxes = raw.length ? raw : [getFallbackBox(imageInput)];
          return boxes
            .slice(0, featureType === "product" ? undefined : MAX_DETECTION_CROPS)
            .map((box, detectionIndex) => ({
              featureType,
              box: featureType === "product" ? box : clampBox(box, imageInput),
              detectionIndex,
              sourceDetectionIndices: [detectionIndex],
              fallback: raw.length === 0,
            }));
        })
      : [];
  const legacyDetected = Object.values(boxesByType).reduce(
    (count, boxes) => count + boxes.length,
    0,
  );
  const regions =
    mode === "llm"
      ? selectFeatureRegions(boxesByType, imageInput)
      : {
          selected: legacySelected,
          regionsDetected: legacyDetected,
          regionsSelected: legacySelected.length,
          regionsOmitted: Math.max(0, legacyDetected - legacySelected.length),
          regionsDeduplicated: 0,
        };
  const output: AssetFeatureClassification = {
    brand: enabledTypes.includes("logo")
      ? {
          topMatches: [],
          matches: [],
          bestMatch: null,
          noConfidentMatch: true,
          winningDetectionIndex: null,
        }
      : null,
    ip: enabledTypes.includes("ip")
      ? {
          topMatches: [],
          matches: [],
          bestMatch: null,
          noConfidentMatch: true,
          winningDetectionIndex: null,
        }
      : null,
    product: enabledTypes.includes("product")
      ? {
          topMatches: [],
          matches: [],
          bestMatch: null,
          noConfidentMatch: true,
          winningDetectionIndex: null,
          rawDetections: boxesByType.product ?? [],
          detections: [],
        }
      : null,
    diagnostics: {
      mode,
      ocr: { status: "skipped", segments: [] },
      decision: { status: "skipped" },
    },
  };
  const cropWork = pLimit(4);
  await Promise.all(
    enabledTypes.map(async (type) => {
      const selected = regions.selected.filter((region) => region.featureType === type);
      if (!selected.length) return;
      try {
        if (type === "product") {
          const result = await classifyProductImageRegions({
            teamId,
            imageInput,
            boxes: selected.map((region) => region.box),
          });
          const remap = (match: ProductTopMatch) => {
            const region = selected[match.detectionIndex];
            return {
              ...match,
              detectionIndex: region?.detectionIndex ?? match.detectionIndex,
              detectionIndices: (match.detectionIndices ?? [match.detectionIndex]).flatMap(
                (index) => selected[index]?.sourceDetectionIndices ?? [],
              ),
            };
          };
          output.product = {
            ...result,
            rawDetections: boxesByType.product ?? [],
            topMatches: result.topMatches.map(remap),
            matches: deduplicateProductMatches(result.matches.map(remap)),
            bestMatch: result.bestMatch ? remap(result.bestMatch) : null,
            detections: result.detections.map((detection) => ({
              ...detection,
              detectionIndex:
                selected[detection.detectionIndex]?.detectionIndex ?? detection.detectionIndex,
              sourceDetectionIndices: detection.sourceDetectionIndices.flatMap(
                (index) => selected[index]?.sourceDetectionIndices ?? [],
              ),
              topMatches: detection.topMatches.map(remap),
              bestMatch: detection.bestMatch ? remap(detection.bestMatch) : null,
            })),
          };
        } else {
          const crops = await Promise.all(
            selected.map(({ box }) => cropWork(async () => ({
              box,
              image: await cropImageToDataUrl({
                imageDataUrl: imageInput.dataUrl,
                imageBuffer: imageInput.buffer,
                sourceMimeType: imageInput.mimeType,
                meta: imageInput,
                box,
              }),
            }))),
          );
          if (type === "logo") {
            const result = await classifyBrandImageCrops({
              teamId,
              crops,
              retrievalOnly: mode === "llm",
            });
            const remap = (match: BrandTopMatch) => ({
              ...match,
              detectionIndex:
                selected[match.detectionIndex]?.detectionIndex ?? match.detectionIndex,
            });
            output.brand = {
              ...result,
              topMatches: result.topMatches.map(remap),
              bestMatch: result.bestMatch ? remap(result.bestMatch) : null,
            };
          } else {
            const result = await classifyIpImageCrops({
              teamId,
              crops,
              retrievalOnly: mode === "llm",
            });
            const remap = (match: IpTopMatch) => ({
              ...match,
              detectionIndex:
                selected[match.detectionIndex]?.detectionIndex ?? match.detectionIndex,
            });
            output.ip = {
              ...result,
              topMatches: result.topMatches.map(remap),
              bestMatch: result.bestMatch ? remap(result.bestMatch) : null,
            };
          }
        }
      } catch (error) {
        errors.push(`${type} retrieval: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );

  signal?.throwIfAborted();
  return {
    output,
    regions,
    errors,
    detectorFallbacks,
    detectionMs: matchStartedAt - detectStartedAt,
    matchingMs: Date.now() - matchStartedAt,
  };
}

type FrameRetrieval = Awaited<ReturnType<typeof retrieveFrameFeatures>> & { timestamp: number; queueWaitMs: number };

async function retrieveVideoFrame(
  frame: FeatureFrame,
  retrievalInput: Pick<Parameters<typeof retrieveFrameFeatures>[0], "teamId" | "enabledTypes" | "mode">,
  video: NonNullable<FeatureClassificationInput["video"]>,
): Promise<FrameRetrieval | null> {
  const signal = queueAbortSignal(video.signal);
  const deadline = video.retrievalDeadlineAt;
  const queuedAt = Date.now();
  const retrieve = async (): Promise<FrameRetrieval> => ({
    timestamp: frame.timestamp,
    queueWaitMs: Date.now() - queuedAt,
    ...(await retrieveFrameFeatures({
      ...retrievalInput,
      imageInput: frame.imageInput,
      signal: queueAbortSignal(signal),
      requestMode: video.requestMode,
      videoFrame: true,
      // A frame that waited for a slot must leave time for vector retrieval too.
      detectionBudgetMs: deadline === undefined ? undefined :
        Math.min(QUEUE_VIDEO_DETECTION_BUDGET_MS, Math.floor((deadline - Date.now()) / 2)),
    })),
  });
  const schedule = () => runInAbortableSlot(videoRetrievalSlot, retrieve, signal);
  if (deadline === undefined) return schedule();
  try {
    return await withFeatureBudget(deadline - Date.now(), schedule);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof FeatureBudgetExceededError) return null;
    throw error;
  }
}

/** Check only the missing frames and identities cited by the image decision. */
async function recheckVideoEvidence(
  video: NonNullable<FeatureClassificationInput["video"]>,
  result: FeatureDecisionResponse,
  candidates: FeatureDecisionCandidate[],
  context: FeatureLlmContext,
  onProgress?: FeatureClassificationInput["onProgress"],
) {
  const initialTimestamps = new Set((video.retrievalFrames ?? video.frames).map(frame => frame.timestamp));
  const byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  const requests = new Map<FeatureFrame, Map<string, "logo" | "product">>();
  for (const match of result.matches) {
    const frame = video.frames[(match.visualFrameIndex ?? 0) - 1];
    const candidate = byId.get(match.candidateId);
    if (!frame || initialTimestamps.has(frame.timestamp) || !candidate?.referenceImage ||
        !match.evidence.includes("visual") || (candidate.featureType !== "logo" && candidate.featureType !== "product")) continue;
    const identities = requests.get(frame) ?? new Map();
    identities.set(candidate.candidateId, candidate.featureType);
    requests.set(frame, identities);
  }
  if (!requests.size) return undefined;

  const deadline = Math.min(
    Date.now() + VIDEO_EVIDENCE_RECHECK_BUDGET_MS,
    (video.featureDeadlineAt ?? Infinity) - VIDEO_EVIDENCE_FINISH_BUFFER_MS,
  );
  if (deadline > Date.now()) onProgress?.("video_evidence_recheck");
  const rechecks = await trackClassificationEmbeddings({ ...context, frameCount: requests.size }, () =>
    Promise.all([...requests].map(async ([frame, identities]) => {
      const confirmed = new Map<string, { localized: boolean }>();
      if (deadline <= Date.now()) return [frame.timestamp, confirmed] as const;
      const observed = await retrieveVideoFrame(frame, {
        teamId: context.teamId,
        enabledTypes: [...new Set(identities.values())],
        mode: "llm",
      }, { ...video, retrievalDeadlineAt: deadline });
      for (const match of observed?.output.brand?.topMatches ?? []) {
        const id = `logo:${match.assetLogoId}`;
        if (identities.has(id)) confirmed.set(id, { localized: false });
      }
      for (const region of observed?.output.product?.detections ?? []) {
        for (const match of region.topMatches) {
          const id = `product:${match.assetProductId}`;
          if (match.similarity > 0 && identities.has(id)) {
            confirmed.set(id, { localized: region.sourceDetectionIndices.length > 0 || confirmed.get(id)?.localized === true });
          }
        }
      }
      return [frame.timestamp, confirmed] as const;
    })),
  );
  return new Map(rechecks);
}

function mergeVideoRetrieval(
  frames: FrameRetrieval[],
  thresholds: Awaited<ReturnType<typeof getFeatureThresholds>>,
) {
  const first = frames[0];
  if (!first) throw new Error("No video frames available for feature retrieval");
  const sampleTimes = new Map<string, number[]>();
  function recordTime(candidateId: string, timestamp: number) {
    const times = sampleTimes.get(candidateId) ?? [];
    if (times.at(-1) !== timestamp) times.push(timestamp);
    sampleTimes.set(candidateId, times);
  }
  function strongestById<T extends { similarity: number }>(matches: T[], id: (match: T) => string) {
    return [
      ...new Map(
        [...matches].sort((a, b) => a.similarity - b.similarity).map((match) => [id(match), match]),
      ).values(),
    ].sort((a, b) => b.similarity - a.similarity || id(a).localeCompare(id(b)));
  }
  function mergeIdentities<
    T extends { similarity: number; confidence: number; detectionIndex: number },
  >(
    type: "brand" | "ip",
    getResult: (frame: FrameRetrieval) => {
      topMatches: T[];
      bestMatch: T | null;
      noConfidentMatch: boolean;
    } | null,
    id: (match: T) => string,
  ) {
    const observed: T[] = [];
    const accepted: T[] = [];
    for (const frame of frames) {
      const result = getResult(frame);
      if (!result) continue;
      for (const match of result.topMatches) {
        recordTime(`${type === "brand" ? "logo" : type}:${id(match)}`, frame.timestamp);
        observed.push(match);
      }
      if (
        result.bestMatch &&
        !result.noConfidentMatch &&
        meetsFeatureConfidenceThreshold(type, result.bestMatch.confidence, thresholds[type])
      ) {
        accepted.push(result.bestMatch);
      }
    }
    const topMatches = strongestById(observed, id);
    const matches = strongestById(accepted, id);
    const bestMatch = matches[0] ?? topMatches[0] ?? null;
    return {
      topMatches,
      matches,
      bestMatch,
      noConfidentMatch: matches.length === 0,
      winningDetectionIndex: bestMatch?.detectionIndex ?? null,
    };
  }

  const output: AssetFeatureClassification = { ...first.output };
  if (output.brand) {
    output.brand = mergeIdentities(
      "brand",
      (frame) => frame.output.brand,
      (match) => match.assetLogoId,
    );
  }
  if (output.ip) {
    output.ip = mergeIdentities(
      "ip",
      (frame) => frame.output.ip,
      (match) => match.assetIpId,
    );
  }
  if (output.product) {
    const rawDetections: ProductClassificationResult["rawDetections"] = [];
    const detections: ProductClassificationResult["detections"] = [];
    const accepted: ProductTopMatch[] = [];
    for (const { output: result, timestamp } of frames) {
      const product = result.product;
      if (!product) continue;
      const offset = rawDetections.length;
      const remap = (match: ProductTopMatch) => ({
        ...match,
        detectionIndex: match.detectionIndex + offset,
        detectionIndices: match.detectionIndices?.map((index) => index + offset),
      });
      for (const detection of product.detections) {
        for (const match of detection.topMatches)
          recordTime(`product:${match.assetProductId}`, timestamp);
        detections.push({
          ...detection,
          detectionIndex: detection.detectionIndex + offset,
          sourceDetectionIndices: detection.sourceDetectionIndices.map((index) => index + offset),
          topMatches: detection.topMatches.map(remap),
          bestMatch: detection.bestMatch ? remap(detection.bestMatch) : null,
        });
      }
      rawDetections.push(
        ...(product.rawDetections.length
          ? product.rawDetections
          : product.detections.map(({ box }) => box)),
      );
      accepted.push(...product.matches.map(remap));
    }
    const matches = deduplicateProductMatches(accepted);
    const bestMatch = matches[0] ?? null;
    output.product = {
      rawDetections,
      detections,
      topMatches: deduplicateProductMatches(detections.flatMap((region) => region.topMatches)),
      matches,
      bestMatch,
      noConfidentMatch: matches.length === 0,
      winningDetectionIndex: bestMatch?.detectionIndex ?? null,
    };
  }
  return {
    output,
    sampleTimes,
    regions: {
      regionsDetected: frames.reduce((sum, { regions }) => sum + regions.regionsDetected, 0),
      regionsSelected: frames.reduce((sum, { regions }) => sum + regions.regionsSelected, 0),
      regionsOmitted: frames.reduce((sum, { regions }) => sum + regions.regionsOmitted, 0),
      regionsDeduplicated: frames.reduce(
        (sum, { regions }) => sum + regions.regionsDeduplicated,
        0,
      ),
    },
    videoFrameTimings: {
      maxQueueWaitMs: Math.max(...frames.map(frame => frame.queueWaitMs)),
      maxDetectionMs: Math.max(...frames.map(frame => frame.detectionMs)),
      maxMatchingMs: Math.max(...frames.map(frame => frame.matchingMs)),
    },
    errors: frames.flatMap(({ errors, timestamp }) =>
      errors.map((error) => `Frame at ${timestamp.toFixed(2)}s: ${error}`),
    ),
    videoDetectorFallbacks: frames.flatMap(({ timestamp, detectorFallbacks }) =>
      detectorFallbacks.map(fallback => ({ timestamp, ...fallback })),
    ),
  };
}

function shortlistVideoCandidates<A, B, C>(logos: A[], products: B[], ips: C[]): [A[], B[], C[]] {
  // Allocate slots across types without comparing unlike embedding scores.
  const counts = [0, 0, 0];
  const pools = [logos, products, ips];
  let remaining = Math.min(MAX_VIDEO_CANDIDATES, logos.length + products.length + ips.length);
  while (remaining > 0) {
    for (let type = 0; type < pools.length && remaining > 0; type++) {
      if (counts[type] >= pools[type].length) continue;
      counts[type]++;
      remaining--;
    }
  }
  return [logos.slice(0, counts[0]), products.slice(0, counts[1]), ips.slice(0, counts[2])];
}

export async function classifyAssetFeatures(
  input: FeatureClassificationInput,
): Promise<AssetFeatureClassification> {
  const { teamId, video } = input;
  const thresholds = await getFeatureThresholds(teamId);
  const sourceImage = video ? video.sourceImage : input.imageInput!.dataUrl;
  const videoEvidence = video && {
    frames: video.frames.map(({ imageInput, timestamp }) => ({ image: imageInput.dataUrl, timestamp })),
    sheetColumns: video.sheetColumns,
  };
  // Dev requests always use the decision layer; their explicit switch controls image evidence.
  const mode = input.mode ?? (input.imageMode === undefined ? getFeatureDecisionMode() : "llm");
  const imageMode = input.imageMode ?? isDecisionLlmImageUseEnabled();
  const enabledTypes = [...new Set(input.enabledTypes)];
  const retrievalInput = { teamId, enabledTypes, mode };
  const ocrPromise = mode === "llm" ? withFeatureBudget(45_000, () => recognizeFeatureOcr({
      teamId, queueItemId: input.queueItemId, assetObjectId: input.assetObjectId,
      sourceImage: input.ocrImage ?? sourceImage,
      segments: input.ocrSegments,
      ...(videoEvidence ? { video: videoEvidence, signal: video?.decisionSignal } : {}),
    })).catch((error): FeatureDecisionDiagnostics["ocr"] => ({
      status: "failed", segments: [], source: "model",
      error: error instanceof Error ? error.message : String(error),
    })).then(ocr => { input.onOcr?.(ocr); return ocr; }) : null;
  // Observe immediately while retrieval runs, even if retrieval itself throws.
  void ocrPromise?.catch(() => {});
  input.onProgress?.("retrieval");
  const retrievalStarted = Date.now();
  const retrievalFrames = video?.retrievalFrames ?? video?.frames;
  const { output, regions, errors, sampleTimes, framesRetrieved, videoFrameTimings, videoDetectorFallbacks } = await trackClassificationEmbeddings(
    {
      teamId,
      assetObjectId: input.assetObjectId,
      queueItemId: input.queueItemId,
      frameCount: retrievalFrames?.length ?? 1,
    },
    async () => {
      const frameResults = video && retrievalFrames
        ? (await Promise.all(retrievalFrames.map((frame) => retrieveVideoFrame(frame, retrievalInput, video))))
            .filter((frame): frame is FrameRetrieval => frame !== null)
        : null;
      if (frameResults?.length === 0) {
        throw new FeatureBudgetExceededError(Date.now() - retrievalStarted);
      }
      return frameResults
        ? { ...mergeVideoRetrieval(frameResults, thresholds), framesRetrieved: frameResults.length }
        : {
            ...(await retrieveFrameFeatures({
              ...retrievalInput,
              imageInput: input.imageInput!,
              boxes: input.boxes,
            })),
            sampleTimes: undefined,
            framesRetrieved: undefined,
            videoFrameTimings: undefined,
            videoDetectorFallbacks: undefined,
          };
    },
  ).finally(async () => { await ocrPromise; });
  const retrievalMs = Date.now() - retrievalStarted;
  const candidateStarted = Date.now();
  input.onProgress?.("candidate_preparation");
  throwIfQueueAborted();
  if (errors.length && errors.every(error => error.includes("JINA_UNAVAILABLE:"))) {
    return { brand: null, ip: null, product: null, diagnostics: {
      mode,
      retrieval: { ...regions, candidatesRetrieved: 0, unassessedCandidates: [], errors },
      ocr: await ocrPromise ?? { status: "disabled", segments: [] },
      decision: { status: "failed", error: "JINA_UNAVAILABLE: feature retrieval incomplete" },
    } };
  }
  const metadataEvidence = new Map<string, ProductMetadataEvidence[]>();
  if (mode === "llm" && output.product && (input.fileName || input.folderPath)) {
    try {
      const catalog = await prisma.assetProduct.findMany({
        where: { teamId, enabled: true, status: "completed" },
        select: { id: true, name: true, notes: true, productTypeId: true, productTypeName: true,
          description: true, generalCategory: true,
          tags: { where: { assetTag: { teamId, deletedAt: null } },
            select: { id: true, assetTagId: true, tagPath: true } } },
      });
      for (const { product, evidence } of recallProductsByMetadata(catalog, input)) {
        metadataEvidence.set(product.id, evidence);
        // These are competing hypotheses for each region, not localized metadata
        // or observed vector matches. The decision must identify the actual object.
        for (const region of output.product.detections) {
          if (region.topMatches.some(match => match.assetProductId === product.id)) continue;
          region.topMatches.push({ assetProductId: product.id, productName: product.name,
            productTypeId: product.productTypeId, productTypeName: product.productTypeName,
            description: product.description, generalCategory: product.generalCategory,
            confidence: 0, similarity: 0, imageSimilarity: 0, descriptionSimilarity: 0,
            detectionIndex: region.detectionIndex, detectionIndices: region.sourceDetectionIndices,
            recommendedTags: product.tags.map(tag => ({ ...tag,
              tagPath: Array.isArray(tag.tagPath) ? tag.tagPath.map(String) : [] })) });
        }
      }
    } catch (error) {
      errors.push(`product metadata recall: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let productCandidates = deduplicateProductMatches(
    output.product?.detections.flatMap((region) => region.topMatches) ?? [],
  );
  let brandCandidates = output.brand?.topMatches ?? [];
  let ipCandidates = output.ip?.topMatches ?? [];
  const retrieval = {
    regionsDetected: regions.regionsDetected,
    regionsSelected: regions.regionsSelected,
    regionsOmitted: regions.regionsOmitted,
    regionsDeduplicated: regions.regionsDeduplicated,
    candidatesRetrieved: productCandidates.length + brandCandidates.length + ipCandidates.length,
    unassessedCandidates: [] as Array<{ candidateId: string; reason: string }>,
    errors,
  };
  let videoDecisionDetails: Pick<
    NonNullable<FeatureDecisionDiagnostics["video"]>,
    "candidatesSentToDecision" | "rejectedByVideoEvidence" | "evidenceRechecks"
  > | undefined;
  if (mode === "legacy") {
    output.diagnostics = {
      mode,
      retrieval,
      ocr: { status: "disabled", segments: [] },
      decision: { status: "skipped", error: "Explicit embedding-only legacy mode" },
    };
  } else {
    const candidates: FeatureDecisionCandidate[] = [];
    const textCandidates: FeatureDecisionCandidate[] = [];
    const referenceWork = pLimit(4);
    const imageSelect = {
      orderBy: [{ sort: "asc" as const }, { createdAt: "asc" as const }, { id: "asc" as const }],
      take: 1,
    };
    const loadCatalog = async <T>(query: Promise<T[]>, type: DecisionFeatureType): Promise<T[]> => {
      try {
        return await query;
      } catch (error) {
        errors.push(
          `${type} reference metadata: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      }
    };
    const ocr = await ocrPromise!;
    const ocrText = ocr.segments.join("\n");
    const folderCatalog = enabledTypes.includes("logo") && (input.folderPath || ocrText)
      ? await loadCatalog(prisma.assetLogo.findMany({
          where: { teamId, enabled: true, status: "completed", ...(ocrText ? {} : { OR: [
            { notes: { contains: "文件夹" } }, { notes: { contains: "文件路径" } },
            { notes: { contains: "folder", mode: "insensitive" } }, { notes: { contains: "file path", mode: "insensitive" } },
          ] }) },
          select: { id: true, name: true, notes: true, logoTypeId: true, logoTypeName: true, referenceMatchStrategy: true },
        }), "logo")
      : [];
    const folderMatches = folderCatalog.filter(logo =>
      allowsLogoFolderMatch(logo.notes) && logoFolderAlias(logo.name, input.folderPath ?? ""),
    );
    const folderMatchIds = new Set(folderMatches.map(logo => logo.id));
    const ocrMatches = ocrText ? folderCatalog.filter(logo => logoFolderAlias(logo.name, ocrText)) : [];
    const ocrMatchIds = new Set(ocrMatches.map(logo => logo.id));
    for (const logo of [...folderMatches, ...ocrMatches]) {
      if (brandCandidates.some(match => match.assetLogoId === logo.id)) continue;
      brandCandidates.push({
        assetLogoId: logo.id, logoName: logo.name, logoTypeId: logo.logoTypeId,
        logoTypeName: logo.logoTypeName ?? "", similarity: 0, confidence: 0,
        referenceMatchStrategy: logo.referenceMatchStrategy,
        detectionIndex: -1,
      });
    }
    if (video) {
      retrieval.candidatesRetrieved = productCandidates.length + brandCandidates.length + ipCandidates.length;
      brandCandidates.sort((a, b) => Number(ocrMatchIds.has(b.assetLogoId) || folderMatchIds.has(b.assetLogoId)) -
        Number(ocrMatchIds.has(a.assetLogoId) || folderMatchIds.has(a.assetLogoId)));
      const prioritizedProducts = new Set([...metadataEvidence]
        .filter(([, matches]) => matches.some(match => match.terms.some(term =>
          /[\p{Script=Han}]{3,}|[a-z]+[0-9]/iu.test(term),
        )))
        .slice(0, 3)
        .map(([id]) => id));
      productCandidates.sort((a, b) => Number(prioritizedProducts.has(b.assetProductId)) -
        Number(prioritizedProducts.has(a.assetProductId)));
      [brandCandidates, productCandidates, ipCandidates] = shortlistVideoCandidates(
        brandCandidates, productCandidates, ipCandidates,
      );
    }
    // Logo decisions see every configured variant; products/IP retain one reference.
    const [logos, products, ips] = await Promise.all([
      brandCandidates.length
        ? loadCatalog(
            prisma.assetLogo.findMany({
              where: {
                teamId,
                enabled: true,
                status: "completed",
                id: { in: brandCandidates.map((match) => match.assetLogoId) },
              },
              select: {
                id: true,
                notes: true,
                tags: {
                  where: { assetTag: { teamId, deletedAt: null } },
                  select: { assetTagId: true, tagPath: true },
                },
                images: {
                  orderBy: imageSelect.orderBy,
                  select: { id: true, objectKey: true },
                },
              },
            }),
            "logo",
          )
        : [],
      productCandidates.length
        ? loadCatalog(
            prisma.assetProduct.findMany({
              where: {
                teamId,
                enabled: true,
                status: "completed",
                id: { in: productCandidates.map((match) => match.assetProductId) },
              },
              select: { id: true, notes: true, images: { ...imageSelect, select: { objectKey: true } } },
            }),
            "product",
          )
        : [],
      ipCandidates.length
        ? loadCatalog(
            prisma.assetIp.findMany({
              where: {
                teamId,
                enabled: true,
                status: "completed",
                id: { in: ipCandidates.map((match) => match.assetIpId) },
              },
              select: {
                id: true,
                matchPattern: true,
                images: {
                  ...imageSelect,
                  select: { objectKey: true, partialMatchPatternName: true },
                },
              },
            }),
            "ip",
          )
        : [],
    ]);
    const addReference = (
      candidate: Omit<FeatureDecisionCandidate, "referenceImage">,
      objectKey?: string,
    ): (() => Promise<FeatureDecisionCandidate | null>) => {
      const times = sampleTimes?.get(candidate.candidateId);
      if (times) candidate = { ...candidate, sampleTimes: times };
      textCandidates.push(candidate);
      return async () => {
        if (!imageMode) return candidate;
        if (!objectKey) {
          retrieval.unassessedCandidates.push({
            candidateId: candidate.candidateId,
            reason: "First reference image unavailable",
          });
          return null;
        }
        try {
          const { signedUrl } = getCachedSignedS3ObjectUrl({ objectKey });
          const reference = await referenceWork(() =>
            fetchRemoteImageInput(signedUrl, "feature decision first reference", {
              signal: video?.signal,
            }),
          );
          return { ...candidate, referenceImage: reference.dataUrl };
        } catch (error) {
          retrieval.unassessedCandidates.push({
            candidateId: candidate.candidateId,
            reason: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      };
    };
    const addLogoReferences = (
      candidate: FeatureDecisionCandidate,
      images: Array<{ id?: string; objectKey: string }>,
    ): (() => Promise<FeatureDecisionCandidate | null>) => {
      const times = sampleTimes?.get(candidate.candidateId);
      if (times) candidate = { ...candidate, sampleTimes: times };
      textCandidates.push(candidate);
      return async () => {
        if (!imageMode) return candidate;
        try {
          const prepared = await prepareLogoReferenceSheet(images, objectKey => referenceWork(async () => {
            const { signedUrl } = getCachedSignedS3ObjectUrl({ objectKey });
            return (await fetchRemoteImageInput(signedUrl, "feature decision logo references", {
              signal: video?.signal,
            })).dataUrl;
          }));
          return { ...candidate, referenceImage: prepared.dataUrl,
            referenceImageCount: prepared.referenceImageCount, referenceImageIds: prepared.referenceImageIds };
        } catch (error) {
          retrieval.unassessedCandidates.push({ candidateId: candidate.candidateId,
            reason: error instanceof Error ? error.message : String(error) });
          return null;
        }
      };
    };
    const pending: Array<() => Promise<FeatureDecisionCandidate | null>> = [];
    for (const match of brandCandidates) {
      const logo = logos.find((entry) => entry.id === match.assetLogoId);
      pending.push(
        addLogoReferences(
          {
            candidateId: `logo:${match.assetLogoId}`,
            classId: match.assetLogoId,
            featureType: "logo",
            name: match.logoName,
            typeName: match.logoTypeName,
            description: logo?.notes,
            similarity: match.similarity,
            referenceMatchStrategy: match.referenceMatchStrategy,
            regionIds: match.detectionIndex < 0 ? [] : [`logo:${match.detectionIndex}`],
            ocrMatch: ocrMatchIds.has(match.assetLogoId) ? { alias: logoFolderAlias(match.logoName, ocrText)! } : undefined,
            folderMatch: folderMatchIds.has(match.assetLogoId) ? { alias: logoFolderAlias(match.logoName, input.folderPath ?? "")!, path: input.folderPath! } : undefined,
          },
          logo?.images ?? [],
        ),
      );
    }
    for (const match of productCandidates) {
      const product = products.find((entry) => entry.id === match.assetProductId);
      pending.push(
        addReference(
          {
            candidateId: `product:${match.assetProductId}`,
            classId: match.assetProductId,
            featureType: "product",
            name: match.productName,
            notes: product?.notes,
            metadataMatches: metadataEvidence.get(match.assetProductId),
            typeName: match.productTypeName,
            description: [match.description, match.generalCategory].filter(Boolean).join("\n"),
            similarity: match.similarity,
            imageSimilarity: match.imageSimilarity,
            descriptionSimilarity: match.descriptionSimilarity,
            regionIds: output.product?.detections.filter(region =>
              region.topMatches.some(candidate => candidate.assetProductId === match.assetProductId && candidate.similarity > 0),
            ).map(region => `product:${region.detectionIndex}`),
            regionEvidence: output.product?.detections.flatMap(region => {
              const candidate = region.topMatches.find(item => item.assetProductId === match.assetProductId);
              return candidate && candidate.similarity > 0 ? [{
                regionId: `product:${region.detectionIndex}`,
                wholeAssetFallback: region.sourceDetectionIndices.length === 0,
                similarity: candidate.similarity,
                imageSimilarity: candidate.imageSimilarity,
                descriptionSimilarity: candidate.descriptionSimilarity,
              }] : [];
            }),
            retrievedRegions: output.product?.detections.filter((region) =>
              region.topMatches.some(
                (candidate) => candidate.assetProductId === match.assetProductId && candidate.similarity > 0,
              ),
            ).length,
          },
          product?.images[0]?.objectKey,
        ),
      );
    }
    for (const match of ipCandidates) {
      const ip = ips.find((entry) => entry.id === match.assetIpId);
      pending.push(
        addReference(
          {
            candidateId: `ip:${match.assetIpId}`,
            classId: match.assetIpId,
            featureType: "ip",
            name: match.ipName,
            typeName: match.ipTypeName,
            description: [
              match.description,
              ip?.matchPattern === "partial"
                ? `Partial identity feature: ${ip.images[0]?.partialMatchPatternName || "unspecified"}`
                : "",
            ]
              .filter(Boolean)
              .join("\n"),
            similarity: match.similarity,
            regionIds: [`ip:${match.detectionIndex}`],
            imageSimilarity: match.imageSimilarity,
            descriptionSimilarity: match.descriptionSimilarity,
          },
          ip?.images[0]?.objectKey,
        ),
      );
    }
    const candidatePreparationMs = Date.now() - candidateStarted;
    const prepareImages = async () => (await Promise.all(pending.map(prepare => prepare())))
      .filter((candidate): candidate is FeatureDecisionCandidate => candidate !== null);
    const decisionInput = {
      teamId,
      queueItemId: input.queueItemId,
      assetObjectId: input.assetObjectId,
      fileName: input.fileName,
      folderPath: input.folderPath,
      sourceImage,
      ...(videoEvidence ? { video: videoEvidence } : {}),
      ...(video?.decisionSignal ? { signal: video.decisionSignal } : {}),
      imageMode,
      candidates: textCandidates,
      ocr,
    };
    input.onProgress?.("decision");
    let decision: FeatureDecisionDiagnostics;
    if (imageMode && input.allowTextFallback) {
      const selected = await runImageDecisionWithTextFallback(decisionInput, prepareImages);
      decision = selected.diagnostics;
      candidates.push(...selected.candidates);
      // Text decisions assess every retrieved candidate without needing reference downloads.
      if (decision.imageFallback?.used) retrieval.unassessedCandidates.length = 0;
    } else {
      candidates.push(...await prepareImages());
      video?.signal.throwIfAborted();
      decision = await runFeatureDecision({ ...decisionInput, candidates });
    }
    output.diagnostics = {
      ...decision,
      mode,
      decisionInputMode: decision.decisionInputMode ?? (imageMode ? "image" : "text"),
      timings: { ...decision.timings, retrievalMs, candidatePreparationMs, videoFrameTimings },
      retrieval,
      folderMatchedLogoIds: [...folderMatchIds],
      ocrMatchedLogoIds: [...ocrMatchIds],
    };
    for (const batch of output.diagnostics.decision.batches ?? []) {
      if (batch.status !== "completed") retrieval.unassessedCandidates.push(...batch.candidateIds.map(candidateId => ({
        candidateId, reason: batch.error ?? "Decision batch failed",
      })));
    }
    const rawDecision = output.diagnostics.decision.result;
    if (video) {
      videoDecisionDetails = { candidatesSentToDecision: candidates.map(candidate => candidate.candidateId) };
      if (rawDecision) {
        const usedImages = output.diagnostics.decisionInputMode === "image";
        const evidenceRechecks = usedImages && decision.decision.status === "completed"
          ? await recheckVideoEvidence(video, rawDecision, candidates, {
              teamId, queueItemId: input.queueItemId, assetObjectId: input.assetObjectId,
            }, input.onProgress)
          : undefined;
        if (evidenceRechecks?.size) {
          videoDecisionDetails.evidenceRechecks = [...evidenceRechecks].map(([timestamp, confirmed]) => ({
            timestamp, confirmedCandidateIds: [...confirmed.keys()],
          }));
        }
        const filtered = filterVideoIdentityMatches(rawDecision, candidates, {
          frameTimestamps: video.frames.map(frame => frame.timestamp),
          imageMode: usedImages,
          ocr: ocr.segments,
          fileName: input.fileName,
          evidenceRechecks,
        });
        output.diagnostics.decision.result = filtered;
        const keptIds = new Set(filtered.matches.map(match => match.candidateId));
        videoDecisionDetails.rejectedByVideoEvidence = [
          ...new Set(rawDecision.matches.map(match => match.candidateId).filter(id => !keptIds.has(id))),
        ];
      }
    }
    // Final model predictions are accepted solely by the team's score threshold.
    const predictions = new Map(getScoredFeaturePredictions(output.diagnostics)
      .map(match => [match.candidateId, match]));
    const decisions = predictions;
    const final = <T extends { confidence: number }>(
      matches: T[],
      key: (match: T) => string,
      type: DecisionFeatureType,
    ): T[] =>
      matches
        .flatMap((match) => {
          const decision = predictions.get(`${type}:${key(match)}`);
          if (!decision) return [];
          return [
            { ...match, confidence: decision.confidence, decisionSource: "llm" as const, decision },
          ];
        })
        .sort((a, b) => b.confidence - a.confidence);
    const classifiedProducts = selectProductRegionWinners(
      final(productCandidates, (match) => match.assetProductId, "product"),
      output.product?.detections ?? [],
    );
    const productWinnerIds = new Set(classifiedProducts.map(match => `product:${match.assetProductId}`));
    if (output.diagnostics.decision.status === "completed") {
      // A rejected catalog identity must not be reapplied through general AI tagging. Only
      // exact identity names are withheld; shared/generic linked tags remain independent.
      const normalizeName = (name: string) =>
        name.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
      const evidence = [
        ...brandCandidates.map((match) => ({
          candidateId: `logo:${match.assetLogoId}`,
          name: match.logoName,
          tags: logos.find((entry) => entry.id === match.assetLogoId)?.tags ?? [],
        })),
        ...productCandidates.map((match) => ({
          candidateId: `product:${match.assetProductId}`,
          name: match.productName,
          tags: match.recommendedTags,
        })),
        ...ipCandidates.map((match) => ({
          candidateId: `ip:${match.assetIpId}`,
          name: match.ipName,
          tags: match.recommendedTags,
        })),
      ];
      const assessed = new Set(candidates.map((candidate) => candidate.candidateId));
      const acceptedDecisionIds = new Set(
        candidates
          .filter((candidate) => {
            const decision = decisions.get(candidate.candidateId);
            return (
              decision &&
              (candidate.featureType !== "product" || productWinnerIds.has(candidate.candidateId)) &&
              meetsFeatureConfidenceThreshold(
                candidate.featureType === "logo" ? "brand" : candidate.featureType,
                decision.confidence,
                thresholds[candidate.featureType === "logo" ? "brand" : candidate.featureType],
              )
            );
          })
          .map((candidate) => candidate.candidateId),
      );
      const acceptedTagIds = new Set(
        evidence
          .filter((entry) => acceptedDecisionIds.has(entry.candidateId))
          .flatMap((entry) => entry.tags.map((tag) => tag.assetTagId)),
      );
      output.unacceptedIdentityTagIds = [
        ...new Set(
          evidence
            .filter(
              (entry) =>
                assessed.has(entry.candidateId) && !acceptedDecisionIds.has(entry.candidateId),
            )
            .flatMap((entry) =>
              entry.tags
                .filter(
                  (tag) =>
                    Array.isArray(tag.tagPath) &&
                    normalizeName(String(tag.tagPath.at(-1) ?? "")) === normalizeName(entry.name),
                )
                .map((tag) => tag.assetTagId),
            ),
        ),
      ].filter((id): id is number => typeof id === "number" && id > 0 && !acceptedTagIds.has(id));
    }
    if (output.brand) {
      const classified = final(brandCandidates, (match) => match.assetLogoId, "logo");
      const matches = classified.filter(
        (match) =>
          decisions.has(`logo:${match.assetLogoId}`) &&
          meetsFeatureConfidenceThreshold("brand", match.confidence, thresholds.brand),
      );
      output.brand = {
        ...output.brand,
        topMatches: classified,
        matches,
        bestMatch: matches[0] ?? classified[0] ?? null,
        noConfidentMatch: matches.length === 0,
        winningDetectionIndex: (matches[0] ?? classified[0])?.detectionIndex ?? null,
      };
    }
    if (output.ip) {
      const classified = final(ipCandidates, (match) => match.assetIpId, "ip");
      const matches = classified.filter(
        (match) =>
          decisions.has(`ip:${match.assetIpId}`) &&
          meetsFeatureConfidenceThreshold("ip", match.confidence, thresholds.ip),
      );
      output.ip = {
        ...output.ip,
        topMatches: classified,
        matches,
        bestMatch: matches[0] ?? classified[0] ?? null,
        noConfidentMatch: matches.length === 0,
        winningDetectionIndex: (matches[0] ?? classified[0])?.detectionIndex ?? null,
      };
    }
    if (output.product) {
      const classified = classifiedProducts;
      const matches = classified.filter(
        (match) =>
          decisions.has(`product:${match.assetProductId}`) &&
          meetsFeatureConfidenceThreshold("product", match.confidence, thresholds.product),
      );
      output.product = {
        ...output.product,
        topMatches: classified,
        matches,
        bestMatch: matches[0] ?? classified[0] ?? null,
        noConfidentMatch: matches.length === 0,
        winningDetectionIndex: (matches[0] ?? classified[0])?.detectionIndex ?? null,
        detections: output.product.detections.map((region) => {
          const bestMatch =
            matches.find(match => match.detectionIndices.includes(region.detectionIndex)) ?? null;
          return { ...region, bestMatch,
            topMatches: bestMatch ? [bestMatch] : [],
            noConfidentMatch: !bestMatch };
        }),
      };
    }
  }
  if (output.product) {
    const imageMatches = selectProductRegionWinners(output.product.matches, output.product.detections);
    const nameMatches = await findProductNameMatches(teamId, input.fileName);
    const matches = deduplicateProductMatches([...nameMatches, ...imageMatches]);
    output.product = { ...output.product, matches,
      bestMatch: matches[0] ?? output.product.bestMatch,
      noConfidentMatch: matches.length === 0,
      winningDetectionIndex: matches[0]?.detectionIndex ?? null };
  }
  if (output.product && output.diagnostics.decision.result) {
    const kept = new Set(output.product.topMatches.map(match => `product:${match.assetProductId}`));
    const matches = output.diagnostics.decision.result.matches.filter(match =>
      !match.candidateId.startsWith("product:") || kept.has(match.candidateId));
    output.diagnostics.decision.result = { outcome: matches.length ? "matched" : "no_match", matches };
  }
  output.confidenceThresholds = thresholds;
  if (video) {
    output.diagnostics.video = {
      frameTimestamps: video.frames.map((frame) => frame.timestamp),
      frameLoadFailures: video.frameLoadFailures,
      ...(video.retrievalFrames && { retrievalFrameTimestamps: video.retrievalFrames.map(frame => frame.timestamp) }),
      ...(framesRetrieved !== undefined ? { framesRetrieved } : {}),
      ...(videoDetectorFallbacks?.length && { detectorFallbacks: videoDetectorFallbacks }),
      ...videoDecisionDetails,
    };
  }
  if (output.brand) output.brand.diagnostics = output.diagnostics;
  if (output.ip) output.ip.diagnostics = output.diagnostics;
  if (output.product) output.product.diagnostics = output.diagnostics;
  return output;
}
