"use client";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ClockCircleIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { ArrowDownUpIcon, CheckIcon, ClockIcon } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import type { ReviewSortField, ReviewSortOrder, ReviewTimeRange } from "./review-time-sort";

const TIME_OPTIONS: ReviewTimeRange[] = ["all", "today", "week", "month"];

function formatReviewDate(locale: string, date: Date | string) {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(date));
}

/** Initiated + completed timestamps for review batch headers. */
export function ReviewQueueTimes({
  createdAt,
  endsAt,
  className,
}: {
  createdAt: Date | string;
  endsAt?: Date | string | null;
  className?: string;
}) {
  const t = useTranslations("Tagging.Review") as (key: string) => string;
  const locale = useLocale();
  return (
    <span className={cn("flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-basic-5", className)}>
      <ClockCircleIcon className="size-3 shrink-0" />
      <span>
        {t("taggingInitiatedShort")} {formatReviewDate(locale, createdAt)}
      </span>
      <span>
        {t("taggingCompletedShort")}{" "}
        {endsAt ? formatReviewDate(locale, endsAt) : t("taggingCompletedMissing")}
      </span>
    </span>
  );
}

function timeLabel(
  t: (key: string) => string,
  range: ReviewTimeRange,
): string {
  switch (range) {
    case "today":
      return t("today");
    case "week":
      return t("thisWeek");
    case "month":
      return t("thisMonth");
    default:
      return t("allTime");
  }
}

export function reviewTimeSummary(
  t: (key: string) => string,
  initiated: ReviewTimeRange,
  completed: ReviewTimeRange,
): string {
  if (initiated === "all" && completed === "all") return t("allTime");
  const parts: string[] = [];
  if (initiated !== "all") parts.push(`${t("taggingInitiatedShort")}·${timeLabel(t, initiated)}`);
  if (completed !== "all") parts.push(`${t("taggingCompletedShort")}·${timeLabel(t, completed)}`);
  if (!parts.length) return t("allTime");
  return parts.join(" · ");
}

export function reviewSortSummary(
  t: (key: string) => string,
  field: ReviewSortField,
  order: ReviewSortOrder,
): string {
  const fieldLabel = field === "completed" ? t("sortByCompleted") : t("sortByInitiated");
  const orderLabel = order === "asc" ? t("sortAscShort") : t("sortDescShort");
  return `${fieldLabel}·${orderLabel}`;
}

function TimeRangeRow({
  label,
  value,
  disabled,
  onChange,
  t,
}: {
  label: string;
  value: ReviewTimeRange;
  disabled?: boolean;
  onChange: (value: ReviewTimeRange) => void;
  t: (key: string) => string;
}) {
  return (
    <div className="flex flex-col gap-1.5 px-1 py-1">
      <div className="px-1 text-xs text-basic-5">{label}</div>
      <div className="flex flex-wrap gap-1">
        {TIME_OPTIONS.map((option) => (
          <button
            key={option}
            type="button"
            disabled={disabled}
            onClick={() => onChange(option)}
            className={cn(
              "rounded-[6px] px-2 py-1 text-[12px] leading-4 transition-colors",
              value === option
                ? "bg-primary-1 text-primary-6"
                : "text-basic-8 hover:bg-basic-2",
              disabled && "cursor-not-allowed opacity-50",
            )}
          >
            {option === "all" ? t("allTime") : timeLabel(t, option)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ReviewTimeFilterMenu({
  initiated,
  completed,
  disabled,
  onInitiatedChange,
  onCompletedChange,
  triggerClassName,
}: {
  initiated: ReviewTimeRange;
  completed: ReviewTimeRange;
  disabled?: boolean;
  onInitiatedChange: (value: ReviewTimeRange) => void;
  onCompletedChange: (value: ReviewTimeRange) => void;
  triggerClassName?: string;
}) {
  const t = useTranslations("Tagging.Review") as (key: string) => string;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          className={cn("h-8 max-w-[220px] justify-start rounded-[6px] font-normal", triggerClassName)}
          title={reviewTimeSummary(t, initiated, completed)}
        >
          <ClockIcon className="size-[14px] shrink-0" />
          <span className="truncate">{reviewTimeSummary(t, initiated, completed)}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 p-2">
        <DropdownMenuLabel className="text-xs font-normal text-basic-5">
          {t("timeFilter")}
        </DropdownMenuLabel>
        <TimeRangeRow
          label={t("taggingInitiatedTime")}
          value={initiated}
          disabled={disabled}
          onChange={onInitiatedChange}
          t={t}
        />
        <DropdownMenuSeparator />
        <TimeRangeRow
          label={t("taggingCompletedTime")}
          value={completed}
          disabled={disabled}
          onChange={onCompletedChange}
          t={t}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ReviewSortMenu({
  sortField,
  sortOrder,
  disabled,
  onSortFieldChange,
  onSortOrderChange,
  triggerClassName,
}: {
  sortField: ReviewSortField;
  sortOrder: ReviewSortOrder;
  disabled?: boolean;
  onSortFieldChange: (value: ReviewSortField) => void;
  onSortOrderChange: (value: ReviewSortOrder) => void;
  triggerClassName?: string;
}) {
  const t = useTranslations("Tagging.Review") as (key: string) => string;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          className={cn("h-8 max-w-[200px] justify-start rounded-[6px] font-normal", triggerClassName)}
          title={reviewSortSummary(t, sortField, sortOrder)}
        >
          <ArrowDownUpIcon className="size-[14px] shrink-0" />
          <span className="truncate">{reviewSortSummary(t, sortField, sortOrder)}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52 p-1">
        <DropdownMenuLabel className="text-xs font-normal text-basic-5">
          {t("sortMethod")}
        </DropdownMenuLabel>
        {(
          [
            ["initiated", t("sortByInitiated")],
            ["completed", t("sortByCompleted")],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            disabled={disabled}
            onClick={() => onSortFieldChange(value)}
            className={cn(
              "flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-sm",
              sortField === value ? "bg-primary-1 text-primary-6" : "hover:bg-basic-2",
              disabled && "cursor-not-allowed opacity-50",
            )}
          >
            {label}
            {sortField === value ? <CheckIcon className="size-4" /> : <span className="size-4" />}
          </button>
        ))}
        <DropdownMenuSeparator />
        {(
          [
            ["asc", t("sortAsc")],
            ["desc", t("sortDesc")],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            disabled={disabled}
            onClick={() => onSortOrderChange(value)}
            className={cn(
              "flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-sm",
              sortOrder === value ? "bg-primary-1 text-primary-6" : "hover:bg-basic-2",
              disabled && "cursor-not-allowed opacity-50",
            )}
          >
            {label}
            {sortOrder === value ? <CheckIcon className="size-4" /> : <span className="size-4" />}
          </button>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
