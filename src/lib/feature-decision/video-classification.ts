import "server-only";

import { bufferToDataUrl } from "@/lib/brand/image";
import { rootLogger } from "@/lib/logging";
import type { MediaProcessRequestMode } from "@/lib/media-process/client";
import { requestVideoFrames } from "@/lib/media-process/video-frames";
import { runInAbortableSlot } from "@/lib/tagging/abortable-slot";
import { fetchRemoteImageInput } from "@/lib/tagging/classification-image";
import { queueAbortSignal } from "@/lib/tagging/queue-execution";
import pLimit from "p-limit";
import sharp from "sharp";
import { classifyAssetFeatures } from "./classify";
import { isDecisionLlmImageUseEnabled } from "./config";
import { tryHybridVideoFrames } from "./hybrid-video-frames";
import type { DecisionFeatureType } from "./regions";
import type { FeatureLlmContext } from "./types";
import {
  createVideoContactSheet,
  measureVideoFrame,
  selectVideoFrames,
} from "./video-frame-selection";

const VIDEO_PREPARATION_TIMEOUT_MS = 8 * 60_000;
const QUEUE_FRAME_DOWNLOAD_TIMEOUT_MS = 15_000;
// Queue retrieval runs two frames at a time. Keep two waves while retaining the
// full contact sheet for OCR and the decision model.
const QUEUE_VIDEO_RETRIEVAL_FRAME_LIMIT = 4;
const QUEUE_VIDEO_RETRIEVAL_FRAMES_PER_WAVE = 2;
// Allow time for both detection (up to 45 seconds) and matching in each wave.
const QUEUE_VIDEO_TWO_WAVE_BUDGET_MS = 150_000;
const prepareFrameSlot = pLimit(4);

export async function prepareVideoAssetEvidence(
  input: FeatureLlmContext & {
    videoUrl: string;
    enabledTypes: DecisionFeatureType[];
    fileName?: string;
    folderPath?: string;
    ocrSegments?: string[];
    onOcr?: (ocr: import("./types").FeatureOcrDiagnostics) => void;
    imageMode?: boolean;
    allowTextFallback?: boolean;
    onProgress?: (stage: string) => void;
    mode?: "llm" | "legacy";
    requestMode?: MediaProcessRequestMode;
    signal?: AbortSignal;
    preparationTimeoutMs?: number;
  },
) {
  const decisionSignal = queueAbortSignal(input.signal);
  const preparationTimeout = AbortSignal.timeout(VIDEO_PREPARATION_TIMEOUT_MS);
  const signal = decisionSignal
    ? AbortSignal.any([preparationTimeout, decisionSignal])
    : preparationTimeout;
  const samplingSignal = input.preparationTimeoutMs === undefined ? signal
    : AbortSignal.any([signal, AbortSignal.timeout(input.preparationTimeoutMs)]);
  input.onProgress?.("video_sampling");
  const samplingStartedAt = Date.now();
  const local = await tryHybridVideoFrames(input.videoUrl, samplingSignal);
  const frames = local.frames.length
    ? []
    : await requestVideoFrames(input.teamId, input.videoUrl, samplingSignal);
  const sampling = { ...local.diagnostics, elapsedMs: Date.now() - samplingStartedAt };
  input.onProgress?.("frame_preparation");
  const prepared = await Promise.allSettled(
    frames.map(({ url, timestamp, scene_index }) =>
      runInAbortableSlot(prepareFrameSlot, async () => {
        const frameSignal = input.preparationTimeoutMs === undefined ? samplingSignal :
          AbortSignal.any([samplingSignal, AbortSignal.timeout(QUEUE_FRAME_DOWNLOAD_TIMEOUT_MS)]);
        const imageInput = await fetchRemoteImageInput(url, "video feature frame", {
          preserveOriginal: input.enabledTypes.includes("product"),
          signal: frameSignal,
        });
        const quality = await measureVideoFrame(imageInput.buffer, frameSignal);
        frameSignal.throwIfAborted();
        return { imageInput, timestamp, scene_index, ...quality };
      }, samplingSignal),
    ),
  );
  signal.throwIfAborted();
  const localPrepared = await Promise.allSettled(
    local.frames.map(async ({ buffer, timestamp, scene_index }) => {
      const { width, height } = await sharp(buffer).metadata();
      if (!width || !height) throw new Error("Invalid local video frame");
      return {
        timestamp,
        scene_index,
        ...(await measureVideoFrame(buffer, samplingSignal)),
        imageInput: {
          buffer,
          width,
          height,
          mimeType: "image/jpeg",
          byteLength: buffer.length,
          dataUrl: bufferToDataUrl(buffer, "image/jpeg"),
        },
      };
    }),
  );
  signal.throwIfAborted();
  const availableFrames = [...localPrepared, ...prepared].flatMap(frame =>
    frame.status === "fulfilled" ? [frame.value] : [],
  );
  const selected = selectVideoFrames(availableFrames);
  if (!selected.length) {
    samplingSignal.throwIfAborted();
    throw new Error("No sampled video frames could be prepared");
  }
  const imageMode = input.imageMode ?? isDecisionLlmImageUseEnabled();
  const sheet = imageMode && !samplingSignal.aborted
    ? await createVideoContactSheet(selected.map((frame) => frame.imageInput), samplingSignal).catch(error => {
        signal.throwIfAborted();
        rootLogger.warn({
          msg: "Video contact sheet preparation failed",
          teamId: input.teamId, queueItemId: input.queueItemId, assetObjectId: input.assetObjectId,
          errorName: error instanceof Error ? error.name : undefined,
        });
        return null;
      })
    : null;
  signal.throwIfAborted();
  return {
    sampling,
    video: {
      frames: selected,
      sourceImage: sheet ? bufferToDataUrl(sheet.buffer, "image/jpeg") : "",
      sheetColumns: sheet?.columns ?? 0,
      frameLoadFailures: localPrepared.length + prepared.length - availableFrames.length,
      signal,
      decisionSignal,
      requestMode: input.requestMode,
    },
  };
}

export async function classifyVideoAssetFeatures(
  input: Parameters<typeof prepareVideoAssetEvidence>[0] & {
    prepareVideo?: () => ReturnType<typeof prepareVideoAssetEvidence>;
    retrievalDeadlineAt?: number;
    featureDeadlineAt?: number;
  },
) {
  const prepared = await (input.prepareVideo?.() ?? prepareVideoAssetEvidence(input));
  // Reused sampling must still respect this consumer's own deadline / feature budget.
  const decisionSignal = input.prepareVideo ? queueAbortSignal(input.signal) : undefined;
  const video = decisionSignal ? {
    ...prepared.video,
    signal: AbortSignal.any([prepared.video.signal, decisionSignal]),
    decisionSignal,
  } : prepared.video;
  const result = await classifyAssetFeatures({
    ...input,
    video: input.retrievalDeadlineAt === undefined
      ? video
      : {
          ...video,
          retrievalDeadlineAt: input.retrievalDeadlineAt,
          featureDeadlineAt: input.featureDeadlineAt,
          retrievalFrames: selectVideoFrames(video.frames,
            input.retrievalDeadlineAt - Date.now() >= QUEUE_VIDEO_TWO_WAVE_BUDGET_MS
              ? QUEUE_VIDEO_RETRIEVAL_FRAME_LIMIT : QUEUE_VIDEO_RETRIEVAL_FRAMES_PER_WAVE),
        },
  });
  if (result.diagnostics.video) result.diagnostics.video.sampling = prepared.sampling;
  return result;
}
