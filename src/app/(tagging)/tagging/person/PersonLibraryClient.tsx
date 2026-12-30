"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import FeatureThresholdSetting from "../components/FeatureThresholdSetting";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  Check,
  CheckCircle2,
  Clock3,
  FolderTree,
  LoaderCircle,
  Lock,
  MoreHorizontal,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { MAX_PREVIEW_IMAGE_NUM } from "../brand/BrandLibraryClient";
import {
  libraryTableClassName,
  libraryTableScrollClassName,
  stickyCheckboxCellClassName,
  stickyCheckboxHeaderClassName,
  stickyNameCellClassName,
  stickyNameHeaderClassName,
  useHorizontalScrolled,
} from "../components/library-table";
import FeatureRetryActions from "../components/FeatureRetryActions";
import LibraryPagination from "../components/LibraryPagination";
import {
  linkedTagsColumnCellClassName,
  linkedTagsColumnHeaderClassName,
} from "../components/linked-tags-column";
import LinkedTagsOverflow from "../components/LinkedTagsOverflow";
import { PROCESS_STATE_BADGE_CLASS_NAMES } from "../components/process-state-badge-classes";
import TruncatedDescription from "../components/TruncatedDescription";
import { useLibraryList } from "../components/useLibraryList";
import {
  deleteAssetPersonAction,
  deleteAssetPersonsAction,
  fetchPersonsPageAction,
  pollPersonsAction,
  refreshPersonLibraryMetadataAction,
  retryAllFailedAssetPersonProcessingAction,
  retryAssetPersonProcessingAction,
  setAssetPersonEnabledAction,
  setAssetPersonsEnabledAction,
} from "./actions";
import PersonBatchImportExportDialog from "./PersonBatchImportExportDialog";
import PersonDialog from "./PersonDialog";
import PersonImageHoverCard from "./PersonImageHoverCard";
import PersonSubGalleryRulesDialog from "./PersonSubGalleryRulesDialog";
import PersonTypePermissionsDialog from "./PersonTypePermissionsDialog";
import SignedPersonImage from "./SignedPersonImage";
import {
  PersonBatchImportResult,
  PersonItem,
  PersonLibraryInitialData,
  PersonTypeVisibilityScope,
} from "./types";

type TranslationFunction = (key: string, values?: Record<string, string | number>) => string;

type ParsedProcessingError = {
  code: string;
  identifier?: string;
  actualFaceCount?: number;
};

function parseProcessingError(error: string): ParsedProcessingError {
  try {
    const parsed = JSON.parse(error) as unknown;
    if (parsed && typeof parsed === "object" && "code" in parsed) {
      const details = parsed as {
        code?: unknown;
        identifier?: unknown;
        actualFaceCount?: unknown;
        count?: unknown;
      };

      if (typeof details.code === "string") {
        const actualFaceCount =
          typeof details.actualFaceCount === "number"
            ? details.actualFaceCount
            : typeof details.count === "number"
              ? details.count
              : undefined;

        return {
          code: details.code,
          ...(typeof details.identifier === "string" ? { identifier: details.identifier } : {}),
          ...(typeof actualFaceCount === "number" && Number.isFinite(actualFaceCount)
            ? { actualFaceCount }
            : {}),
        };
      }
    }
  } catch {
  }

  return { code: error };
}

function formatDate(date: Date | string, locale: string) {
  return new Intl.DateTimeFormat(locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(date));
}

function getPersonStatusMeta(status: PersonItem["status"], t: TranslationFunction) {
  switch (status) {
    case "completed":
      return {
        label: t("statusCompleted"),
        icon: CheckCircle2,
        className: PROCESS_STATE_BADGE_CLASS_NAMES.completed,
      };
    case "processing":
      return {
        label: t("statusProcessing"),
        icon: LoaderCircle,
        className: PROCESS_STATE_BADGE_CLASS_NAMES.processing,
      };
    case "failed":
      return {
        label: t("statusFailed"),
        icon: XCircle,
        className: PROCESS_STATE_BADGE_CLASS_NAMES.failed,
      };
    default:
      return {
        label: t("statusPending"),
        icon: Clock3,
        className: "border-basic-4 bg-basic-1 text-basic-5",
      };
  }
}

function PersonImagesCell({ person, t }: { person: PersonItem; t: TranslationFunction }) {
  const previewImages = person.images.slice(0, MAX_PREVIEW_IMAGE_NUM);

  if (person.images.length === 0) {
    return <span className="text-[14px] text-basic-5">-</span>;
  }

  return (
    <div className="flex items-center gap-3">
      <div className="flex items-center">
        {previewImages.map((image, index) => (
          <PersonImageHoverCard
            key={image.id}
            image={image}
            alt={t("imageAltIndex", { name: person.name, index: index + 1 })}
          >
            <button
              type="button"
              className="relative -ml-2 first:ml-0 h-[22px] w-[22px] overflow-hidden rounded-[4px] border border-background bg-basic-2 shadow-sm"
              style={{ zIndex: previewImages.length - index }}
              aria-label={t("previewImage", { name: person.name, index: index + 1 })}
            >
              <SignedPersonImage
                imageId={image.id}
                signedUrl={image.signedUrl}
                signedUrlExpiresAt={image.signedUrlExpiresAt}
                thumbnailUrl={image.thumbnailUrl}
                alt={t("imageAltIndex", { name: person.name, index: index + 1 })}
                className="h-full w-full object-cover"
              />
            </button>
          </PersonImageHoverCard>
        ))}
      </div>
      <span className="text-[14px] text-basic-5">
        {t("imageCount", { count: person.images.length })}
      </span>
    </div>
  );
}

