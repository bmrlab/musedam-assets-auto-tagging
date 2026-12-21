"use client";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { MetadataPrediction, MetadataWriteSkipReason } from "@/lib/metadata/types";
import { cn } from "@/lib/utils";
import { CheckIcon, TablePropertiesIcon, XIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { ReviewConfidence } from "./components/ReviewConfidence";
import { ReviewEvidenceDetails } from "./components/ReviewEvidenceDetails";
import { ReviewEvidenceDropdown } from "./components/ReviewEvidenceDropdown";
import type { MetadataFieldStatus } from "./metadata-field-status";
import { ReviewQueueTimes } from "./ReviewTimeControls";
const skipReasonLabels: Record<MetadataWriteSkipReason | "unknown", string> = {
  FIELD_REMOVED: "The field was removed.",
  FIELD_DISABLED: "The field was disabled.",
  AI_NOT_AVAILABLE: "The field configuration does not allow AI to fill it.",
  OPTIONS_LIMIT_EXCEEDED: "The field has more options than AI filling supports.",
  FIELD_VERSION_CHANGED: "The field configuration changed after the AI suggestion was generated.",
  OPTION_UNAVAILABLE: "A suggested option was removed or became unavailable.",
  VALUE_EXISTS: "The field already had a value when MuseDAM tried to write.",
  EMPTY_VALUE: "The AI suggestion contained no value to write.",
  LOOKUP_LOCKED: "A linked data source controls the field value.",
  RULE_BLOCKED: "A metadata rule prevented this value from being written.",
  unknown: "Historical data. No reason recorded.",
};

export type MetadataSuggestion = {
  id: number;
  status: string;
  prediction: MetadataPrediction;
  available?: boolean;
  fieldStatus?: MetadataFieldStatus;
};
export function MetadataReviewSuggestions({
  rows,
  createdAt,
  endsAt,
  busy,
  excludedIds = [],
  onToggle,
}: {
  rows: MetadataSuggestion[];
  createdAt?: Date | string;
  endsAt?: Date | string | null;
  busy?: boolean;
  excludedIds?: number[];
  onToggle: (id: number) => void;
}) {
  const t = useTranslations("Tagging.Metadata");
  const tr = useTranslations("Tagging.Review");
  const sources = {
    basicInfo: "sourceBasicInfo",
    materializedPath: "sourceMaterializedPath",
    contentAnalysis: "sourceContentAnalysis",
  } as const;
  return (
    <section className="flex min-w-0 flex-1 flex-col gap-3 rounded-md bg-basic-1/80 p-4 dark:bg-basic-1 text-sm leading-[22px]">
      <div className="flex flex-wrap items-center gap-2">
        <TablePropertiesIcon className="size-4 shrink-0" aria-hidden="true" />
        <h3 className="font-medium">{t("aiTitle")}</h3>
        <span className="text-xs text-basic-5 dark:text-basic-6">{t("fillHint")}</span>
        {createdAt && (
          <ReviewQueueTimes createdAt={createdAt} endsAt={endsAt} className="ml-auto" />
        )}
      </div>
      {!rows.length && <p className="text-[13px] text-basic-5 dark:text-basic-6">{t("empty")}</p>}
      <TooltipProvider>
        <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
          {rows.map(({ id, status, prediction: item, available = true, fieldStatus }) => {
            const excluded = excludedIds.includes(id);
            const tone = excluded
              ? "border-dashed border-basic-4 bg-basic-2 text-basic-5 dark:text-basic-6"
              : item.score >= 80
                ? "border-primary-3 bg-primary-1 text-primary-6 dark:border-primary-8/60 dark:bg-primary-6/15 dark:text-primary-8"
                : item.score >= 70
                  ? "border-success-3 bg-success-1 text-success-7 dark:border-success-5/60 dark:bg-success-6/10 dark:text-success-5"
                  : "border-warning-3 bg-warning-1 text-warning-7 dark:border-warning-5/60 dark:bg-warning-6/10 dark:text-warning-5";
            const label = `${item.fieldName}：${item.checked === undefined ? item.labels.join("、") : t(item.checked ? "checked" : "unchecked")}`;
            return (
              <div
                key={id}
                className={cn(
                  "group flex min-w-0 flex-wrap items-center gap-2 rounded-md border p-3",
                  tone,
                  !available && !fieldStatus && status === "pending" && "opacity-50",
                )}
              >
                <span className="min-w-0 flex-1 basis-full sm:basis-auto [overflow-wrap:anywhere] text-[13px] leading-[22px]">
                  {label}
                </span>
                {fieldStatus && (
                  <span className="inline-flex shrink-0 rounded border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-medium text-red-600 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
                    {t(fieldStatus === "disabled" ? "fieldDisabled" : "fieldMissing")}
                  </span>
                )}
                {status === "approved" && item.reviewWriteSkipped && (
                  <WriteSkippedBadge reason={item.reviewWriteSkipReason} />
                )}
                <span
                  role="meter"
                  aria-label={t("confidence")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(item.score)}
                  className="ml-auto sm:ml-0 flex w-12 shrink-0 overflow-hidden rounded-full bg-current/20"
                >
                  <span
                    className="h-1 bg-current"
                    style={{ width: `${Math.max(0, Math.min(100, item.score))}%` }}
                  />
                </span>
                <ReviewConfidence score={item.score} />
                <ReviewEvidenceDropdown name={label}>
                  {item.sources.length ? (
                    item.sources.map((source, i) => (
                      <ReviewEvidenceDetails
                        key={i}
                        strategy={t(sources[source.source])}
                        evidence={source.evidence}
                      />
                    ))
                  ) : (
                    <ReviewEvidenceDetails />
                  )}
                  {!available && status === "pending" && <p>{t("unavailable")}</p>}
                </ReviewEvidenceDropdown>
                {status === "pending" ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8 sm:size-5 shrink-0 bg-transparent text-basic-5 hover:bg-transparent hover:text-current focus-visible:ring-2 focus-visible:ring-primary-6 dark:text-basic-6"
                        disabled={busy || (excluded && !available)}
                        aria-label={`${tr(excluded ? "tooltipAdd" : "tooltipRemove")} ${item.fieldName}`}
                        onClick={() => onToggle(id)}
                      >
                        {excluded ? <CheckIcon className="size-3" /> : <XIcon className="size-3" />}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{tr(excluded ? "tooltipAdd" : "tooltipRemove")}</TooltipContent>
                  </Tooltip>
                ) : (
                  <span className="text-xs text-basic-5 dark:text-basic-6">
                    {t(status === "approved" ? "approved" : "rejected")}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </TooltipProvider>
    </section>
  );
}

function WriteSkippedBadge({ reason }: { reason?: MetadataWriteSkipReason }) {
  const t = useTranslations("Tagging.Metadata");
  const key = reason && Object.hasOwn(skipReasonLabels, reason) ? reason : "unknown";
  const messageKey = `writeSkipReason.${key}` as const;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-help rounded border border-basic-4 px-2 py-0.5 text-xs text-basic-5 focus-visible:outline-2 focus-visible:outline-primary-6 dark:text-basic-6">
          {t("writeSkipped")}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-72">{t.has(messageKey) ? t(messageKey) : skipReasonLabels[key]}</TooltipContent>
    </Tooltip>
  );
}
