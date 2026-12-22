// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/prisma/prisma", () => ({ default: { $queryRaw: query } }));
import { loadDashboardTaskListItems } from "@/app/(tagging)/tagging/dashboard/dashboard-list-query";

beforeEach(() => vi.resetAllMocks());

it.each([0, 1, 2, 16, null, undefined, "2", -1, 1.5])(
  "uses the recorded numeric credit cost without repricing: %s",
  async (creditCost) => {
    query.mockResolvedValue([{
      id: 1, status: "pending", startsAt: null, endsAt: null, result: {},
      creditCost, assetObjectId: 10, assetName: "video.mp4", assetSlug: "asset-slug",
      assetExtra: { extension: "mp4" },
    }]);
    const [task] = await loadDashboardTaskListItems(7, [1]);
    expect(task.creditCost).toBe(typeof creditCost === "number" && creditCost >= 0 && Number.isInteger(creditCost) ? creditCost : null);
  },
);

it.each([
  { creditCost: 0, featureRetryInPlace: true, featureImageMode: true, creditPricingVersion: "video-duration-v2", creditFrameCount: 8, expected: 16 },
  { creditCost: 0, featureRetryInPlace: true, featureImageMode: false, creditPricingVersion: "video-duration-v1", creditFrameCount: 3, expected: 3 },
  { creditCost: 0, featureRetryInPlace: true, featureImageMode: true, creditPricingVersion: "video-duration-v2", creditFrameCount: null, expected: null },
  { creditCost: 0, featureRetryInPlace: true, featureImageMode: true, creditPricingVersion: "unknown", creditFrameCount: 8, expected: null },
  { creditCost: 0, featureRetryInPlace: false, featureImageMode: true, creditPricingVersion: "video-duration-v2", creditFrameCount: 8, expected: 0 },
  { creditCost: 16, featureRetryInPlace: true, featureImageMode: false, creditPricingVersion: "video-duration-v2", creditFrameCount: 1, expected: 16 },
])("displays $expected points for a task with stored cost $creditCost and retry marker $featureRetryInPlace", async ({ expected, ...snapshot }) => {
  query.mockResolvedValue([{
    id: 1, status: "failed", startsAt: null, endsAt: null, result: {},
    assetObjectId: 10, assetName: "video.mp4", assetSlug: "asset-slug", assetExtra: { extension: "mp4" },
    ...snapshot,
  }]);
  const [task] = await loadDashboardTaskListItems(7, [1]);
  expect(task.creditCost).toBe(expected);
});
