// @vitest-environment node
import { redirectSupersededFeatureRetry, saveFeatureRetry } from "@/app/(tagging)/tagging/review/feature-retry-worker";
import type { TaggingQueueItem } from "@/prisma/client";
import { beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  source: vi.fn(),
  newer: vi.fn(),
  updateSource: vi.fn(),
  pending: vi.fn(),
  create: vi.fn(),
  updateJob: vi.fn(),
  owned: vi.fn(),
  lock: vi.fn(),
  forward: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/tagging/queue-execution", () => ({ assertQueueExecutionOwned: m.owned }));
vi.mock("@/lib/tagging/team-suspension", () => ({ assertTeamTaggingEnabled: vi.fn() }));
vi.mock("@/prisma/prisma", () => ({
  default: {
    taggingAuditItem: { findFirst: m.newer },
    $transaction: async (run: (tx: unknown) => unknown) =>
      run({
        $queryRaw: m.lock,
        $executeRaw: m.forward,
        taggingQueueItem: {
          findFirstOrThrow: m.source,
          updateMany: m.updateSource,
          update: m.updateJob,
        },
        taggingAuditItem: { findFirst: m.newer, create: m.create },
      }),
  },
}));
beforeEach(() => {
  vi.resetAllMocks();
  m.source.mockResolvedValue({
    id: 1,
    status: "completed",
    teamId: 7,
    assetObjectId: 2,
    createdAt: new Date(),
    updatedAt: new Date(),
    extra: {},
    result: {
      predictions: { basicInfo: ["kept"] },
      tagsWithScore: [{ leafTagId: 99 }],
      metadataPredictions: ["kept"],
      outputTypes: { tags: true, fields: true, features: false },
      personRecommendation: { preserved: true },
    },
  });
  m.updateSource.mockResolvedValue({ count: 1 });
  m.forward.mockResolvedValue(1);
  m.newer.mockResolvedValue(null);
});
it("merges only features and creates a feature review carrier without touching reviewed tags", async () => {
  await saveFeatureRetry(7, 1, 3, {
    brandRecommendation: { bestMatch: { assetLogoId: "one" } } as never,
    featureDecision: { ocr: { status: "empty", segments: [] }, decision: { status: "completed" } },
  });
  expect(m.updateSource).toHaveBeenCalledWith(
    expect.objectContaining({
      data: {
        result: expect.objectContaining({
          predictions: { basicInfo: ["kept"] },
          tagsWithScore: [{ leafTagId: 99 }],
          metadataPredictions: ["kept"],
          personRecommendation: { preserved: true },
          outputTypes: { tags: true, fields: true, features: true },
        }),
      },
    }),
  );
  expect(m.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      queueItemId: 1,
      leafTagId: null,
      tagPath: [],
      status: "pending",
    }),
  });
  expect(m.updateJob).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "completed" }) }),
  );
});
it("rejects evidence superseded by a newer batch", async () => {
  m.newer.mockResolvedValue({ id: 9 });
  await expect(saveFeatureRetry(7, 1, 3, {})).rejects.toThrow("SUPERSEDED");
  expect(m.updateSource).not.toHaveBeenCalled();
});
it("rejects a feature scope reviewed while retry was running", async () => {
  const source = await m.source();
  source.startsAt = new Date();
  source.extra = { featureReview: { scoped: true, runStartedAt: source.startsAt.toISOString() } };
  await expect(saveFeatureRetry(7, 1, 3, {}, source.startsAt.toISOString())).rejects.toThrow(
    "ALREADY_COMPLETE",
  );
  expect(m.updateSource).not.toHaveBeenCalled();
});
it("rejects concurrent source changes rather than overwriting them", async () => {
  m.updateSource.mockResolvedValue({ count: 0 });
  await expect(saveFeatureRetry(7, 1, 3, {})).rejects.toThrow("CHANGED");
  expect(m.create).not.toHaveBeenCalled();
});

