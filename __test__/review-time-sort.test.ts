import {
  compareQueueSortTimes,
  reviewTimeRangeStart,
} from "@/app/(tagging)/tagging/review/review-time-sort";
import { describe, expect, it } from "vitest";

describe("reviewTimeRangeStart", () => {
  it("returns calendar day/week/month starts", () => {
    const now = new Date("2026-11-10T15:30:00");
    expect(reviewTimeRangeStart("all", now)).toBeNull();
    expect(reviewTimeRangeStart("today", now)).toEqual(
      new Date(now.getFullYear(), now.getMonth(), now.getDate()),
    );
    const week = reviewTimeRangeStart("week", now)!;
    expect(week.getHours()).toBe(0);
    expect(week.getDate()).toBe(now.getDate() - now.getDay());
    expect(reviewTimeRangeStart("month", now)).toEqual(
      new Date(now.getFullYear(), now.getMonth(), 1),
    );
  });
});

describe("compareQueueSortTimes", () => {
  const older = { createdAt: "2026-11-01T00:00:00Z", endsAt: "2026-11-01T01:00:00Z" };
  const newer = { createdAt: "2026-11-09T00:00:00Z", endsAt: "2026-11-09T02:00:00Z" };
  const unfinished = { createdAt: "2026-11-10T00:00:00Z", endsAt: null };

  it("defaults to initiated descending", () => {
    expect(compareQueueSortTimes(newer, older)).toBeLessThan(0);
  });

  it("sorts by completed time and keeps null endsAt last", () => {
    expect(compareQueueSortTimes(older, newer, "completed", "asc")).toBeLessThan(0);
    expect(compareQueueSortTimes(unfinished, newer, "completed", "desc")).toBeGreaterThan(0);
    expect(compareQueueSortTimes(unfinished, newer, "completed", "asc")).toBeGreaterThan(0);
  });
});