export default function PersonLibraryClient({
  initialData,
  debugPageEnabled,
}: {
  initialData: PersonLibraryInitialData;
  debugPageEnabled: boolean;
}) {
  const locale = useLocale();
  const t = useTranslations("Tagging.PersonLibrary") as TranslationFunction;
  const tReview = useTranslations("Tagging.Review") as TranslationFunction;
  const isChineseLocale = locale === "zh-CN" || locale === "zh-TW";
  const [personTypes, setPersonTypes] = useState(initialData.personTypes);
  const [tags, setTags] = useState(initialData.tags);
  const [isAdmin, setIsAdmin] = useState(initialData.isAdmin);
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [typeFilter, setTypeFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [enabledFilter, setEnabledFilter] = useState("all");
  const [sortOrder, setSortOrder] = useState<"newest" | "oldest" | "name-asc" | "name-desc">(
    "newest",
  );
  const [pageSize, setPageSize] = useState(40);
  const [pageInput, setPageInput] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<"create" | "edit">("create");
  const [activePerson, setActivePerson] = useState<PersonItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PersonItem | null>(null);
  const [disableTarget, setDisableTarget] = useState<PersonItem | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [batchEnableOpen, setBatchEnableOpen] = useState(false);
  const [batchDisableOpen, setBatchDisableOpen] = useState(false);
  const [batchImportExportOpen, setBatchImportExportOpen] = useState(false);
  const [permissionsDialogOpen, setPermissionsDialogOpen] = useState(false);
  const [subGalleryDialogOpen, setSubGalleryDialogOpen] = useState(false);
  const [pendingPersonIds, setPendingPersonIds] = useState<string[]>([]);
  const [isPending, startTransition] = useTransition();
  const { scrolledX, onScroll: onTableScroll } = useHorizontalScrolled();
  const {
    items: persons,
    setItems: setPersons,
    total: totalPersons,
    usedTypeIds: usedPersonTypeIds,
    page: currentPage,
    setPage: setCurrentPage,
    totalPages,
    loading: listLoading,
    debouncedSearch,
    reload: reloadList,
    reloadFirstPage: reloadListFirstPage,
  } = useLibraryList({
    initialList: initialData.list,
    filters: { pageSize, search, typeFilter, statusFilter, enabledFilter, sortOrder },
    fetchPage: fetchPersonsPageAction,
  });

  useEffect(() => {
    if (typeFilter !== "all" && !personTypes.some((type) => String(type.id) === typeFilter)) {
      setTypeFilter("all");
    }
  }, [personTypes, typeFilter]);

  const canManageAnyGroup = useMemo(
    () => isAdmin || personTypes.some((type) => type.canManage),
    [isAdmin, personTypes],
  );

  const personTypeById = useMemo(
    () => new Map(personTypes.map((type) => [type.id, type])),
    [personTypes],
  );

  const safeCurrentPage = Math.min(currentPage, totalPages);
  const currentPagePersons = persons;
  const manageablePageIds = currentPagePersons
    .filter((person) => person.canManage)
    .map((person) => person.id);
  const selectedOnPage = manageablePageIds.filter((id) => selectedIds.includes(id));
  const allSelectedOnPage =
    manageablePageIds.length > 0 && selectedOnPage.length === manageablePageIds.length;
  const someSelectedOnPage = selectedOnPage.length > 0 && !allSelectedOnPage;
  const hasSelection = selectedIds.length > 0;

  const pendingIdsKey = useMemo(
    () =>
      persons
        .filter((person) => person.status === "processing" || person.status === "pending")
        .map((person) => person.id)
        .join(","),
    [persons],
  );

  useEffect(() => {
    if (!pendingIdsKey) {
      return;
    }

    const pendingIds = pendingIdsKey.split(",");
    let disposed = false;

    async function poll() {
      const result = await pollPersonsAction(pendingIds);
      if (!result.success || disposed) {
        return;
      }

      const updatedById = new Map(result.data.persons.map((item) => [item.id, item]));
      setPersons((current) => current.map((person) => updatedById.get(person.id) ?? person));
    }

    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 3000);

    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [pendingIdsKey, setPersons]);

  function getProcessingErrorMessage(error: string | null) {
    if (!error) {
      return null;
    }

    const parsedError = parseProcessingError(error);

    switch (parsedError.code) {
      case "person_not_found":
        return t("processingErrors.personNotFound");
      case "no_reference_images":
        return t("processingErrors.noReferenceImages");
      case "face_count_not_one":
        return t("processingErrors.faceCountNotOne", {
          identifier: parsedError.identifier ?? "image",
          count: parsedError.actualFaceCount ?? 0,
        });
      case "face_detection_failed":
        return t("processingErrors.faceDetectionFailed");
      case "generate_embedding_failed":
        return t("processingErrors.generateEmbeddingFailed");
      case "vector_store_sync_failed":
        return t("processingErrors.vectorStoreSyncFailed");
      case "unknown":
        return t("processingErrors.unknown");
      default:
        return error;
    }
  }

  function updatePersonInList(nextPerson: PersonItem) {
    setPersons((current) => {
      const existing = current.some((person) => person.id === nextPerson.id);
      if (!existing) {
        return [nextPerson, ...current];
      }

      return current.map((person) => (person.id === nextPerson.id ? nextPerson : person));
    });
  }

  function handleDialogSaved(person: PersonItem) {
    if (dialogMode === "create") {
      reloadListFirstPage();
    } else {
      updatePersonInList(person);
      reloadList();
    }
    setDialogOpen(false);
    setActivePerson(null);
  }

  function handleBatchImported(result: PersonBatchImportResult) {
    if (result.createdPersons.length > 0) {
      reloadListFirstPage();
    }
    setPersonTypes(result.personTypes);
    if (result.tagTree) {
      setTags(result.tagTree);
    }
  }

  const handleAsyncImportCompleted = useCallback(() => {
    reloadListFirstPage();
    void refreshPersonLibraryMetadataAction().then((result) => {
      if (!result.success) return;
      setPersonTypes(result.data.personTypes);
      setTags(result.data.tags);
      setIsAdmin(result.data.isAdmin);
    });
  }, [reloadListFirstPage]);

  function handlePermissionsUpdated(
    typeId: string,
    visibilityScope: PersonTypeVisibilityScope,
    permissionCount: number,
  ) {
    setPersonTypes((current) =>
      current.map((type) =>
        type.id === typeId ? { ...type, visibilityScope, permissionCount } : type,
      ),
    );
  }

  function handleOpenCreate() {
    setDialogMode("create");
    setActivePerson(null);
    setDialogOpen(true);
  }

  function handleOpenEdit(person: PersonItem) {
    setDialogMode("edit");
    setActivePerson(person);
    setDialogOpen(true);
  }

  function markPersonPending(personId: string, pending: boolean) {
    setPendingPersonIds((current) => {
      if (pending) {
        if (current.includes(personId)) {
          return current;
        }
        return [...current, personId];
      }

      return current.filter((id) => id !== personId);
    });
  }

  function handleToggleEnabled(person: PersonItem, enabled: boolean) {
    markPersonPending(person.id, true);

    startTransition(async () => {
      const result = await setAssetPersonEnabledAction(person.id, enabled);
      markPersonPending(person.id, false);

      if (!result.success) {
        toast.error(result.message);
        return;
      }

      updatePersonInList(result.data.person);
      reloadList();
      toast.success(enabled ? t("enabledSuccess") : t("disabledSuccess"));
    });
  }

  function handleConfirmDisablePerson() {
    if (!disableTarget) {
      return;
    }

    handleToggleEnabled(disableTarget, false);
    setDisableTarget(null);
  }

  function handleDeletePerson() {
    if (!deleteTarget) {
      return;
    }

    markPersonPending(deleteTarget.id, true);

    startTransition(async () => {
      const result = await deleteAssetPersonAction(deleteTarget.id);
      markPersonPending(deleteTarget.id, false);

      if (!result.success) {
        toast.error(result.message);
        return;
      }

      setPersons((current) => current.filter((person) => person.id !== deleteTarget.id));
      reloadList();
      setSelectedIds((current) => current.filter((id) => id !== deleteTarget.id));
      setDeleteTarget(null);
      toast.success(t("deletedSuccess"));
    });
  }

  function handleRetryAllFailedProcessing() {
    startTransition(async () => {
      try {
        const result = await retryAllFailedAssetPersonProcessingAction();
        if (!result.success) {
          toast.error(result.message);
          return;
        }
        toast.success(t("retryStarted"));
      } catch {
        toast.error(t("retryFailed"));
      } finally {
        reloadList();
      }
    });
  }

  function handleRetryProcessing(person: PersonItem) {
    markPersonPending(person.id, true);

    startTransition(async () => {
      const result = await retryAssetPersonProcessingAction(person.id);
      markPersonPending(person.id, false);

      if (!result.success) {
        toast.error(result.message);
        return;
      }

      updatePersonInList(result.data.person);
      toast.success(t("retryStarted"));
    });
  }

  function handleTypeRenamed(typeId: string, name: string) {
    setPersons((current) =>
      current.map((person) =>
        person.personTypeId === typeId ? { ...person, personTypeName: name } : person,
      ),
    );
  }

  function handleTypeDeleted() {
    reloadList();
  }

  function handleSelectAllOnPage(checked: boolean) {
    if (checked) {
      setSelectedIds((current) => Array.from(new Set([...current, ...manageablePageIds])));
      return;
    }

    setSelectedIds((current) => current.filter((id) => !manageablePageIds.includes(id)));
  }

  function handleBatchSetEnabled(enabled: boolean) {
    if (selectedIds.length === 0) {
      return;
    }

    const targetIds = [...selectedIds];
    targetIds.forEach((id) => markPersonPending(id, true));

    startTransition(async () => {
      const result = await setAssetPersonsEnabledAction(targetIds, enabled);
      targetIds.forEach((id) => markPersonPending(id, false));

      const updatedPersons = result.success ? result.data.persons : [];
      if (updatedPersons.length > 0) {
        const updatedById = new Map(updatedPersons.map((person) => [person.id, person]));
        setPersons((current) => current.map((person) => updatedById.get(person.id) ?? person));
        setSelectedIds((current) => current.filter((id) => !updatedById.has(id)));
        reloadList();
      }

      const failedCount = targetIds.length - updatedPersons.length;
      if (failedCount === 0) {
        toast.success(enabled ? t("batchEnabledSuccess") : t("batchDisabledSuccess"));
        return;
      }

      if (updatedPersons.length > 0) {
        toast.warning(
          t("batchPartialSuccess", { success: updatedPersons.length, failed: failedCount }),
        );
        return;
      }

      toast.error(enabled ? t("batchEnableFailed") : t("batchDisableFailed"));
    });
  }

  function handleBatchDisableSelected() {
    if (selectedIds.length === 0) {
      setBatchDisableOpen(false);
      return;
    }

    handleBatchSetEnabled(false);
    setBatchDisableOpen(false);
  }

  function handleBatchEnableSelected() {
    if (selectedIds.length === 0) {
      setBatchEnableOpen(false);
      return;
    }

    handleBatchSetEnabled(true);
    setBatchEnableOpen(false);
  }

  function handleBatchDeleteSelected() {
    if (selectedIds.length === 0) {
      setBatchDeleteOpen(false);
      return;
    }

    const targetIds = [...selectedIds];
    targetIds.forEach((id) => markPersonPending(id, true));

    startTransition(async () => {
      const result = await deleteAssetPersonsAction(targetIds);
      targetIds.forEach((id) => markPersonPending(id, false));

      const successIds = result.success ? result.data.deletedIds : [];
      if (successIds.length > 0) {
        const successIdSet = new Set(successIds);
        setPersons((current) => current.filter((person) => !successIdSet.has(person.id)));
        setSelectedIds((current) => current.filter((id) => !successIdSet.has(id)));
        reloadList();
      }

      const failedCount = targetIds.length - successIds.length;
      if (failedCount === 0) {
        toast.success(t("batchDeletedSuccess"));
      } else if (successIds.length > 0) {
        toast.warning(
          t("batchPartialSuccess", { success: successIds.length, failed: failedCount }),
        );
      } else {
        toast.error(t("batchDeleteFailed"));
      }

      setBatchDeleteOpen(false);
    });
  }

  function handlePageJump() {
    const nextPage = Number(pageInput);
    if (!Number.isInteger(nextPage) || nextPage < 1 || nextPage > totalPages) {
      return;
    }

    setCurrentPage(nextPage);
    setPageInput("");
  }

  const hasActiveFilters =
    Boolean(debouncedSearch) ||
    typeFilter !== "all" ||
    statusFilter !== "all" ||
    enabledFilter !== "all";
  const emptyText = hasActiveFilters ? t("filteredEmpty") : t("empty");
  const isLibraryCompletelyEmpty = totalPersons === 0 && !hasActiveFilters;

  return (
    <>
      <div data-fill-viewport className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div>
            <h2 className="text-xl font-semibold">{t("title")}</h2>
            <p className="mt-1 text-sm leading-5 text-basic-5">{t("description")}</p>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:flex-row xl:w-auto">
            <FeatureThresholdSetting type="person" />

            {canManageAnyGroup ? (
              <Button
                type="button"
                variant="outline"
                className="h-8 gap-1.5 rounded-[6px] border border-basic-4 bg-background px-3 py-1 text-[13px] font-normal text-basic-8"
                onClick={() => setPermissionsDialogOpen(true)}
              >
                <ShieldCheck className="size-3.5 text-basic-6" />
                {t("permissions.triggerButton")}
              </Button>
            ) : null}

            <Button
              type="button"
              variant="outline"
              className="h-8 gap-1.5 rounded-[6px] border border-basic-4 bg-background px-3 py-1 text-[13px] font-normal text-basic-8"
              onClick={() => setSubGalleryDialogOpen(true)}
            >
              <FolderTree className="size-3.5 text-basic-6" />
              {t("subGallery.triggerButton")}
            </Button>

            <div className="relative w-[240px]">
              <Image
                src="/Icon/Search.svg"
                alt=""
                width={14}
                height={14}
                className="pointer-events-none absolute top-1/2 left-[10px] -translate-y-1/2"
              />
              <Input
                className="h-8 w-[240px] rounded-[6px] border border-basic-4 bg-background px-[10px] py-1 pl-[32px] text-[14px] leading-[22px] font-normal text-basic-8 placeholder:text-[14px] placeholder:leading-[22px] placeholder:font-normal placeholder:text-basic-5/80"
                placeholder={t("searchPlaceholder")}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>

            <Button
              type="button"
              variant="outline"
              className="h-8 gap-1 rounded-[6px] border border-basic-4 bg-background px-3 py-1 text-[14px] leading-[22px] font-normal text-basic-8"
              onClick={() => setBatchImportExportOpen(true)}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                className="size-[14px] shrink-0"
                aria-hidden
              >
                <path
                  d="M2.21875 8.78638C2.28738 8.78652 2.34375 8.84272 2.34375 8.91138V11.3176H11.6562V8.91138C11.6562 8.84263 11.7125 8.78638 11.7812 8.78638H12.7188C12.7874 8.78652 12.8438 8.84272 12.8438 8.91138V12.0051C12.8437 12.2816 12.6202 12.505 12.3438 12.5051H1.65625C1.3797 12.5051 1.15627 12.2817 1.15625 12.0051V8.91138C1.15625 8.84263 1.2125 8.78638 1.28125 8.78638H2.21875ZM7.05469 1.51685C7.07164 1.52515 7.087 1.53714 7.09863 1.552L8.84863 3.76782C8.91217 3.849 8.85436 3.96879 8.75 3.96899H7.5918V9.25513C7.59177 9.32386 7.53553 9.38013 7.4668 9.38013H6.5293C6.46062 9.38006 6.40432 9.32382 6.4043 9.25513V3.96899H5.25C5.14531 3.96899 5.0873 3.84868 5.15137 3.76587L6.90137 1.552C6.91306 1.53707 6.92826 1.52515 6.94531 1.51685C6.96232 1.50859 6.9811 1.50415 7 1.50415C7.01888 1.50419 7.03771 1.50858 7.05469 1.51685Z"
                  fill="currentColor"
                />
              </svg>
              {t("importExport")}
            </Button>

            {debugPageEnabled ? (
              <Button type="button" variant="outline" className="h-8 rounded-[8px] px-4" asChild>
                <Link href="/tagging/person/classify">{t("devClassify")}</Link>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="default"
              disabled={!canManageAnyGroup}
              className="h-8 gap-1 rounded-[6px] px-3 py-1 text-[14px] leading-[22px] font-normal"
              onClick={handleOpenCreate}
            >
              <Image src="/Icon/white-plus.svg" alt="" width={14} height={14} />
              {t("create")}
            </Button>
          </div>
        </div>

        <div className="mt-[20px] flex min-h-0 flex-1 flex-col gap-[10px]">
          {isLibraryCompletelyEmpty ? (
            <div className="flex min-h-[320px] flex-1 items-center justify-center px-6 py-10">
              <div className="text-center">
                <Image
                  width={171}
                  height={120}
                  src="/emptyData.svg"
                  alt=""
                  className="mx-auto h-[120px] w-auto"
                />
                <p className="mt-4 text-sm leading-5 text-basic-5">{emptyText}</p>
              </div>
            </div>
          ) : (
            <>
              <div className="flex min-h-[64px] flex-wrap items-center gap-3 rounded-[8px] border border-basic-3 bg-background px-5 py-3">
                <div className="flex min-w-0 flex-wrap items-center gap-[12px]">
                  <span className="text-[14px] leading-[20px] font-normal text-basic-8">
                    {hasSelection ? (
                      <>
                        {t("itemsSelected")}{" "}
                        <span className="text-primary-6">{selectedIds.length}</span> /{" "}
                        {totalPersons} {t("itemsCount")}
                      </>
                    ) : (
                      <>
                        {t("itemsTotal")} {totalPersons} {t("itemsCount")}
                      </>
                    )}
                  </span>

                  {hasSelection ? (
                    <div className="mr-1 flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 gap-1 px-1 text-[14px] leading-[22px] font-normal text-basic-5 hover:bg-transparent dark:hover:bg-transparent"
                        onClick={() => setSelectedIds([])}
                      >
                        <X className="size-[14px]" />
                        {t("clearSelection")}
                      </Button>
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        className="text-[14px] leading-[22px] font-normal"
                        onClick={() => setBatchEnableOpen(true)}
                        disabled={isPending}
                      >
                        <Check className="h-[14px] w-[14px]" />
                        {t("enable")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 gap-1 rounded-[6px] border border-danger-6 bg-background px-3 py-1 text-[14px] leading-[22px] font-normal text-danger-6 hover:border-danger-6 hover:bg-danger-1 hover:text-danger-6"
                        onClick={() => setBatchDisableOpen(true)}
                        disabled={isPending}
                      >
                        <X className="h-[14px] w-[14px]" />
                        {t("disable")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 gap-1 rounded-[6px] border border-danger-6 bg-background px-3 py-1 text-[14px] leading-[22px] font-normal text-danger-6 hover:border-danger-6 hover:bg-danger-1 hover:text-danger-6"
                        onClick={() => setBatchDeleteOpen(true)}
                        disabled={isPending}
                      >
                        <span
                          aria-hidden="true"
                          className="block h-[14px] w-[14px] shrink-0 bg-current [mask-image:url('/Icon/Delete.svg')] [mask-position:center] [mask-repeat:no-repeat] [mask-size:100%_100%]"
                        />
                        {t("delete")}
                      </Button>
                    </div>
                  ) : null}
                </div>

                <div className="flex w-full flex-wrap items-center gap-3 md:ml-auto md:w-auto">
                  <Select value={typeFilter} onValueChange={setTypeFilter}>
                    <SelectTrigger
                      highlighted
                      size="sm"
                      className="h-8 justify-end gap-1 rounded-[6px] border border-transparent px-3 py-1 text-[14px] font-normal text-basic-8 hover:border-transparent"
                    >
                      <SelectValue placeholder={t("allTypes")} />
                    </SelectTrigger>
                    <SelectContent highlightSelected>
                      <SelectItem value="all">{t("allTypes")}</SelectItem>
                      {personTypes.map((type) => (
                        <SelectItem key={type.id} value={String(type.id)}>
                          <span className="inline-flex items-center gap-1.5">
                            <span>{type.name}</span>
                            {type.visibilityScope === "restricted" ? (
                              <span className="inline-flex items-center gap-0.5 rounded-[4px] border border-primary-3 bg-primary-1 px-1 py-0 text-[10px] text-primary-6">
                                <Lock className="size-2.5" />
                                {t("permissions.restrictedBadge")}
                              </span>
                            ) : null}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select value={statusFilter} onValueChange={setStatusFilter}>
                    <SelectTrigger
                      highlighted
                      size="sm"
                      className="h-8 justify-end gap-1 rounded-[6px] border border-transparent px-3 py-1 text-[14px] font-normal text-basic-8 hover:border-transparent"
                    >
                      <SelectValue placeholder={t("allStatuses")} />
                    </SelectTrigger>
                    <SelectContent highlightSelected>
                      <SelectItem value="all">{t("allStatuses")}</SelectItem>
                      <SelectItem value="completed">{t("statusCompleted")}</SelectItem>
                      <SelectItem value="processing">{t("statusProcessing")}</SelectItem>
                      <SelectItem value="failed">{t("statusFailed")}</SelectItem>
                    </SelectContent>
                  </Select>

                  <Select value={enabledFilter} onValueChange={setEnabledFilter}>
                    <SelectTrigger
                      highlighted
                      size="sm"
                      className="h-8 justify-end gap-1 rounded-[6px] border border-transparent px-3 py-1 text-[14px] font-normal text-basic-8 hover:border-transparent"
                    >
                      <SelectValue placeholder={t("allEnabledStatuses")} />
                    </SelectTrigger>
                    <SelectContent highlightSelected>
                      <SelectItem value="all">{t("allEnabledStatuses")}</SelectItem>
                      <SelectItem value="enabled">{t("enabled")}</SelectItem>
                      <SelectItem value="disabled">{t("disabled")}</SelectItem>
                    </SelectContent>
                  </Select>

                  <Select
                    value={sortOrder}
                    onValueChange={(value) =>
                      setSortOrder(value as "newest" | "oldest" | "name-asc" | "name-desc")
                    }
                  >
                    <SelectTrigger
                      highlighted
                      size="sm"
                      className="h-8 justify-end gap-1 rounded-[6px] border border-transparent px-3 py-1 text-[14px] font-normal text-basic-8 hover:border-transparent"
                    >
                      <SelectValue placeholder={t("sortNewest")} />
                    </SelectTrigger>
                    <SelectContent highlightSelected>
                      <SelectItem value="newest">{t("sortNewest")}</SelectItem>
                      <SelectItem value="oldest">{t("sortOldest")}</SelectItem>
                      <SelectItem value="name-asc">{t("sortNameAsc")}</SelectItem>
                      <SelectItem value="name-desc">{t("sortNameDesc")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div
                className={`flex min-h-[320px] flex-1 flex-col overflow-hidden rounded-[8px] border bg-background transition-opacity${listLoading ? " pointer-events-none opacity-60" : ""}`}
                aria-busy={listLoading}
              >
                {totalPersons === 0 ? (
                  <div className="flex min-h-[420px] flex-1 items-center justify-center px-6 py-10">
                    <div className="text-center">
                      <Image
                        width={171}
                        height={120}
                        src="/emptyData.svg"
                        alt=""
                        className="mx-auto h-[120px] w-auto"
                      />
                      <p className="mt-4 text-sm leading-5 text-basic-5">{emptyText}</p>
                    </div>
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col">
                    <div className={libraryTableScrollClassName} onScroll={onTableScroll}>
                      <table className={libraryTableClassName}>
                        <thead>
                          <tr className="h-[45px] border-b text-left text-[14px] leading-[20px] text-basic-5">
                            <th
                              className={cn("px-3 py-0 text-center", stickyCheckboxHeaderClassName)}
                            >
                              <div className="flex h-[45px] w-full items-center justify-center">
                                <Checkbox
                                  className="size-4 border-basic-4"
                                  checked={allSelectedOnPage}
                                  indeterminate={someSelectedOnPage}
                                  disabled={manageablePageIds.length === 0}
                                  onCheckedChange={(checked) =>
                                    handleSelectAllOnPage(Boolean(checked))
                                  }
                                />
                              </div>
                            </th>
                            <th
                              className={cn(
                                "w-[280px] px-3 py-0",
                                stickyNameHeaderClassName(scrolledX),
                              )}
                            >
                              {t("columnPersonName")}
                            </th>
                            <th className="w-[150px] px-3 py-0">{t("columnExternalId")}</th>
                            <th className="w-[140px] px-3 py-0">{t("columnPersonType")}</th>
                            <th className="w-[220px] px-4 py-0">{t("columnPersonImages")}</th>
                            <th className={linkedTagsColumnHeaderClassName}>
                              {t("columnLinkedTags")}
                            </th>
                            <th className="w-[150px] px-4 py-0">{t("columnStatus")}</th>
                            <th className="w-[120px] px-4 py-0">{t("columnEnabled")}</th>
                            <th className="w-[170px] px-4 py-0">{t("columnCreatedAt")}</th>
                            <th className="w-[80px] px-4 py-0 text-right">{t("columnActions")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {currentPagePersons.map((ip) => {
                            const statusMeta = getPersonStatusMeta(ip.status, t);
                            const pending = pendingPersonIds.includes(ip.id) || isPending;
                            const StatusIcon = statusMeta.icon;
                            const failedReason =
                              getProcessingErrorMessage(ip.processingError) ?? t("unknownError");
                            const subtitle = ip.notes.trim();
                            const groupInfo = ip.personTypeId
                              ? personTypeById.get(ip.personTypeId)
                              : null;

                            return (
                              <tr key={ip.id} className="h-[58px] border-b last:border-b-0">
                                <td
                                  className={cn(
                                    "h-[58px] px-3 py-0 text-center align-middle",
                                    stickyCheckboxCellClassName,
                                  )}
                                >
                                  <div className="flex h-[58px] w-full items-center justify-center">
                                    <Checkbox
                                      className="border-basic-4"
                                      disabled={!ip.canManage}
                                      checked={selectedIds.includes(ip.id)}
                                      onCheckedChange={(checked) => {
                                        if (checked) {
                                          setSelectedIds((current) =>
                                            current.includes(ip.id) ? current : [...current, ip.id],
                                          );
                                          return;
                                        }

                                        setSelectedIds((current) =>
                                          current.filter((id) => id !== ip.id),
                                        );
                                      }}
                                    />
                                  </div>
                                </td>
                                <td
                                  className={cn(
                                    subtitle
                                      ? "h-[58px] max-w-[280px] px-3 pt-3 pb-2 align-top"
                                      : "h-[58px] max-w-[280px] px-3 py-0 align-middle",
                                    stickyNameCellClassName(scrolledX),
                                  )}
                                >
                                  <div
                                    className={
                                      subtitle
                                        ? "flex items-start gap-3"
                                        : "flex items-center gap-3"
                                    }
                                  >
                                    <div
                                      className={
                                        subtitle
                                          ? "h-[30px] w-[30px] self-center overflow-hidden rounded-full bg-basic-2"
                                          : "h-[30px] w-[30px] overflow-hidden rounded-full bg-basic-2"
                                      }
                                    >
                                      {ip.images[0] ? (
                                        <PersonImageHoverCard
                                          image={ip.images[0]}
                                          alt={t("imageAlt", { name: ip.name })}
                                        >
                                          <button
                                            type="button"
                                            className="h-full w-full overflow-hidden"
                                            aria-label={t("previewImage", { name: ip.name })}
                                          >
                                            <SignedPersonImage
                                              imageId={ip.images[0].id}
                                              signedUrl={ip.images[0].signedUrl}
                                              signedUrlExpiresAt={ip.images[0].signedUrlExpiresAt}
                                              thumbnailUrl={ip.images[0].thumbnailUrl}
                                              alt={t("imageAlt", { name: ip.name })}
                                              className="h-full w-full object-cover"
                                            />
                                          </button>
                                        </PersonImageHoverCard>
                                      ) : null}
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      <div className="truncate text-[14px] leading-[20px] font-medium text-basic-8">
                                        {ip.name}
                                      </div>
                                      {subtitle ? <TruncatedDescription text={subtitle} /> : null}
                                    </div>
                                  </div>
                                </td>
                                <td className="h-[58px] max-w-[160px] px-3 py-0 align-middle">
                                  {ip.externalId ? (
                                    <span className="inline-block max-w-[140px] truncate rounded-[4px] border border-basic-3 bg-basic-1 px-1.5 py-0.5 font-mono text-xs text-basic-7">
                                      {ip.externalId}
                                    </span>
                                  ) : (
                                    <span className="text-[14px] text-basic-5">-</span>
                                  )}
                                </td>
                                <td className="h-[58px] px-3 py-0 align-middle text-[14px] text-basic-8">
                                  <span className="inline-flex items-center gap-1.5">
                                    <span>{ip.personTypeName}</span>
                                    {groupInfo?.visibilityScope === "restricted" ? (
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Lock className="size-3 shrink-0 text-primary-6" />
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                          {t("permissions.restrictedBadge")}
                                        </TooltipContent>
                                      </Tooltip>
                                    ) : null}
                                  </span>
                                </td>
                                <td className="h-[58px] px-4 py-0 align-middle">
                                  <PersonImagesCell person={ip} t={t} />
                                </td>
                                <td
                                  className={`h-[58px] px-4 align-middle ${linkedTagsColumnCellClassName} ${ip.tags.length > 1 ? "py-2" : "py-0"}`}
                                >
                                  <LinkedTagsOverflow
                                    tags={ip.tags}
                                    emptyText={t("noLinkedTags")}
                                  />
                                </td>
                                <td className="h-[58px] px-4 py-0 align-middle">
                                  <div
                                    className={`flex items-center ${ip.status === "failed" ? "gap-[8px]" : "gap-3"}`}
                                  >
                                    {ip.status === "failed" ? (
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <span
                                            className={`inline-flex h-[22px] items-center gap-[5px] whitespace-nowrap rounded-[4px] border px-[6px] py-[3px] text-xs ${statusMeta.className}`}
                                          >
                                            <StatusIcon className="size-3.5" />
                                            {statusMeta.label}
                                          </span>
                                        </TooltipTrigger>
                                        <TooltipContent side="top" sideOffset={8}>
                                          {t("processingErrorTooltip", { error: failedReason })}
                                        </TooltipContent>
                                      </Tooltip>
                                    ) : (
                                      <span
                                        className={`inline-flex h-[22px] items-center gap-[5px] whitespace-nowrap rounded-[4px] border px-[6px] py-[3px] text-xs ${statusMeta.className}`}
                                      >
                                        <StatusIcon
                                          className={
                                            ip.status === "processing"
                                              ? "size-3.5 animate-spin"
                                              : "size-3.5"
                                          }
                                        />
                                        {statusMeta.label}
                                      </span>
                                    )}
                                    {ip.status === "failed" && ip.canManage ? (
                                      <FeatureRetryActions
                                        retryLabel={t("retry")}
                                        retryAllLabel={t("retryAll")}
                                        onRetry={() => handleRetryProcessing(ip)}
                                        onRetryAll={handleRetryAllFailedProcessing}
                                        disabled={pending}
                                      />
                                    ) : null}
                                  </div>
                                </td>
                                <td className="h-[58px] px-4 py-0 align-middle">
                                  <Switch
                                    checked={ip.enabled}
                                    onCheckedChange={(checked) =>
                                      checked ? handleToggleEnabled(ip, true) : setDisableTarget(ip)
                                    }
                                    disabled={pending || !ip.canManage}
                                    className="h-4 w-7 [&_[data-slot=switch-thumb]]:size-3 [&_[data-slot=switch-thumb]]:data-[state=checked]:translate-x-[calc(100%+2px)] [&_[data-slot=switch-thumb]]:data-[state=unchecked]:translate-x-[2px]"
                                  />
                                </td>
                                <td className="h-[58px] px-4 py-0 align-middle whitespace-nowrap text-[14px] text-basic-8">
                                  {formatDate(ip.createdAt, locale)}
                                </td>
                                <td className="h-[58px] px-4 py-0 align-middle text-right">
                                  {ip.canManage ? (
                                    <DropdownMenu>
                                      <DropdownMenuTrigger asChild>
                                        <Button variant="ghost" size="icon" disabled={pending}>
                                          <MoreHorizontal className="size-4 text-basic-5" />
                                        </Button>
                                      </DropdownMenuTrigger>
                                      <DropdownMenuContent
                                        align="end"
                                        className="w-[120px] rounded-[6px] border border-basic-3 p-1"
                                      >
                                        <DropdownMenuItem
                                          onClick={() => handleOpenEdit(ip)}
                                          className="gap-2 px-[10px] py-[5px] text-[14px] leading-[22px] font-normal text-basic-8"
                                        >
                                          <span
                                            aria-hidden="true"
                                            className="block h-[14px] w-[14px] shrink-0 bg-current [mask-image:url('/Icon/Edit.svg')] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]"
                                          />
                                          {t("edit")}
                                        </DropdownMenuItem>
                                        <div className="my-1 h-px bg-basic-3" />
                                        <DropdownMenuItem
                                          onClick={() => setDeleteTarget(ip)}
                                          className="gap-2 px-[10px] py-[5px] text-[14px] leading-[22px] font-normal text-danger-6 focus:text-danger-6"
                                        >
                                          <span
                                            aria-hidden="true"
                                            className="block h-[14px] w-[14px] shrink-0 bg-current [mask-image:url('/Icon/Delete.svg')] [mask-position:center] [mask-repeat:no-repeat] [mask-size:100%_100%]"
                                          />
                                          {t("delete")}
                                        </DropdownMenuItem>
                                      </DropdownMenuContent>
                                    </DropdownMenu>
                                  ) : (
                                    <span className="text-xs text-basic-5">
                                      {t("permissions.viewOnlyLabel")}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div className="flex shrink-0 flex-col gap-4 border-t px-6 py-4 xl:flex-row xl:items-center xl:justify-between">
                      <Input
                        value={pageInput}
                        onChange={(event) => setPageInput(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            handlePageJump();
                          }
                        }}
                        placeholder={tReview("pageInputPlaceholder")}
                        className={`h-8 ${isChineseLocale ? "w-[180px]" : "w-[300px]"} gap-1 rounded-[6px] border border-basic-4 px-3 py-[5px]`}
                      />

                      <div className="flex items-center gap-3 self-end">
                        <LibraryPagination
                          currentPage={safeCurrentPage}
                          totalPages={totalPages}
                          onPageChange={setCurrentPage}
                        />
                        <Select
                          value={String(pageSize)}
                          onValueChange={(value) => setPageSize(Number(value))}
                        >
                          <SelectTrigger size="sm" className="h-8 min-w-[110px] rounded-[8px]">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="20">{t("itemsPerPage20")}</SelectItem>
                            <SelectItem value="40">{t("itemsPerPage40")}</SelectItem>
                            <SelectItem value="80">{t("itemsPerPage80")}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <PersonDialog
        open={dialogOpen}
        mode={dialogMode}
        person={activePerson}
        personTypes={personTypes}
        usedPersonTypeIds={usedPersonTypeIds}
        tags={tags}
        isAdmin={isAdmin}
        onOpenChange={(nextOpen) => {
          setDialogOpen(nextOpen);
          if (!nextOpen) {
            setActivePerson(null);
          }
        }}
        onSaved={handleDialogSaved}
        onPersonTypesChange={setPersonTypes}
        onPersonTypeRenamed={handleTypeRenamed}
        onPersonTypeDeleted={handleTypeDeleted}
      />

      <PersonBatchImportExportDialog
        open={batchImportExportOpen}
        onOpenChange={setBatchImportExportOpen}
        onImported={handleBatchImported}
        onAsyncImportCompleted={handleAsyncImportCompleted}
      />

      <PersonTypePermissionsDialog
        open={permissionsDialogOpen}
        onOpenChange={setPermissionsDialogOpen}
        personTypes={personTypes}
        initialTypeId={typeFilter !== "all" ? typeFilter : null}
        isAdmin={isAdmin}
        onUpdated={handlePermissionsUpdated}
      />

      <PersonSubGalleryRulesDialog
        open={subGalleryDialogOpen}
        onOpenChange={setSubGalleryDialogOpen}
        personTypes={personTypes}
      />

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmDialog.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? t("confirmDialog.deleteDescription", { name: deleteTarget.name })
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirmDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="dialogDanger" onClick={handleDeletePerson}>
              {t("confirmDialog.confirmDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(disableTarget)}
        onOpenChange={(open) => !open && setDisableTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmDialog.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {disableTarget
                ? t("confirmDialog.disableDescription", { name: disableTarget.name })
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirmDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="dialogDanger" onClick={handleConfirmDisablePerson}>
              {t("confirmDialog.confirmDisable")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={batchDeleteOpen} onOpenChange={setBatchDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("batchDialog.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("batchDialog.deleteDescription", { count: selectedIds.length })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirmDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="dialogDanger" onClick={handleBatchDeleteSelected}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={batchEnableOpen} onOpenChange={setBatchEnableOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmDialog.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("batchDialog.enableDescription", { count: selectedIds.length })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirmDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleBatchEnableSelected}>
              {t("batchDialog.confirmEnable")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={batchDisableOpen} onOpenChange={setBatchDisableOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmDialog.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("batchDialog.disableDescription", { count: selectedIds.length })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirmDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="dialogDanger" onClick={handleBatchDisableSelected}>
              {t("batchDialog.confirmDisable")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