it("rejects a retry when the original queue item has been reused for a newer run", async () => {
  const source = await m.source();
  source.startsAt = new Date();
  await expect(saveFeatureRetry(7, 1, 3, {}, "2026-11-12T00:00:00.000Z")).rejects.toThrow(
    "SUPERSEDED",
  );
  expect(m.updateSource).not.toHaveBeenCalled();
});

it("finishes an in-place retry on the same task and preserves ordinary evidence", async () => {
  const source = await m.source();
  source.status = "processing";
  source.startsAt = new Date();
  source.extra = { featureRetryInPlace: true };
  source.result.error = "FEATURE_RECOGNITION_FAILED";
  await saveFeatureRetry(7, 1, 1, {
    featureDecision: { mode: "llm", ocr: { status: "empty", segments: [] }, decision: { status: "completed" } },
  }, source.startsAt.toISOString());
  expect(m.updateSource).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: 1 }),
    data: expect.objectContaining({
      status: "completed", endsAt: expect.any(Date),
      result: expect.objectContaining({ predictions: { basicInfo: ["kept"] }, metadataPredictions: ["kept"] }),
    }),
  }));
  expect(m.updateSource.mock.calls[0][0].data.result.error).toBeUndefined();
  expect(m.updateJob).not.toHaveBeenCalled();
});
it("rejects an in-place retry result from a superseded execution", async () => {
  const source = await m.source();
  source.status = "processing";
  source.startsAt = new Date();
  source.extra = { featureRetryInPlace: true };
  await expect(saveFeatureRetry(7, 1, 1, {}, "2020-01-01T00:00:00.000Z")).rejects.toThrow("SUPERSEDED");
  expect(m.updateSource).not.toHaveBeenCalled();
});

it.each([
  { latest: "incomplete", status: "completed", scoped: false, forward: true },
  { latest: "complete", status: "completed", scoped: false, forward: false },
  { latest: "in progress", status: "processing", scoped: false, forward: false },
  { latest: "reviewed features", status: "completed", scoped: true, forward: false },
  { latest: "cancelled", status: "failed", scoped: false, forward: false },
])("settles an old retry when the latest batch is $latest", async ({ latest, status, scoped, forward }) => {
  const source = await m.source() as TaggingQueueItem;
  source.status = "processing";
  source.startsAt = new Date();
  source.extra = {
    featureRetryInPlace: true, featureRetrySourceQueueItemId: source.id, executionAttempt: "owner",
    featureBrand: true, featureProduct: true, featureIp: false, creditCost: 1, featureImageMode: false,
  };
  const newest = {
    ...source, id: 9, status,
    extra: {
      featureClassify: true, featureBrand: true, featureProduct: true, featureIp: true,
      creditCost: 16, featureImageMode: true, ...(scoped ? { featureReview: { scoped: true } } : {}),
      ...(latest === "cancelled" ? { featureRetryInPlace: true } : {}),
    },
    result: {
      featureDecision: { mode: "llm", decision: { status: latest === "complete" ? "completed" : "failed" } },
      ...(latest === "cancelled" ? { error: "CANCELLED" } : {}),
    },
  };
  m.newer.mockResolvedValueOnce({ id: 10 }).mockResolvedValueOnce({ queueItem: newest });
  expect(await redirectSupersededFeatureRetry(source)).toEqual({ newestQueueItemId: 9, forwarded: forward });
  expect(m.updateSource).toHaveBeenCalledOnce();
  expect(m.forward).toHaveBeenCalledTimes(forward ? 1 : 0);
  if (forward) {
    const [, extra, targetId] = m.forward.mock.calls[0];
    expect(targetId).toBe(9);
    expect(JSON.parse(extra)).toMatchObject({
      featureRetrySourceQueueItemId: 9, featureRetryInPlace: true,
      featureImageMode: true, creditCost: 16, featureIp: false,
    });
  }
  expect(m.updateSource).toHaveBeenLastCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: 1, teamId: 7, status: "processing", startsAt: source.startsAt }),
    data: expect.objectContaining({
      status: "failed", result: expect.objectContaining({
        error: "FEATURE_RETRY_SUPERSEDED", supersededByQueueItemId: 9, tagsWithScore: [{ leafTagId: 99 }],
      }),
    }),
  }));
});
