import { Prisma } from "@/prisma/client";

export type ReviewTimeRange = "all" | "today" | "week" | "month";
export type ReviewSortField = "initiated" | "completed";
export type ReviewSortOrder = "asc" | "desc";

export function reviewTimeRangeStart(range: ReviewTimeRange, now = new Date()): Date | null {
  if (range === "all") return null;
  if (range === "today") return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === "week") {
    const start = new Date(now);
    start.setDate(now.getDate() - now.getDay());
    start.setHours(0, 0, 0, 0);
    return start;
  }
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function pushReviewTimeFilters(
  conditions: Prisma.Sql[],
  initiated: ReviewTimeRange | undefined,
  completed: ReviewTimeRange | undefined,
  now = new Date(),
) {
  const initiatedStart = initiated && initiated !== "all" ? reviewTimeRangeStart(initiated, now) : null;
  if (initiatedStart) conditions.push(Prisma.sql`q."createdAt" >= ${initiatedStart}`);
  const completedStart = completed && completed !== "all" ? reviewTimeRangeStart(completed, now) : null;
  if (completedStart) {
    conditions.push(Prisma.sql`q."endsAt" IS NOT NULL AND q."endsAt" >= ${completedStart}`);
  }
}

export function reviewListOrderSql(
  sortField: ReviewSortField = "initiated",
  sortOrder: ReviewSortOrder = "desc",
): Prisma.Sql {
  const expr =
    sortField === "completed" ? Prisma.sql`MAX(q."endsAt")` : Prisma.sql`MAX(q."createdAt")`;
  const dir = sortOrder === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  // Keep unfinished rows at the end when ordering by completion time.
  const nulls = sortField === "completed" ? Prisma.sql`NULLS LAST` : Prisma.empty;
  return Prisma.sql`${expr} ${dir} ${nulls}, a."assetObjectId" DESC`;
}

export function queueSortTimeMs(
  queue: { createdAt: Date | string; endsAt?: Date | string | null },
  field: ReviewSortField,
): number | null {
  if (field === "completed") {
    if (!queue.endsAt) return null;
    return new Date(queue.endsAt).getTime();
  }
  return new Date(queue.createdAt).getTime();
}

export function compareQueueSortTimes(
  a: { createdAt: Date | string; endsAt?: Date | string | null },
  b: { createdAt: Date | string; endsAt?: Date | string | null },
  field: ReviewSortField = "initiated",
  order: ReviewSortOrder = "desc",
): number {
  const ta = queueSortTimeMs(a, field);
  const tb = queueSortTimeMs(b, field);
  if (ta === null && tb === null) return 0;
  if (ta === null) return 1;
  if (tb === null) return -1;
  return order === "asc" ? ta - tb : tb - ta;
}
