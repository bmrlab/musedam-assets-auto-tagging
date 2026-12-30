"use client";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { uploadS3ObjectFromBrowser } from "@/lib/s3-browser-upload";
import { cn } from "@/lib/utils";
import {
  AlertCircle,
  CheckCircle2,
  FileArchive,
  FileSpreadsheet,
  Loader2,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  downloadPersonImportTemplateAction,
  exportPersonsAction,
  importPersonsAction,
} from "./actions";
import type {
  PersonBatchFileResult,
  PersonBatchImportResult,
} from "./types";

type TopMode = "import" | "export";
type ImportSubMode = "zip" | "legacy";
type ExportFormat = "xlsx" | "csv";
type UpdateMode = "replace" | "append";
type MissingTagsChoice = "create" | "existing-only";

type PersonImportUploadResponse = {
  jobId: string;
  objectKey: string;
  uploadUrl: string;
  uploadAcl: "private" | "public-read";
  manifestObjectKey?: string;
  manifestUploadUrl?: string;
  expiresAt: number;
};

type PersonImportMissingPhoto = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  reference: string;
};

type PersonImportRowError = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  message: string;
};

type PersonImportSampleRow = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  personTypeName: string;
  action: "create" | "update" | "metadata_update";
  photoCount: number;
  tagCount: number;
  enabled: boolean;
  hasError: boolean;
  error?: string;
};

type PersonImportPrecheckResult = {
  jobId: string;
  totalRows: number;
  toCreate: number;
  toUpdate: number;
  metadataOnlyUpdates: number;
  missingPhotos: PersonImportMissingPhoto[];
  missingTags: string[];
  syncedTagsFromMuseDAM: boolean;
  forbiddenTypes: string[];
  rowErrors: PersonImportRowError[];
  sampleRows: PersonImportSampleRow[];
  canCommit: boolean;
};

type PersonImportFailureItem = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  filename?: string;
  reason: string;
};

type PersonImportJobStatusResponse = {
  jobId: string;
  queueItemId: number | null;
  status: "uploaded" | "prechecked" | "pending" | "processing" | "completed" | "failed";
  filename: string;
  createdAt: number;
  updatedAt: string | null;
  options: {
    updateMode: UpdateMode;
    createMissingTags: boolean;
  } | null;
  precheck: PersonImportPrecheckResult | null;
  progress: {
    totalRows: number;
    processedRows: number;
    createdCount: number;
    updatedCount: number;
    failedCount: number;
    failures: PersonImportFailureItem[];
    message?: string;
  } | null;
};

type TranslationFunction = (key: string, values?: Record<string, string | number>) => string;

type PersonBatchImportExportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result: PersonBatchImportResult) => void;
  onAsyncImportCompleted: () => void;
};

const ACTIVE_JOB_STORAGE_KEY = "person-library-active-import-job-id";
const POLL_INTERVAL_MS = 2000;

