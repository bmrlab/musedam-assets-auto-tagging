import type { MetadataSource } from "@/lib/metadata/types";
import type { Prisma, TaggingAuditStatus } from "@/prisma/client";
import {
  reviewTimeRangeStart,
  type ReviewSortField,
  type ReviewSortOrder,
  type ReviewTimeRange,
} from "./review-time-sort";
export type MetadataReviewFilters = {
  status: TaggingAuditStatus | "all";
  source: MetadataSource | "all";
  confidence: "all" | "high" | "medium" | "low";
  time: ReviewTimeRange;
  completedTime?: ReviewTimeRange;
  sortField?: ReviewSortField;
  sortOrder?: ReviewSortOrder;
  search: string;
};
export const defaultMetadataReviewFilters: MetadataReviewFilters = {
  status: "pending",
  source: "all",
  confidence: "all",
  time: "all",
  completedTime: "all",
  sortField: "initiated",
  sortOrder: "desc",
  search: "",
};
export function metadataReviewWhere(
  teamId: number,
  filters: MetadataReviewFilters,
  now = new Date(),
  tagMatches: number[] = [],
): Prisma.MetadataAuditItemWhereInput {
  if (
    !["all", "pending", "approved", "rejected"].includes(filters.status) ||
    !["all", "basicInfo", "materializedPath", "contentAnalysis"].includes(filters.source) ||
    !["all", "high", "medium", "low"].includes(filters.confidence) ||
    !["all", "today", "week", "month"].includes(filters.time) ||
    (filters.completedTime !== undefined &&
      !["all", "today", "week", "month"].includes(filters.completedTime)) ||
    (filters.sortField !== undefined && !["initiated", "completed"].includes(filters.sortField)) ||
    (filters.sortOrder !== undefined && !["asc", "desc"].includes(filters.sortOrder)) ||
    typeof filters.search !== "string" ||
    filters.search.length > 200
  )
    throw new Error("Invalid query");
  const AND: Prisma.MetadataAuditItemWhereInput[] = [];
  if (filters.source !== "all")
    AND.push({ prediction: { path: ["sources"], array_contains: [{ source: filters.source }] } });
  if (filters.confidence !== "all")
    AND.push({
      prediction: {
        path: ["score"],
        ...(filters.confidence === "high"
          ? { gte: 80 }
          : filters.confidence === "medium"
            ? { gte: 60, lt: 80 }
            : { lt: 60 }),
      },
    });
  const queueTime: Prisma.TaggingQueueItemWhereInput = {};
  const initiatedStart = reviewTimeRangeStart(filters.time, now);
  if (initiatedStart) queueTime.createdAt = { gte: initiatedStart };
  const completedStart = reviewTimeRangeStart(filters.completedTime ?? "all", now);
  if (completedStart) {
    queueTime.endsAt = { gte: completedStart };
  }
  if (Object.keys(queueTime).length) AND.push({ queueItem: queueTime });
  const search = filters.search.trim();
  if (search)
    AND.push({
      OR: [
        { assetObject: { name: { contains: search, mode: "insensitive" } } },
        { assetObject: { description: { contains: search, mode: "insensitive" } } },
        ...(tagMatches.length ? [{ assetObjectId: { in: tagMatches } }] : []),
      ],
    });
  return { teamId, ...(filters.status === "all" ? {} : { status: filters.status }), AND };
}