function downloadBase64File(file: PersonBatchFileResult) {
  const binary = atob(file.base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function isSpreadsheetFile(file: File) {
  const name = file.name.toLowerCase();
  return name.endsWith(".xlsx") || name.endsWith(".csv");
}

function isZipOrSpreadsheetFile(file: File) {
  const name = file.name.toLowerCase();
  return name.endsWith(".zip") || name.endsWith(".xlsx") || name.endsWith(".csv");
}

function rememberActiveJobId(jobId: string) {
  try {
    sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
  } catch {
  }
}

function readActiveJobId(): string | null {
  try {
    return sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    return null;
  }
}

function clearActiveJobId() {
  try {
    sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
  }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<{
  success: boolean;
  data?: T;
  message?: string;
}> {
  const response = await fetch(url, {
    cache: "no-store",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const payload = (await response.json().catch(() => null)) as {
    success?: boolean;
    data?: T;
    message?: string;
  } | null;

  if (!payload || typeof payload.success !== "boolean") {
    return {
      success: false,
      message: `Request failed (${response.status})`,
    };
  }
  return {
    success: payload.success,
    data: payload.data,
    message: payload.message,
  };
}

export default function PersonBatchImportExportDialog({
  open,
  onOpenChange,
  onImported,
  onAsyncImportCompleted,
}: PersonBatchImportExportDialogProps) {
  const t = useTranslations("Tagging.PersonLibrary.batchImportExport") as TranslationFunction;
  const tBatch = useTranslations("Tagging.BatchImportExport") as TranslationFunction;

  const [topMode, setTopMode] = useState<TopMode>("import");
  const [importSubMode, setImportSubMode] = useState<ImportSubMode>("zip");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("xlsx");

  const [primaryFile, setPrimaryFile] = useState<File | null>(null);
  const [manifestFile, setManifestFile] = useState<File | null>(null);
  const [updateMode, setUpdateMode] = useState<UpdateMode>("replace");
  const [createMissingTags, setCreateMissingTags] = useState(false);

  const [zipPhase, setZipPhase] = useState<
    "idle" | "uploading" | "prechecking" | "prechecked" | "committing" | "running" | "finished"
  >("idle");
  const [precheck, setPrecheck] = useState<PersonImportPrecheckResult | null>(null);
  const [jobStatus, setJobStatus] = useState<PersonImportJobStatusResponse | null>(null);
  const [zipError, setZipError] = useState<string | null>(null);

  const [legacyFile, setLegacyFile] = useState<File | null>(null);
  const [legacyUpdateMode, setLegacyUpdateMode] = useState<UpdateMode>("replace");
  const [legacyFailureResult, setLegacyFailureResult] = useState<PersonBatchImportResult | null>(
    null,
  );
  const [legacyMissingTagsResult, setLegacyMissingTagsResult] =
    useState<PersonBatchImportResult | null>(null);
  const [pendingMissingChoice, setPendingMissingChoice] = useState<MissingTagsChoice | null>(null);
  const [isTransitionPending, startTransition] = useTransition();

  const primaryInputRef = useRef<HTMLInputElement | null>(null);
  const manifestInputRef = useRef<HTMLInputElement | null>(null);
  const legacyInputRef = useRef<HTMLInputElement | null>(null);
  const notifiedCompletedJobRef = useRef<string | null>(null);
  const onAsyncCompletedRef = useRef(onAsyncImportCompleted);
  onAsyncCompletedRef.current = onAsyncImportCompleted;

  const isBusy =
    isTransitionPending ||
    zipPhase === "uploading" ||
    zipPhase === "prechecking" ||
    zipPhase === "committing";

  const resetZipState = useCallback(() => {
    setPrimaryFile(null);
    setManifestFile(null);
    setPrecheck(null);
    setJobStatus(null);
    setZipError(null);
    setCreateMissingTags(false);
    setUpdateMode("replace");
    setZipPhase("idle");
  }, []);

  const resetLegacyState = useCallback(() => {
    setLegacyFile(null);
    setLegacyFailureResult(null);
    setLegacyMissingTagsResult(null);
    setPendingMissingChoice(null);
    setLegacyUpdateMode("replace");
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    async function recoverActiveJob() {
      const savedJobId = readActiveJobId();
      let res = savedJobId
        ? await apiJson<PersonImportJobStatusResponse>(
            `/api/person-imports/${encodeURIComponent(savedJobId)}`,
          )
        : await apiJson<PersonImportJobStatusResponse | null>("/api/person-imports");

      if (!res.success && savedJobId) {
        clearActiveJobId();
        res = await apiJson<PersonImportJobStatusResponse | null>("/api/person-imports");
      }

      if (cancelled || !res.success || !res.data) return;

      const latest = res.data;
      if (latest.status === "pending" || latest.status === "processing") {
        rememberActiveJobId(latest.jobId);
        setTopMode("import");
        setImportSubMode("zip");
        setJobStatus(latest);
        setZipPhase("running");
      } else if (savedJobId && latest.jobId === savedJobId) {
        clearActiveJobId();
        setTopMode("import");
        setImportSubMode("zip");
        setJobStatus(latest);
        setZipPhase("finished");
        if (notifiedCompletedJobRef.current !== latest.jobId) {
          notifiedCompletedJobRef.current = latest.jobId;
          onAsyncCompletedRef.current();
        }
      }
    }

    void recoverActiveJob();
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open || zipPhase !== "running" || !jobStatus?.jobId) return;
    let disposed = false;
    const jobId = jobStatus.jobId;

    async function pollOnce() {
      const res = await apiJson<PersonImportJobStatusResponse>(
        `/api/person-imports/${encodeURIComponent(jobId)}`,
      );
      if (disposed || !res.success || !res.data) return;

      setJobStatus(res.data);
      if (res.data.status === "completed" || res.data.status === "failed") {
        clearActiveJobId();
        setZipPhase("finished");
        if (notifiedCompletedJobRef.current !== res.data.jobId) {
          notifiedCompletedJobRef.current = res.data.jobId;
          onAsyncCompletedRef.current();
        }
      }
    }

    const timer = window.setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [open, zipPhase, jobStatus?.jobId]);

  function handleDialogOpenChange(nextOpen: boolean) {
    if (isBusy) return;
    if (!nextOpen) {
      if (zipPhase !== "running") {
        resetZipState();
      }
      resetLegacyState();
    }
    onOpenChange(nextOpen);
  }

  function handleDownloadTemplate(format: ExportFormat) {
    startTransition(async () => {
      const result = await downloadPersonImportTemplateAction(format);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      downloadBase64File(result.data);
    });
  }

  function handleExport() {
    startTransition(async () => {
      const result = await exportPersonsAction(exportFormat);
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      downloadBase64File(result.data);
      toast.success(tBatch("exportDownloadStarted", { entity: t("entityName") }));
      handleDialogOpenChange(false);
    });
  }

  async function handleZipUploadAndPrecheck() {
    if (!primaryFile) {
      toast.error(t("zip.selectPackageFirst"));
      return;
    }

    setZipError(null);
    setZipPhase("uploading");

    try {
      const initRes = await apiJson<PersonImportUploadResponse>("/api/person-imports", {
        method: "POST",
        body: JSON.stringify({
          filename: primaryFile.name,
          size: primaryFile.size,
          ...(manifestFile
            ? {
                manifestFilename: manifestFile.name,
                manifestSize: manifestFile.size,
              }
            : {}),
        }),
      });

      if (!initRes.success || !initRes.data) {
        throw new Error(initRes.message || t("zip.uploadInitFailed"));
      }

      const uploadData = initRes.data;
      const primaryUploadRes = await uploadS3ObjectFromBrowser({
        uploadUrl: uploadData.uploadUrl,
        file: primaryFile,
        contentType: "application/octet-stream",
        acl: uploadData.uploadAcl,
      });

      if (!primaryUploadRes.ok) {
        throw new Error(t("zip.uploadFailed"));
      }

      if (manifestFile && uploadData.manifestUploadUrl) {
        const manifestUploadRes = await uploadS3ObjectFromBrowser({
          uploadUrl: uploadData.manifestUploadUrl,
          file: manifestFile,
          contentType: "application/octet-stream",
          acl: uploadData.uploadAcl,
        });
        if (!manifestUploadRes.ok) {
          throw new Error(t("zip.manifestUploadFailed"));
        }
      }

      setZipPhase("prechecking");
      const precheckRes = await apiJson<PersonImportPrecheckResult>(
        `/api/person-imports/${encodeURIComponent(uploadData.jobId)}/precheck`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );

      if (!precheckRes.success || !precheckRes.data) {
        throw new Error(precheckRes.message || t("zip.precheckFailed"));
      }

      setPrecheck(precheckRes.data);
      setCreateMissingTags(precheckRes.data.missingTags.length > 0);
      setZipPhase("prechecked");
    } catch (error) {
      const message = error instanceof Error ? error.message : t("zip.precheckFailed");
      setZipError(message);
      setZipPhase("idle");
      toast.error(message);
    }
  }

  async function handleZipCommit() {
    if (!precheck) return;
    setZipError(null);
    setZipPhase("committing");

    try {
      const commitRes = await apiJson<{
        jobId: string;
        queueItemId: number;
        status: PersonImportJobStatusResponse["status"];
      }>(`/api/person-imports/${encodeURIComponent(precheck.jobId)}/commit`, {
        method: "POST",
        body: JSON.stringify({
          updateMode,
          createMissingTags,
        }),
      });

      if (!commitRes.success || !commitRes.data) {
        throw new Error(commitRes.message || t("zip.commitFailed"));
      }

      rememberActiveJobId(commitRes.data.jobId);
      setJobStatus({
        jobId: commitRes.data.jobId,
        queueItemId: commitRes.data.queueItemId,
        status: commitRes.data.status,
        filename: primaryFile?.name ?? "",
        createdAt: Date.now(),
        updatedAt: null,
        options: { updateMode, createMissingTags },
        precheck,
        progress: {
          totalRows: precheck.totalRows,
          processedRows: 0,
          createdCount: 0,
          updatedCount: 0,
          failedCount: 0,
          failures: [],
        },
      });
      setZipPhase("running");
    } catch (error) {
      const message = error instanceof Error ? error.message : t("zip.commitFailed");
      setZipError(message);
      setZipPhase("prechecked");
      toast.error(message);
    }
  }

  function handleLegacyImport({
    shouldCreateMissingTags = false,
    shouldImportExistingTagsOnly = false,
  }: {
    shouldCreateMissingTags?: boolean;
    shouldImportExistingTagsOnly?: boolean;
  } = {}) {
    if (!legacyFile) {
      toast.error(tBatch("selectFileFirst"));
      return;
    }

    const formData = new FormData();
    formData.append("file", legacyFile);
    formData.append("updateMode", legacyUpdateMode);
    if (shouldCreateMissingTags) {
      formData.append("createMissingTags", "true");
      setPendingMissingChoice("create");
    }
    if (shouldImportExistingTagsOnly) {
      formData.append("importExistingTagsOnly", "true");
      setPendingMissingChoice("existing-only");
    }

    startTransition(async () => {
      const result = await importPersonsAction(formData);
      setPendingMissingChoice(null);
      if (shouldCreateMissingTags || shouldImportExistingTagsOnly) {
        setLegacyMissingTagsResult(null);
      }

      if (!result.success) {
        setLegacyFailureResult({
          createdPersons: [],
          personTypes: [],
          successCount: 0,
          failedCount: 1,
          skippedCount: 0,
          failures: [{ rowNumber: 1, name: null, message: result.message }],
        });
        return;
      }

      if (result.data.missingTagPaths?.length) {
        setLegacyMissingTagsResult(result.data);
        return;
      }

      onImported(result.data);

      if (result.data.failures.length > 0) {
        setLegacyFailureResult(result.data);
        toast.warning(
          tBatch("partialImportWarning", {
            success: result.data.successCount,
            failed: result.data.failures.length,
          }),
        );
        return;
      }

      toast.success(
        tBatch("importSuccess", {
          count: result.data.successCount,
          entity: t("entityNamePlural"),
        }),
      );
      handleDialogOpenChange(false);
    });
  }

  const progressData = jobStatus?.progress;
  const totalRows = progressData?.totalRows || precheck?.totalRows || 0;
  const processedRows = progressData?.processedRows || 0;
  const progressPercent =
    totalRows > 0 ? Math.min(100, Math.round((processedRows / totalRows) * 100)) : 0;

  const isWideView =
    topMode === "import" &&
    importSubMode === "zip" &&
    (zipPhase === "prechecked" || zipPhase === "committing" || zipPhase === "finished");

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className={cn(
          "flex max-h-[90vh] w-[580px] max-w-[calc(100%-2rem)] flex-col gap-5 overflow-hidden rounded-[16px] border p-5 transition-[width]",
          isWideView && "w-[780px]",
        )}
      >
        <DialogHeader className="gap-0 p-0">
          <DialogTitle className="text-[16px] leading-6 font-semibold text-basic-9">
            {tBatch("title")}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {tBatch("srDescription", { entity: t("entityName") })}
          </DialogDescription>
        </DialogHeader>

        {legacyMissingTagsResult?.missingTagPaths?.length ? (
          <>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
              <div className="text-sm font-medium text-basic-9">
                {tBatch("missingTagsConfirmTitle")}
              </div>
              <p className="text-xs text-basic-6">{tBatch("missingTagsConfirmDescription")}</p>
              <div className="max-h-[220px] overflow-y-auto rounded-[8px] bg-basic-1 px-4 py-3">
                <ul className="list-disc space-y-1.5 pl-4 text-sm text-basic-8">
                  {legacyMissingTagsResult.missingTagPaths.map((tagPath) => (
                    <li key={tagPath}>{tagPath}</li>
                  ))}
                </ul>
              </div>
            </div>
            <DialogFooter className="gap-2 p-0 sm:flex-wrap">
              <Button
                type="button"
                variant="outline"
                disabled={isTransitionPending}
                onClick={() => setLegacyMissingTagsResult(null)}
                className="h-8 rounded-[6px] px-3"
              >
                {tBatch("cancel")}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={isTransitionPending}
                onClick={() => handleLegacyImport({ shouldImportExistingTagsOnly: true })}
                className="h-8 rounded-[6px] px-3"
              >
                {isTransitionPending && pendingMissingChoice === "existing-only" ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : null}
                {tBatch("importExistingTagsOnly")}
              </Button>
              <Button
                type="button"
                disabled={isTransitionPending}
                onClick={() => handleLegacyImport({ shouldCreateMissingTags: true })}
                className="h-8 rounded-[6px] px-3"
              >
                {isTransitionPending && pendingMissingChoice === "create" ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : null}
                {tBatch("createTagsAndImport")}
              </Button>
            </DialogFooter>
          </>
        ) : legacyFailureResult?.failures.length ? (
          <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
              <div className="flex flex-col items-center justify-center rounded-[8px] bg-basic-1 px-4 py-6">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-amber-100 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400">
                  <AlertCircle className="h-5 w-5" />
                </div>
                <div className="mt-3 text-sm font-semibold text-basic-8">
                  {legacyFailureResult.successCount > 0
                    ? tBatch("partialImportFailedHint")
                    : tBatch("importFailedHint")}
                </div>
                <p className="mt-1 text-xs text-basic-5">
                  {legacyFailureResult.successCount > 0
                    ? tBatch("partialImportFailedDesc", {
                        success: legacyFailureResult.successCount,
                        failed: legacyFailureResult.failedCount,
                      })
                    : tBatch("importFailedDesc")}
                </p>
              </div>
              <div className="max-h-[200px] overflow-y-auto rounded-[8px] bg-basic-1 px-4 py-3">
                <ul className="list-disc space-y-1.5 pl-4 text-xs text-basic-8">
                  {legacyFailureResult.failures.map((failure, index) => (
                    <li key={`${failure.rowNumber}-${index}`}>
                      {tBatch("failureRow", {
                        row: failure.rowNumber,
                        name: failure.name
                          ? tBatch("failureRowName", { name: failure.name })
                          : "",
                        message: failure.message,
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
            <DialogFooter className="gap-2 p-0">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleDownloadTemplate("xlsx")}
                disabled={isTransitionPending}
                className="h-8 rounded-[6px] px-3"
              >
                {tBatch("downloadTemplate")}
              </Button>
              <Button
                type="button"
                onClick={() => {
                  setLegacyFailureResult(null);
                  setLegacyFile(null);
                }}
                className="h-8 rounded-[6px] px-3"
              >
                {tBatch("retryImport")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            {zipPhase === "idle" || topMode === "export" ? (
              <div className="grid w-full grid-cols-2 rounded-[8px] bg-basic-1 p-1">
                {(["import", "export"] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    disabled={isBusy}
                    onClick={() => setTopMode(item)}
                    className={cn(
                      "h-8 rounded-[6px] text-[14px] leading-[22px] font-semibold text-basic-8 transition-colors",
                      topMode === item
                        ? "bg-background shadow-[0_1px_5px_0_rgba(0,0,0,0.18)]"
                        : "bg-transparent",
                    )}
                  >
                    {item === "import" ? tBatch("tabImport") : tBatch("tabExport")}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto">
              {topMode === "export" ? (
                <div className="flex flex-col gap-4">
                  <p className="text-sm text-basic-8">{tBatch("exportFormatLabel")}</p>
                  <RadioGroup
                    value={exportFormat}
                    onValueChange={(value) => setExportFormat(value as ExportFormat)}
                    className="flex items-center gap-8 rounded-[8px] border border-basic-3 px-4 py-3"
                  >
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-basic-8">
                      <RadioGroupItem value="xlsx" className="size-4" />
                      {tBatch("formatExcel")}
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-basic-8">
                      <RadioGroupItem value="csv" className="size-4" />
                      {tBatch("formatCsv")}
                    </label>
                  </RadioGroup>
                  <p className="text-xs leading-5 text-basic-5">{t("exportHintWithExternalId")}</p>
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  {zipPhase === "idle" ? (
                    <div className="flex items-center gap-2 border-b border-basic-3 pb-2">
                      <button
                        type="button"
                        onClick={() => setImportSubMode("zip")}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-xs font-medium transition-colors",
                          importSubMode === "zip"
                            ? "bg-primary-1 text-primary-6"
                            : "text-basic-6 hover:bg-basic-1",
                        )}
                      >
                        <FileArchive className="size-3.5" />
                        {t("zip.tabTitle")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setImportSubMode("legacy")}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-[6px] px-3 py-1.5 text-xs font-medium transition-colors",
                          importSubMode === "legacy"
                            ? "bg-primary-1 text-primary-6"
                            : "text-basic-6 hover:bg-basic-1",
                        )}
                      >
                        <FileSpreadsheet className="size-3.5" />
                        {t("legacy.tabTitle")}
                      </button>
                    </div>
                  ) : null}

                  {importSubMode === "zip" ? (
                    zipPhase === "idle" || zipPhase === "uploading" || zipPhase === "prechecking" ? (
                      <div className="space-y-4">
                        <div className="rounded-[8px] border border-primary-3 bg-primary-1/40 px-3.5 py-2.5 text-xs leading-5 text-basic-8">
                          {t("zip.description")}
                        </div>

                        <input
                          ref={primaryInputRef}
                          type="file"
                          accept=".zip,.csv,.xlsx"
                          className="hidden"
                          onChange={(event) => {
                            const file = event.target.files?.[0] ?? null;
                            event.target.value = "";
                            if (!file) return;
                            if (!isZipOrSpreadsheetFile(file)) {
                              toast.error(t("zip.unsupportedFileType"));
                              return;
                            }
                            setPrimaryFile(file);
                            setZipError(null);
                          }}
                        />

                        <div
                          onDragOver={(event) => event.preventDefault()}
                          onDrop={(event) => {
                            event.preventDefault();
                            const file = event.dataTransfer.files?.[0] ?? null;
                            if (!file) return;
                            if (!isZipOrSpreadsheetFile(file)) {
                              toast.error(t("zip.unsupportedFileType"));
                              return;
                            }
                            setPrimaryFile(file);
                            setZipError(null);
                          }}
                          className="flex flex-col items-center justify-center rounded-[8px] border border-dashed border-basic-4 bg-basic-1/60 px-4 py-7 text-center transition-colors hover:border-primary-5"
                        >
                          <Upload className="size-7 text-primary-6" />
                          <p className="mt-3 text-sm font-medium text-basic-8">
                            {t("zip.dropzoneTitle")}
                          </p>
                          <p className="mt-1 text-xs text-basic-5">{t("zip.dropzoneHint")}</p>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => primaryInputRef.current?.click()}
                            className="mt-4 h-8 rounded-[6px] px-3 text-xs"
                          >
                            {t("zip.selectPackageButton")}
                          </Button>
                          {primaryFile ? (
                            <div className="mt-3 inline-flex items-center gap-2 rounded-[6px] border border-basic-3 bg-background px-3 py-1.5 text-xs text-basic-8">
                              <FileArchive className="size-3.5 text-primary-6" />
                              <span className="max-w-[300px] truncate">{primaryFile.name}</span>
                              <span className="text-basic-5">
                                ({(primaryFile.size / 1024 / 1024).toFixed(2)} MB)
                              </span>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setPrimaryFile(null)}
                                className="text-basic-5 hover:text-basic-8"
                              >
                                <X className="size-3.5" />
                              </button>
                            </div>
                          ) : null}
                        </div>

                        {primaryFile?.name.toLowerCase().endsWith(".zip") ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-basic-3 bg-basic-1/40 px-3.5 py-2.5">
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-basic-8">
                                {t("zip.optionalManifestLabel")}
                              </div>
                              <p className="text-[11px] text-basic-5">
                                {t("zip.optionalManifestHint")}
                              </p>
                            </div>
                            <input
                              ref={manifestInputRef}
                              type="file"
                              accept=".csv,.xlsx"
                              className="hidden"
                              onChange={(event) => {
                                const file = event.target.files?.[0] ?? null;
                                event.target.value = "";
                                if (!file) return;
                                if (!isSpreadsheetFile(file)) {
                                  toast.error(tBatch("unsupportedFileType"));
                                  return;
                                }
                                setManifestFile(file);
                              }}
                            />
                            {manifestFile ? (
                              <div className="inline-flex items-center gap-1.5 rounded-[6px] border border-basic-3 bg-background px-2.5 py-1 text-xs text-basic-8">
                                <span className="max-w-[180px] truncate">{manifestFile.name}</span>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setManifestFile(null)}
                                  className="text-basic-5 hover:text-basic-8"
                                >
                                  <X className="size-3.5" />
                                </button>
                              </div>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => manifestInputRef.current?.click()}
                                className="h-7 rounded-[6px] px-2.5 text-xs"
                              >
                                {t("zip.selectManifestButton")}
                              </Button>
                            )}
                          </div>
                        ) : null}

                        {zipError ? (
                          <div className="rounded-[8px] border border-danger-6/30 bg-danger-1/40 px-3.5 py-2.5 text-xs text-danger-6">
                            {zipError}
                          </div>
                        ) : null}

                        {zipPhase === "uploading" || zipPhase === "prechecking" ? (
                          <div className="flex items-center gap-2 rounded-[8px] border border-basic-3 bg-basic-1 px-3.5 py-2.5 text-xs text-basic-7">
                            <Loader2 className="size-4 animate-spin text-primary-6" />
                            <span>
                              {zipPhase === "uploading"
                                ? t("zip.stageUploading")
                                : t("zip.stagePrechecking")}
                            </span>
                          </div>
                        ) : null}

                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-basic-5">
                          <span>{t("zip.templateLabel")}</span>
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDownloadTemplate("xlsx")}
                              className="text-primary-6 hover:underline"
                            >
                              {t("zip.downloadXlsxTemplate")}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDownloadTemplate("csv")}
                              className="text-primary-6 hover:underline"
                            >
                              {t("zip.downloadCsvTemplate")}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : zipPhase === "prechecked" || zipPhase === "committing" ? (
                      precheck ? (
                        <div className="space-y-4">
                          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                            <div className="rounded-[8px] border border-basic-3 bg-basic-1/60 p-3">
                              <div className="text-xs text-basic-5">{t("zip.statTotal")}</div>
                              <div className="mt-1 text-lg font-semibold text-basic-9">
                                {precheck.totalRows}
                              </div>
                            </div>
                            <div className="rounded-[8px] border border-basic-3 bg-basic-1/60 p-3">
                              <div className="text-xs text-basic-5">{t("zip.statCreate")}</div>
                              <div className="mt-1 text-lg font-semibold text-primary-6">
                                {precheck.toCreate}
                              </div>
                            </div>
                            <div className="rounded-[8px] border border-basic-3 bg-basic-1/60 p-3">
                              <div className="text-xs text-basic-5">{t("zip.statUpdate")}</div>
                              <div className="mt-1 text-lg font-semibold text-emerald-600 dark:text-emerald-400">
                                {precheck.toUpdate}
                              </div>
                            </div>
                            <div className="rounded-[8px] border border-basic-3 bg-basic-1/60 p-3">
                              <div className="text-xs text-basic-5">
                                {t("zip.statMetadataOnly")}
                              </div>
                              <div className="mt-1 text-lg font-semibold text-basic-8">
                                {precheck.metadataOnlyUpdates}
                              </div>
                            </div>
                          </div>

                          {precheck.syncedTagsFromMuseDAM ? (
                            <div className="rounded-[8px] border border-primary-3 bg-primary-1/40 px-3.5 py-2 text-xs text-primary-6">
                              {t("zip.syncedTagsNotice")}
                            </div>
                          ) : null}

                          {precheck.forbiddenTypes.length > 0 ? (
                            <div className="space-y-1.5 rounded-[8px] border border-danger-6/30 bg-danger-1/40 p-3 text-xs text-danger-6">
                              <div className="font-medium">
                                {t("zip.forbiddenTypesTitle", {
                                  count: precheck.forbiddenTypes.length,
                                })}
                              </div>
                              <div>{precheck.forbiddenTypes.join(", ")}</div>
                            </div>
                          ) : null}

                          {precheck.missingPhotos.length > 0 ? (
                            <div className="space-y-1.5 rounded-[8px] border border-amber-500/30 bg-amber-50/70 p-3 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                              <div className="font-medium">
                                {t("zip.missingPhotosTitle", {
                                  count: precheck.missingPhotos.length,
                                })}
                              </div>
                              <ul className="max-h-[120px] list-disc space-y-1 overflow-y-auto pl-4">
                                {precheck.missingPhotos.slice(0, 50).map((item, index) => (
                                  <li key={`${item.rowNumber}-${index}`}>
                                    {t("zip.missingPhotoRow", {
                                      row: item.rowNumber,
                                      name: item.name || item.externalId || "-",
                                      reference: item.reference,
                                    })}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}

                          {precheck.missingTags.length > 0 ? (
                            <div className="space-y-2 rounded-[8px] border border-amber-500/30 bg-amber-50/70 p-3 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                              <div className="font-medium">
                                {t("zip.missingTagsTitle", { count: precheck.missingTags.length })}
                              </div>
                              <div className="max-h-[90px] overflow-y-auto font-mono text-[11px]">
                                {precheck.missingTags.slice(0, 50).join(" · ")}
                              </div>
                              <label className="flex cursor-pointer items-center gap-2 pt-1 text-basic-8">
                                <Checkbox
                                  checked={createMissingTags}
                                  onCheckedChange={(checked) =>
                                    setCreateMissingTags(Boolean(checked))
                                  }
                                  className="size-4"
                                />
                                <span className="text-xs font-medium">
                                  {t("zip.autoCreateMissingTags")}
                                </span>
                              </label>
                            </div>
                          ) : null}

                          {precheck.rowErrors.length > 0 ? (
                            <div className="space-y-1.5 rounded-[8px] border border-basic-3 bg-basic-1 p-3 text-xs">
                              <div className="font-medium text-basic-8">
                                {t("zip.rowErrorsTitle", { count: precheck.rowErrors.length })}
                              </div>
                              <ul className="max-h-[120px] list-disc space-y-1 overflow-y-auto pl-4 text-basic-7">
                                {precheck.rowErrors.slice(0, 50).map((err, index) => (
                                  <li key={`${err.rowNumber}-${index}`}>
                                    {t("zip.rowErrorItem", {
                                      row: err.rowNumber,
                                      name: err.name || err.externalId || "-",
                                      message: err.message,
                                    })}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}

                          {precheck.sampleRows.length > 0 ? (
                            <div className="space-y-1.5">
                              <div className="text-xs font-medium text-basic-6">
                                {t("zip.samplePreviewTitle", {
                                  count: precheck.sampleRows.length,
                                })}
                              </div>
                              <div className="max-h-[180px] overflow-auto rounded-[8px] border border-basic-3">
                                <table className="w-full text-left text-xs">
                                  <thead className="sticky top-0 border-b border-basic-3 bg-basic-1 text-basic-5">
                                    <tr>
                                      <th className="px-2.5 py-2 font-medium">#</th>
                                      <th className="px-2.5 py-2 font-medium">
                                        {t("columns.externalId")}
                                      </th>
                                      <th className="px-2.5 py-2 font-medium">
                                        {t("columns.name")}
                                      </th>
                                      <th className="px-2.5 py-2 font-medium">
                                        {t("columns.personTypeName")}
                                      </th>
                                      <th className="px-2.5 py-2 font-medium">
                                        {t("zip.sampleAction")}
                                      </th>
                                      <th className="px-2.5 py-2 font-medium">
                                        {t("zip.samplePhotos")}
                                      </th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-basic-3">
                                    {precheck.sampleRows.map((row) => (
                                      <tr
                                        key={row.rowNumber}
                                        className={cn(row.hasError && "bg-danger-1/30")}
                                      >
                                        <td className="px-2.5 py-1.5 text-basic-5">
                                          {row.rowNumber}
                                        </td>
                                        <td className="px-2.5 py-1.5 font-mono text-basic-7">
                                          {row.externalId || "-"}
                                        </td>
                                        <td className="px-2.5 py-1.5 font-medium text-basic-8">
                                          {row.name || "-"}
                                        </td>
                                        <td className="px-2.5 py-1.5 text-basic-7">
                                          {row.personTypeName || "-"}
                                        </td>
                                        <td className="px-2.5 py-1.5">
                                          <span
                                            className={cn(
                                              "inline-flex rounded-[4px] px-1.5 py-0.5 text-[11px]",
                                              row.action === "create"
                                                ? "bg-primary-1 text-primary-6"
                                                : "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300",
                                            )}
                                          >
                                            {row.action === "create"
                                              ? t("zip.actionCreate")
                                              : row.action === "metadata_update"
                                                ? t("zip.actionMetadataUpdate")
                                                : t("zip.actionUpdate")}
                                          </span>
                                        </td>
                                        <td className="px-2.5 py-1.5 text-basic-7">
                                          {row.photoCount}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          ) : null}

                          <div className="space-y-2 rounded-[8px] border border-basic-3 p-3.5">
                            <Label className="text-xs font-medium text-basic-8">
                              {t("updateStrategy.label")}
                            </Label>
                            <RadioGroup
                              value={updateMode}
                              onValueChange={(value) => setUpdateMode(value as UpdateMode)}
                              className="space-y-2"
                            >
                              <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                                <RadioGroupItem value="replace" className="mt-0.5" />
                                <div>
                                  <div className="font-medium text-basic-8">
                                    {t("updateStrategy.replaceTitle")}
                                  </div>
                                  <div className="text-basic-5">
                                    {t("updateStrategy.replaceDesc")}
                                  </div>
                                </div>
                              </label>
                              <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                                <RadioGroupItem value="append" className="mt-0.5" />
                                <div>
                                  <div className="font-medium text-basic-8">
                                    {t("updateStrategy.appendTitle")}
                                  </div>
                                  <div className="text-basic-5">
                                    {t("updateStrategy.appendDesc")}
                                  </div>
                                </div>
                              </label>
                            </RadioGroup>
                          </div>

                          {zipError ? (
                            <div className="rounded-[8px] border border-danger-6/30 bg-danger-1/40 px-3.5 py-2.5 text-xs text-danger-6">
                              {zipError}
                            </div>
                          ) : null}
                        </div>
                      ) : null
                    ) : zipPhase === "running" ? (
                      <div className="space-y-4 py-4">
                        <div className="flex flex-col items-center rounded-[8px] border border-basic-3 bg-basic-1/60 px-5 py-6 text-center">
                          <Loader2 className="size-8 animate-spin text-primary-6" />
                          <div className="mt-3 text-sm font-semibold text-basic-9">
                            {jobStatus?.status === "pending"
                              ? t("zip.stageQueued")
                              : t("zip.stageProcessing")}
                          </div>
                          <p className="mt-1 text-xs text-basic-5">{t("zip.backgroundHint")}</p>
                          <div className="mt-4 w-full max-w-[380px] space-y-2">
                            <Progress value={progressPercent} className="h-2" />
                            <div className="flex items-center justify-between text-xs text-basic-6">
                              <span>
                                {processedRows} / {totalRows}
                              </span>
                              <span>{progressPercent}%</span>
                            </div>
                          </div>
                          <div className="mt-4 flex items-center gap-4 text-xs text-basic-7">
                            <span>
                              {t("zip.statCreate")}: {progressData?.createdCount ?? 0}
                            </span>
                            <span>
                              {t("zip.statUpdate")}: {progressData?.updatedCount ?? 0}
                            </span>
                            <span className="text-danger-6">
                              {t("zip.statFailed")}: {progressData?.failedCount ?? 0}
                            </span>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-4">
                        <div className="flex flex-col items-center rounded-[8px] border border-basic-3 bg-basic-1/60 px-5 py-6 text-center">
                          {jobStatus?.status === "failed" ? (
                            <XCircle className="size-8 text-danger-6" />
                          ) : (progressData?.failedCount ?? 0) > 0 ? (
                            <AlertCircle className="size-8 text-amber-500" />
                          ) : (
                            <CheckCircle2 className="size-8 text-emerald-600 dark:text-emerald-400" />
                          )}
                          <div className="mt-3 text-sm font-semibold text-basic-9">
                            {jobStatus?.status === "failed"
                              ? t("zip.resultFailedTitle")
                              : (progressData?.failedCount ?? 0) > 0
                                ? t("zip.resultPartialTitle")
                                : t("zip.resultSuccessTitle")}
                          </div>
                          {progressData?.message ? (
                            <p className="mt-1 text-xs text-basic-6">{progressData.message}</p>
                          ) : null}
                          <div className="mt-3 flex flex-wrap items-center justify-center gap-4 text-xs text-basic-7">
                            <span>
                              {t("zip.statCreate")}:{" "}
                              <strong className="text-basic-9">
                                {progressData?.createdCount ?? 0}
                              </strong>
                            </span>
                            <span>
                              {t("zip.statUpdate")}:{" "}
                              <strong className="text-basic-9">
                                {progressData?.updatedCount ?? 0}
                              </strong>
                            </span>
                            <span>
                              {t("zip.statFailed")}:{" "}
                              <strong className="text-danger-6">
                                {progressData?.failedCount ?? 0}
                              </strong>
                            </span>
                          </div>
                        </div>

                        {progressData?.failures.length ? (
                          <div className="space-y-1.5">
                            <div className="text-xs font-medium text-basic-7">
                              {t("zip.failureDetailsTitle", {
                                count: progressData.failures.length,
                              })}
                            </div>
                            <div className="max-h-[240px] overflow-auto rounded-[8px] border border-basic-3">
                              <table className="w-full text-left text-xs">
                                <thead className="sticky top-0 border-b border-basic-3 bg-basic-1 text-basic-5">
                                  <tr>
                                    <th className="px-2.5 py-2 font-medium">#</th>
                                    <th className="px-2.5 py-2 font-medium">
                                      {t("columns.externalId")}
                                    </th>
                                    <th className="px-2.5 py-2 font-medium">
                                      {t("columns.name")}
                                    </th>
                                    <th className="px-2.5 py-2 font-medium">
                                      {t("zip.failureFileColumn")}
                                    </th>
                                    <th className="px-2.5 py-2 font-medium">
                                      {t("zip.failureReasonColumn")}
                                    </th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-basic-3">
                                  {progressData.failures.map((item, index) => (
                                    <tr key={`${item.rowNumber}-${index}`}>
                                      <td className="px-2.5 py-1.5 text-basic-5">
                                        {item.rowNumber}
                                      </td>
                                      <td className="px-2.5 py-1.5 font-mono text-basic-7">
                                        {item.externalId || "-"}
                                      </td>
                                      <td className="px-2.5 py-1.5 text-basic-8">
                                        {item.name || "-"}
                                      </td>
                                      <td className="px-2.5 py-1.5 font-mono text-basic-7">
                                        {item.filename || "-"}
                                      </td>
                                      <td className="px-2.5 py-1.5 text-danger-6">{item.reason}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )
                  ) : (
                    <div className="space-y-4">
                      <input
                        ref={legacyInputRef}
                        type="file"
                        accept=".xlsx,.csv"
                        className="hidden"
                        onChange={(event) => {
                          const file = event.target.files?.[0] ?? null;
                          event.target.value = "";
                          if (!file) return;
                          if (!isSpreadsheetFile(file)) {
                            toast.error(tBatch("unsupportedFileType"));
                            return;
                          }
                          setLegacyFile(file);
                        }}
                      />

                      <div
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => {
                          event.preventDefault();
                          const file = event.dataTransfer.files?.[0] ?? null;
                          if (!file) return;
                          if (!isSpreadsheetFile(file)) {
                            toast.error(tBatch("unsupportedFileType"));
                            return;
                          }
                          setLegacyFile(file);
                        }}
                        className="flex flex-col items-center justify-center rounded-[8px] border border-dashed border-basic-4 bg-basic-1/60 px-4 py-7 text-center transition-colors hover:border-primary-5"
                      >
                        <FileSpreadsheet className="size-7 text-primary-6" />
                        <p className="mt-3 text-sm font-medium text-basic-8">
                          {tBatch("uploadHintLine1")}
                        </p>
                        <p className="mt-1 text-xs text-basic-5">{t("legacy.uploadHint")}</p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isTransitionPending}
                          onClick={() => legacyInputRef.current?.click()}
                          className="mt-4 h-8 rounded-[6px] px-3 text-xs"
                        >
                          {tBatch("selectFile")}
                        </Button>
                        {legacyFile ? (
                          <div className="mt-3 inline-flex items-center gap-2 rounded-[6px] border border-basic-3 bg-background px-3 py-1.5 text-xs text-basic-8">
                            <span className="max-w-[300px] truncate">{legacyFile.name}</span>
                            <button
                              type="button"
                              disabled={isTransitionPending}
                              onClick={() => setLegacyFile(null)}
                              className="text-basic-5 hover:text-basic-8"
                            >
                              <X className="size-3.5" />
                            </button>
                          </div>
                        ) : null}
                      </div>

                      <div className="space-y-2 rounded-[8px] border border-basic-3 p-3.5">
                        <Label className="text-xs font-medium text-basic-8">
                          {t("updateStrategy.label")}
                        </Label>
                        <RadioGroup
                          value={legacyUpdateMode}
                          onValueChange={(value) => setLegacyUpdateMode(value as UpdateMode)}
                          className="space-y-2"
                        >
                          <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                            <RadioGroupItem value="replace" className="mt-0.5" />
                            <div>
                              <div className="font-medium text-basic-8">
                                {t("updateStrategy.replaceTitle")}
                              </div>
                              <div className="text-basic-5">{t("updateStrategy.replaceDesc")}</div>
                            </div>
                          </label>
                          <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                            <RadioGroupItem value="append" className="mt-0.5" />
                            <div>
                              <div className="font-medium text-basic-8">
                                {t("updateStrategy.appendTitle")}
                              </div>
                              <div className="text-basic-5">{t("updateStrategy.appendDesc")}</div>
                            </div>
                          </label>
                        </RadioGroup>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-basic-5">
                        <span>{t("zip.templateLabel")}</span>
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            disabled={isTransitionPending}
                            onClick={() => handleDownloadTemplate("xlsx")}
                            className="text-primary-6 hover:underline"
                          >
                            {t("zip.downloadXlsxTemplate")}
                          </button>
                          <button
                            type="button"
                            disabled={isTransitionPending}
                            onClick={() => handleDownloadTemplate("csv")}
                            className="text-primary-6 hover:underline"
                          >
                            {t("zip.downloadCsvTemplate")}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <DialogFooter className="gap-2 p-0">
              {topMode === "export" ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleDialogOpenChange(false)}
                    disabled={isTransitionPending}
                    className="h-8 rounded-[6px] px-3"
                  >
                    {tBatch("cancel")}
                  </Button>
                  <Button
                    type="button"
                    onClick={handleExport}
                    disabled={isTransitionPending}
                    className="h-8 rounded-[6px] px-4"
                  >
                    {isTransitionPending ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : null}
                    {tBatch("confirm")}
                  </Button>
                </>
              ) : importSubMode === "zip" ? (
                zipPhase === "prechecked" || zipPhase === "committing" ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={zipPhase === "committing"}
                      onClick={() => {
                        setPrecheck(null);
                        setZipPhase("idle");
                      }}
                      className="h-8 rounded-[6px] px-3"
                    >
                      {tBatch("backToEdit")}
                    </Button>
                    <Button
                      type="button"
                      disabled={
                        zipPhase === "committing" ||
                        !precheck?.canCommit ||
                        Boolean(precheck?.missingTags.length && !createMissingTags)
                      }
                      onClick={() => void handleZipCommit()}
                      className="h-8 rounded-[6px] px-4"
                    >
                      {zipPhase === "committing" ? (
                        <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                      ) : null}
                      {t("zip.startImportButton")}
                    </Button>
                  </>
                ) : zipPhase === "running" ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleDialogOpenChange(false)}
                    className="h-8 rounded-[6px] px-4"
                  >
                    {t("zip.closeInBackground")}
                  </Button>
                ) : zipPhase === "finished" ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={resetZipState}
                      className="h-8 rounded-[6px] px-3"
                    >
                      {t("zip.importAnother")}
                    </Button>
                    <Button
                      type="button"
                      onClick={() => {
                        resetZipState();
                        onOpenChange(false);
                      }}
                      className="h-8 rounded-[6px] px-4"
                    >
                      {t("zip.doneButton")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => handleDialogOpenChange(false)}
                      className="h-8 rounded-[6px] px-3"
                    >
                      {tBatch("cancel")}
                    </Button>
                    <Button
                      type="button"
                      disabled={isBusy || !primaryFile}
                      onClick={() => void handleZipUploadAndPrecheck()}
                      className="h-8 rounded-[6px] px-4"
                    >
                      {zipPhase === "uploading" || zipPhase === "prechecking" ? (
                        <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                      ) : null}
                      {t("zip.uploadAndPrecheckButton")}
                    </Button>
                  </>
                )
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isTransitionPending}
                    onClick={() => handleDialogOpenChange(false)}
                    className="h-8 rounded-[6px] px-3"
                  >
                    {tBatch("cancel")}
                  </Button>
                  <Button
                    type="button"
                    disabled={isTransitionPending || !legacyFile}
                    onClick={() => handleLegacyImport()}
                    className="h-8 rounded-[6px] px-4"
                  >
                    {isTransitionPending ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : null}
                    {tBatch("confirm")}
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
