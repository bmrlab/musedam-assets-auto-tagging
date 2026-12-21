"use client";
import { applyMetadataReviewSelection } from "./metadata-review-selection";
import { reviewMetadata } from "./metadata-actions";
import { UnmatchedReviewPanel } from "./UnmatchedReviewPanel";
import type { ReviewContent, ReviewStatus } from "./unmatched-query";
import { MetadataReviewPanel } from "./MetadataReviewPanel";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { CheckCheckIcon, CheckIcon, Loader2Icon, Search, XIcon } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { reviewScopedAssetsAction, type ReviewTagSearchResult, AssetWithAuditItemsBatch, fetchAssetsWithAuditItems, batchApproveAuditItemsAction, batchRejectAuditItemsAction } from "./actions";
import { ReviewItem } from "./ReviewItem";
import { ReviewListSkeleton } from "./components/ReviewListSkeleton";
import { useProgressiveReview } from "./use-progressive-review";
import { addApproveCounts, applyAllPending, emptyApproveCounts, type ApproveCounts } from "./apply-all";
import { featureKey, getFeatureReviewVersions, type ReviewFeatureSearchResult } from "./feature-review";
import { ReviewSortMenu, ReviewTimeFilterMenu } from "./ReviewTimeControls";
import type { ReviewSortField, ReviewSortOrder, ReviewTimeRange } from "./review-time-sort";
import { useTheme } from "next-themes";
import Image from "next/image";
import { dispatchMuseDAMClientAction } from "@/embed/message";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useSession } from "@/components/AuthProvider";
import { useIsMobile } from "@/hooks/use-mobile";

const BATCH_APPROVE_CHUNK_SIZE = 10;
const APPLY_ALL_PAGE_SIZE = 100;

function TaggingHeaderActions({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setSlot(document.getElementById("tagging-header-actions"));
  }, []);
  if (!slot || !children) return null;
  return createPortal(children, slot);
}

export default function ReviewPageClient({ metadataAvailable = false }: { metadataAvailable?: boolean }) {
  const isMobile = useIsMobile();
  const t = useTranslations("Tagging.Review");
  const tm = useTranslations("Tagging.Metadata");
  const [contentFilter, setContentFilter] = useState("all");
  const tCommon = useTranslations("Tagging.Common");
  const { data: session } = useSession();
  const isAdmin = session?.user?.isAdmin ?? false;
  const { assets, isLoading, totalPages, total, isLoadingMore, hasMoreInPage,
    refresh, loadMore, loadAll } = useProgressiveReview<AssetWithAuditItemsBatch>(asset => asset.assetObject.id);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ReviewStatus>("pending");
  const [confidenceFilter, setConfidenceFilter] = useState<"all" | "high" | "medium" | "low">(
    "all",
  );
  const [timeFilter, setTimeFilter] = useState<ReviewTimeRange>("all");
  const [completedTimeFilter, setCompletedTimeFilter] = useState<ReviewTimeRange>("all");
  const [sortField, setSortField] = useState<ReviewSortField>("initiated");
  const [sortOrder, setSortOrder] = useState<ReviewSortOrder>("desc");
  const [searchQuery, setSearchQuery] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  // 只有列表区域滚动（分页栏始终可见）；翻页后回到列表顶部
  const listScrollRef = useRef<HTMLDivElement>(null);

  const { theme } = useTheme();
  const isDark = theme === "dark";
  const [pageSize, setPageSize] = useState(10);
  useEffect(() => {
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [currentPage, pageSize, statusFilter, confidenceFilter, searchQuery, timeFilter, completedTimeFilter, sortField, sortOrder]);
  const [loading, setLoading] = useState(false);
  const [excludedMetadataByAsset, setExcludedMetadataByAsset] = useState<Record<number, number[]>>({});
  const [rejectedFeaturesByAsset, setRejectedFeaturesByAsset] = useState<Record<number, string[]>>({});
  const [manualTagsByAsset, setManualTagsByAsset] = useState<Record<number, ReviewTagSearchResult[]>>({});
  const [manualFeaturesByAsset, setManualFeaturesByAsset] = useState<Record<number, ReviewFeatureSearchResult[]>>({});
  const [selectedAssets, setSelectedAssets] = useState<AssetWithAuditItemsBatch[]>([]);
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<number>>(new Set());

  useEffect(() => {
    refreshDataWithFilters();
  }, []);

  const refreshDataWithFilters = useCallback(
    async (
      page: number = currentPage,
      status: ReviewStatus = statusFilter,
      confidence: "all" | "high" | "medium" | "low" = confidenceFilter,
      search: string = searchQuery,
      time: ReviewTimeRange = timeFilter,
      size: number = pageSize,
      content: string = contentFilter,
      completedTime: ReviewTimeRange = completedTimeFilter,
      nextSortField: ReviewSortField = sortField,
      nextSortOrder: ReviewSortOrder = sortOrder,
    ) => {
      if (status === "unmatched") return;
      setLoadMoreFailed(false);
      try {
        const newAssets = await refresh((offset, take) => fetchAssetsWithAuditItems(
          page, size, status === "all" ? undefined : status,
          confidence === "all" ? undefined : confidence, search || undefined,
          time === "all" ? undefined : time, offset, take, content === "tags" || content === "features" ? content : "all",
          undefined,
          completedTime === "all" ? undefined : completedTime,
          nextSortField,
          nextSortOrder,
        ));
        if (newAssets) {
          const refreshed = new Map(newAssets.map(asset => [asset.assetObject.id, asset]));
          setSelectedAssets(current => current.map(asset => refreshed.get(asset.assetObject.id) ?? asset));
        }
      } catch (error) {
        console.error(t("refreshDataFailed"), error);
        toast.error(t("refreshDataFailed"));
      }
    },
    [currentPage, pageSize, statusFilter, confidenceFilter, searchQuery, timeFilter, completedTimeFilter, sortField, sortOrder, contentFilter, t, refresh],
  );

  const handleLoadMore = useCallback(async () => {
    setLoadMoreFailed(false);
    try { await loadMore(); }
    catch (error) {
      setLoadMoreFailed(true);
      console.error(t("refreshDataFailed"), error);
      toast.error(t("refreshDataFailed"));
    }
  }, [loadMore, t]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || isLoading || isLoadingMore || loading || !hasMoreInPage || loadMoreFailed) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void handleLoadMore();
    }, { root: isMobile ? null : listScrollRef.current, rootMargin: "400px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [isLoading, isLoadingMore, loading, hasMoreInPage, loadMoreFailed, handleLoadMore, assets.length, isMobile]);

  const handlePageChange = useCallback(
    (page: number) => {
      setCurrentPage(page);
      refreshDataWithFilters(page, statusFilter, confidenceFilter, searchQuery, timeFilter);
    },
    [refreshDataWithFilters, statusFilter, confidenceFilter, searchQuery, timeFilter],
  );

  const handlePageSizeChange = useCallback(
    (newPageSize: string) => {
      const size = parseInt(newPageSize);
      setPageSize(size);
      setCurrentPage(1);
      refreshDataWithFilters(1, statusFilter, confidenceFilter, searchQuery, timeFilter, size);
    },
    [refreshDataWithFilters, statusFilter, confidenceFilter, searchQuery, timeFilter],
  );

  const handlePageInputSubmit = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        const pageNumber = (e.target as HTMLInputElement).value as string;
        const page = parseInt(pageNumber);
        handlePageChange(page < 1 ? 1 : page > totalPages ? totalPages : page);
      }
    },
    [totalPages, handlePageChange],
  );


  const changeStatus = (value: ReviewStatus) => {
    setStatusFilter(value);
    setCurrentPage(1);
    setSelectedAssets([]);
    setSelectedAssetIds(new Set());
    if (value !== "unmatched" && contentFilter !== "fields") void refreshDataWithFilters(1, value, confidenceFilter, searchQuery, timeFilter);
  };

  const changeContent = (value: string) => {
    const status = value !== "fields" && !isAdmin && statusFilter === "rejected" ? "pending" : statusFilter;
    setStatusFilter(status);
    setContentFilter(value);
    setCurrentPage(1);
    setSelectedAssets([]);
    setSelectedAssetIds(new Set());
    setManualTagsByAsset({});
    setManualFeaturesByAsset({});
    setRejectedFeaturesByAsset({});
    setExcludedMetadataByAsset({});
    if (value !== "fields")
      void refreshDataWithFilters(
        1,
        status,
        confidenceFilter,
        searchQuery,
        timeFilter,
        pageSize,
        value,
      );
  };

  const toScopedAssetRef = (asset: AssetWithAuditItemsBatch) => ({
    id: asset.assetObject.id,
    slug: asset.assetObject.slug,
    auditItemIds: asset.batch.filter(group => getFeatureReviewVersions(asset.batch)[group.queueItem.id] !== undefined).flatMap(group => group.taggingAuditItems.map(item => item.id)),
    featureReviewVersions: getFeatureReviewVersions(asset.batch),
    manualTagIds: (manualTagsByAsset[asset.assetObject.id] ?? []).map((tag) => tag.id),
    manualFeatureKeys: (manualFeaturesByAsset[asset.assetObject.id] ?? []).map((feature) =>
      featureKey(feature.featureType, feature.id),
    ),
    rejectedFeatureKeys: rejectedFeaturesByAsset[asset.assetObject.id] ?? [],
  });

  const reviewScopedSelection = async (decision: "approve" | "reject") => {
    if (contentFilter !== "tags" && contentFilter !== "features") return;
    for (let start = 0; start < selectedAssets.length; start += 10) {
      const result = await reviewScopedAssetsAction({
        content: contentFilter,
        decision,
        assetObjects: selectedAssets.slice(start, start + 10).map(toScopedAssetRef),
      });
      if (!result.success) throw new Error(result.message);
    }
    setSelectedAssets([]);
    setSelectedAssetIds(new Set());
    setManualTagsByAsset({});
    setManualFeaturesByAsset({});
    setRejectedFeaturesByAsset({});
    setExcludedMetadataByAsset({});
    await refreshDataWithFilters();
    toast.success(t(decision === "approve" ? "applySuccess" : "rejectSuccess"));
  };

  // 计算选择状态
  const isAllSelected = !hasMoreInPage && assets.length > 0 && assets.every(asset => selectedAssetIds.has(asset.assetObject.id));
  const isIndeterminate = selectedAssetIds.size > 0 && !isAllSelected;

  // 全选/取消全选
  const handleSelectAll = useCallback(async (checked: boolean) => {
    if (checked) {
      setLoading(true);
      try {
        const pageAssets = await loadAll();
        if (!pageAssets) return;
        // 保留原本选择的，再叠加当前页面的
        const currentPageIds = new Set(pageAssets.map(asset => asset.assetObject.id));
        const newSelectedIds = new Set([...selectedAssetIds, ...currentPageIds]);
        setSelectedAssetIds(newSelectedIds);

        // 合并已选择的资产和当前页面的资产，去重
        const existingAssets = selectedAssets.filter(asset => !currentPageIds.has(asset.assetObject.id));
        setSelectedAssets([...existingAssets, ...pageAssets]);
      } catch {
        toast.error(t("refreshDataFailed"));
      } finally { setLoading(false); }
    } else {
      // 取消全选时，只取消当前页面的选择，保留其他页面的选择
      const currentPageIds = new Set(assets.map(asset => asset.assetObject.id));
      const newSelectedIds = new Set([...selectedAssetIds].filter(id => !currentPageIds.has(id)));
      setSelectedAssetIds(newSelectedIds);

      setSelectedAssets(prev => prev.filter(asset => !currentPageIds.has(asset.assetObject.id)));
    }
  }, [assets, selectedAssetIds, selectedAssets, loadAll, t]);

  // 单个选择
  const handleSelectAsset = useCallback((asset: AssetWithAuditItemsBatch, checked: boolean) => {
    if (checked) {
      setSelectedAssetIds(prev => new Set([...prev, asset.assetObject.id]));
      setSelectedAssets(prev => [...prev, asset]);
    } else {
      setSelectedAssetIds(prev => {
        const newSet = new Set(prev);
        newSet.delete(asset.assetObject.id);
        return newSet;
      });
      setSelectedAssets(prev => prev.filter(a => a.assetObject.id !== asset.assetObject.id));
    }
  }, []);

  // 一组素材（最多 BATCH_APPROVE_CHUNK_SIZE 个）按当前审核内容添加，返回各类结果计数
  const approveChunk = async (chunk: AssetWithAuditItemsBatch[]): Promise<ApproveCounts> => {
    if (contentFilter === "tags" || contentFilter === "features") {
      const result = await reviewScopedAssetsAction({
        content: contentFilter,
        decision: "approve",
        assetObjects: chunk.map(toScopedAssetRef),
      });
      return { ...emptyApproveCounts(), failedCount: result.success ? 0 : chunk.length };
    }
    const metadata = await applyMetadataReviewSelection(
      chunk.flatMap(asset => asset.metadataReviews || []),
      chunk.flatMap(asset => excludedMetadataByAsset[asset.assetObject.id] ?? []),
      reviewMetadata,
    );
    const metadataCounts = metadata.skipped ? { skippedMetadataCount: metadata.skipped } : {};
    if (chunk.every(asset => !asset.batch.length)) return { ...emptyApproveCounts(), ...metadataCounts };
    const result = await batchApproveAuditItemsAction({
      assetObjects: chunk.filter(asset => asset.batch.length > 0).map(({ assetObject, batch }) => ({
        id: assetObject.id,
        slug: assetObject.slug,
        manualTagIds: (manualTagsByAsset[assetObject.id] ?? []).map((tag) => tag.id),
        featureReviewVersions: getFeatureReviewVersions(batch),
        rejectedFeatureKeys: rejectedFeaturesByAsset[assetObject.id] ?? [],
        manualFeatureKeys: (manualFeaturesByAsset[assetObject.id] ?? []).map((feature) =>
          featureKey(feature.featureType, feature.id),
        ),
      })),
      append: true,
    });
    return result.success && result.data
      ? { ...result.data, ...metadataCounts }
      : { ...emptyApproveCounts(), ...metadataCounts, failedCount: chunk.length };
  };

  /** Shows the batch result; returns false when nothing could be added. */
  const reportApproveCounts = (
    assetCount: number,
    { failedCount, deletedCount, changedCount, handledCount, skippedDeletedTagCount, skippedMetadataCount }: ApproveCounts,
  ) => {
    const successCount = assetCount - failedCount - deletedCount - changedCount;
    const handledClause = handledCount > 0 ? t("batchAppliedByOthers", { count: handledCount }) : "";
    const skippedTagsClause =
      skippedDeletedTagCount > 0
        ? t("tagsRemovedFromTreeSkipped", { count: skippedDeletedTagCount })
        : "";

    const skippedMetadataClause = skippedMetadataCount ? ` ${tm("manualKept")}` : "";
    if (changedCount > 0) {
      toast.warning(t("featureReviewChanged") + handledClause);
    } else if (deletedCount > 0 && successCount === 0 && failedCount === 0) {
      toast.warning(t("batchAssetsDeleted", { deletedCount }) + handledClause);
    } else if (failedCount === 0 && deletedCount === 0) {
      toast.success(t("batchApproveSuccess") + skippedTagsClause + skippedMetadataClause + handledClause);
    } else if (successCount === 0 && deletedCount === 0) {
      toast.error(t("noCorrespondingTag"));
      return false;
    } else {
      toast.warning(
        t("batchApprovePartialSuccess", { successCount }) +
          (failedCount > 0 ? t("batchFailedCount", { failedCount }) : "") +
          (deletedCount > 0 ? t("batchDeletedCount", { deletedCount }) : "") +
          skippedTagsClause +
          skippedMetadataClause +
          handledClause,
      );
    }
    return true;
  };

  const applyAllStopRef = useRef(false);
  const [applyAllProgress, setApplyAllProgress] = useState<{ done: number; total: number } | null>(null);
  const [applyAllStopping, setApplyAllStopping] = useState(false);
  const handleApplyAll = async () => {
    const content = contentFilter === "tags" || contentFilter === "features" ? contentFilter : "all";
    const createdBefore = new Date().toISOString();
    applyAllStopRef.current = false;
    setApplyAllStopping(false);
    setLoading(true);
    setApplyAllProgress({ done: 0, total });
    const attempted = new Set<number>();
    const counts = emptyApproveCounts();
    try {
      await applyAllPending({
        fetchFrom: async (skip) => {
          const page = await fetchAssetsWithAuditItems(
            Math.floor(skip / APPLY_ALL_PAGE_SIZE) + 1, APPLY_ALL_PAGE_SIZE, "pending",
            confidenceFilter === "all" ? undefined : confidenceFilter, searchQuery || undefined,
            timeFilter === "all" ? undefined : timeFilter, skip % APPLY_ALL_PAGE_SIZE, APPLY_ALL_PAGE_SIZE,
            content, createdBefore,
            completedTimeFilter === "all" ? undefined : completedTimeFilter,
            sortField,
            sortOrder,
          );
          if (!page.success) throw new Error(page.message);
          return page.data;
        },
        getId: asset => asset.assetObject.id,
        approveChunk,
        chunkSize: BATCH_APPROVE_CHUNK_SIZE,
        shouldStop: () => applyAllStopRef.current,
        onProgress: (done, total) => setApplyAllProgress({ done, total }),
        attempted,
        counts,
      });
      if (attempted.size === 0) {
        toast.info(t("noAssetsToReview"));
      } else {
        reportApproveCounts(attempted.size, counts);
        if (applyAllStopRef.current) toast.info(t("applyAllStopped", { count: attempted.size }));
      }
    } catch (error: unknown) {
      console.error(error);
      toast.error(error instanceof Error ? error.message : t("batchApproveFailed"));
    } finally {
      // 与批量添加一致：手动添加的特征随提交清空，手动标签仅在全部成功时清空
      const notAttempted = <T,>(current: Record<number, T>) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => !attempted.has(Number(id))));
      setManualFeaturesByAsset(notAttempted);
      if (counts.failedCount === 0 && counts.changedCount === 0) setManualTagsByAsset(notAttempted);
      setSelectedAssets([]);
      setSelectedAssetIds(new Set());
      setApplyAllProgress(null);
      setApplyAllStopping(false);
      setLoading(false);
      setCurrentPage(1);
      void refreshDataWithFilters(1);
    }
  };

  // 批量通过审核
  const handleBatchApprove = useCallback(async () => {
    if (selectedAssets.length === 0) return;

    setLoading(true);
    try {
      if (contentFilter === "tags" || contentFilter === "features") { await reviewScopedSelection("approve"); return; }
      const counts = emptyApproveCounts();
      for (let start = 0; start < selectedAssets.length; start += BATCH_APPROVE_CHUNK_SIZE) {
        addApproveCounts(counts, await approveChunk(selectedAssets.slice(start, start + BATCH_APPROVE_CHUNK_SIZE)));
      }
      if (!reportApproveCounts(selectedAssets.length, counts)) return;
      const { failedCount, changedCount } = counts;

      if (failedCount === 0 && changedCount === 0) {
        setManualTagsByAsset((current) => Object.fromEntries(
          Object.entries(current).filter(([id]) => !selectedAssets.some(({ assetObject }) => assetObject.id === Number(id))),
        ));
      }
      setCurrentPage(1)
      setManualFeaturesByAsset((current) => Object.fromEntries(
        Object.entries(current).filter(([id]) => !selectedAssets.some(({ assetObject }) => assetObject.id === Number(id))),
      ));
      setSelectedAssets([]);
      setSelectedAssetIds(new Set());
      refreshDataWithFilters();
    } catch (error: unknown) {
      console.error(error);
      toast.error(error instanceof Error ? error.message : t("batchApproveFailed"));
    } finally {
      setLoading(false);
    }
  }, [selectedAssets, excludedMetadataByAsset, rejectedFeaturesByAsset, manualFeaturesByAsset, manualTagsByAsset, contentFilter, t, tm, refreshDataWithFilters]);

  // 批量拒绝审核
  const handleBatchReject = useCallback(async () => {
    if (selectedAssets.length === 0) return;

    setLoading(true);
    try {
      if (contentFilter === "tags" || contentFilter === "features") { await reviewScopedSelection("reject"); return; }
      const metadataIds = selectedAssets.flatMap(asset => (asset.metadataReviews || []).filter(item => item.status === "pending").map(item => item.id));
      for (let start = 0; start < metadataIds.length; start += 100) await reviewMetadata(metadataIds.slice(start,start+100), "reject");
      await batchRejectAuditItemsAction({
        assetObjects: selectedAssets.map(asset => asset.assetObject),
      });
      toast.success(t("batchRejectSuccess"));
      setCurrentPage(1)
      setManualFeaturesByAsset((current) => Object.fromEntries(
        Object.entries(current).filter(([id]) => !selectedAssets.some(({ assetObject }) => assetObject.id === Number(id))),
      ));
      setSelectedAssets([]);
      setSelectedAssetIds(new Set());
      refreshDataWithFilters();
    } catch (error: unknown) {
      console.error(error);
      toast.error(error instanceof Error ? error.message : t("batchRejectFailed"));
    } finally {
      setLoading(false);
    }
  }, [selectedAssets, contentFilter, rejectedFeaturesByAsset, manualFeaturesByAsset, manualTagsByAsset, t, refreshDataWithFilters]);

  const applyAllHeader =
    applyAllProgress ? (
      <span className="flex items-center gap-2 text-[13px] font-normal text-basic-8">
        <Loader2Icon className="size-[14px] animate-spin" />
        {t("applyAllProgress", applyAllProgress)}
        <Button
          size="sm"
          variant="outline"
          className="rounded-[6px]"
          disabled={applyAllStopping}
          onClick={() => {
            applyAllStopRef.current = true;
            setApplyAllStopping(true);
          }}
        >
          {applyAllStopping ? t("applyAllStopping") : t("applyAllStop")}
        </Button>
      </span>
    ) : statusFilter !== "unmatched" && contentFilter !== "fields"
      && selectedAssets.length === 0 && statusFilter === "pending" && total > 0 ? (
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button size="sm" variant="default" className="rounded-[6px]" disabled={loading || isLoading}>
            <CheckCheckIcon className="size-[14px]" />
            {t("applyAll", { count: total })}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("applyAllConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("applyAllConfirmDescription", { count: total })}
              {confidenceFilter !== "all" && <> {t("applyAllConfidenceHint")}</>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("rejectConfirmCancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleApplyAll()}>
              {t("applyAllConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ) : null;

  return (
    // data-fill-viewport：页面占满可视高度，只有列表区域滚动、分页栏始终可见（见 tagging/layout.tsx）
    <div data-fill-viewport className="flex min-h-0 min-w-0 flex-1 flex-col gap-[10px]">
      <TaggingHeaderActions>{applyAllHeader}</TaggingHeaderActions>
      {statusFilter === "unmatched" ? <UnmatchedReviewPanel content={contentFilter as ReviewContent} metadataAvailable={metadataAvailable} isAdmin={isAdmin} onContentChange={changeContent} onStatusChange={changeStatus} />
        : contentFilter === "fields" ? <MetadataReviewPanel initialStatus={statusFilter} onStatusChange={changeStatus} onContentChange={changeContent} /> : <>
      {/* 筛选器和搜索 */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-3 md:py-4 md:px-5 bg-background border rounded-[6px]">
        <div className="text-[13px] font-medium flex flex-wrap items-center gap-3">
          <Checkbox
            className="size-4"
            checked={isAllSelected}
            indeterminate={selectedAssets.length > 0 && !isAllSelected}
            disabled={loading || isLoading}
            onCheckedChange={handleSelectAll}
            ref={(el) => {
              if (el) {
                (el as HTMLInputElement).indeterminate = isIndeterminate;
              }
            }}
          />
          {!selectedAssets.length ? t("totalItems", { total }) : t("selectedItemsCount", { count: selectedAssets.length, total })}


          {selectedAssets.length > 0 && <>
            <Button
              onClick={handleBatchApprove}
              size="sm"
              variant="default"
              className="rounded-[6px] "
              disabled={loading || selectedAssets.length === 0}
            >
              {loading ? <Loader2Icon className="size-[14px] animate-spin" /> : <CheckIcon className="size-[14px]" />}
              {t("add")}
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  size="sm"
                  className="rounded-[6px] bg-background text-danger-6 border-solid border-danger-6 border hover:bg-destructive/10 hover:text-destructive hover:border-destructive"
                  disabled={loading || selectedAssets.length === 0}
                >
                  {loading ? <Loader2Icon className="size-[14px] animate-spin" /> : <XIcon className="size-[14px]" />}
                  {t("delete")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("rejectConfirmTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {t("batchRejectConfirmDescription", { assetNum: selectedAssets.length })}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("rejectConfirmCancel")}</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={handleBatchReject}
                    variant="dialogDanger"
                  >
                    {t("rejectConfirmReject")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>}

        </div>
        <div className="flex min-w-0 w-full flex-wrap justify-end gap-3 xl:w-auto max-sm:[&>[data-slot=select-trigger]]:w-full">
          <Select value={contentFilter} onValueChange={changeContent} disabled={applyAllProgress !== null}>
            <SelectTrigger className="min-w-32 w-fit !h-8 rounded-[6px]" aria-label={tm("reviewContent")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{tm("allContent")}</SelectItem>
              <SelectItem value="tags">{tm("onlyTags")}</SelectItem>
              <SelectItem value="features">{tm("onlyFeatures")}</SelectItem>
              {metadataAvailable && <SelectItem value="fields">{tm("onlyFields")}</SelectItem>}
            </SelectContent>
          </Select>

          <Select
            value={statusFilter}
            onValueChange={value => changeStatus(value as ReviewStatus)}
            disabled={applyAllProgress !== null}
          >
            <SelectTrigger className="min-w-32 w-fit !h-8 rounded-[6px]">
              <SelectValue placeholder={t("allStatuses")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("allStatuses")}</SelectItem>
              <SelectItem value="pending">{t("pending")}</SelectItem>
              <SelectItem value="approved">{t("approved")}</SelectItem>
              {isAdmin && <SelectItem value="rejected">{tm("rejected")}</SelectItem>}
              <SelectItem value="unmatched">{tm("unmatched")}</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={confidenceFilter}
            onValueChange={(value) => {
              const newConfidence = value as "all" | "high" | "medium" | "low";
              setConfidenceFilter(newConfidence);
              setCurrentPage(1);
              refreshDataWithFilters(1, statusFilter, newConfidence, searchQuery, timeFilter);
            }}
            disabled={applyAllProgress !== null}
          >
            <SelectTrigger className="min-w-32 w-fit !h-8 rounded-[6px]">
              <SelectValue placeholder={t("allConfidence")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("allConfidence")}</SelectItem>
              <SelectItem value="high">{t("precise")}</SelectItem>
              <SelectItem value="medium">{t("balanced")}</SelectItem>
              <SelectItem value="low">{t("broad")}</SelectItem>
            </SelectContent>
          </Select>

          <ReviewTimeFilterMenu
            initiated={timeFilter}
            completed={completedTimeFilter}
            disabled={applyAllProgress !== null}
            onInitiatedChange={(value) => {
              setTimeFilter(value);
              setCurrentPage(1);
              void refreshDataWithFilters(1, statusFilter, confidenceFilter, searchQuery, value, pageSize, contentFilter, completedTimeFilter, sortField, sortOrder);
            }}
            onCompletedChange={(value) => {
              setCompletedTimeFilter(value);
              setCurrentPage(1);
              void refreshDataWithFilters(1, statusFilter, confidenceFilter, searchQuery, timeFilter, pageSize, contentFilter, value, sortField, sortOrder);
            }}
          />
          <ReviewSortMenu
            sortField={sortField}
            sortOrder={sortOrder}
            disabled={applyAllProgress !== null}
            onSortFieldChange={(value) => {
              setSortField(value);
              setCurrentPage(1);
              void refreshDataWithFilters(1, statusFilter, confidenceFilter, searchQuery, timeFilter, pageSize, contentFilter, completedTimeFilter, value, sortOrder);
            }}
            onSortOrderChange={(value) => {
              setSortOrder(value);
              setCurrentPage(1);
              void refreshDataWithFilters(1, statusFilter, confidenceFilter, searchQuery, timeFilter, pageSize, contentFilter, completedTimeFilter, sortField, value);
            }}
          />

          <div className="w-full min-w-0 sm:w-52 sm:max-w-[209px] relative">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-basic-5" />
            <Input
              placeholder={t("searchPlaceholder")}
              value={searchQuery}
              disabled={applyAllProgress !== null}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  setCurrentPage(1);
                  refreshDataWithFilters(
                    1,
                    statusFilter,
                    confidenceFilter,
                    searchQuery,
                    timeFilter,
                  );
                }
              }}
              className="pl-10 h-8 rounded-[6px]"
            />
          </div>
        </div>
      </div>

      {/* 右侧主要内容 */}
      {isLoading ? (
        <ReviewListSkeleton
          contentScope={contentFilter === "tags" || contentFilter === "features" ? contentFilter : "all"}
          label={t("loading")}
        />
      ) : assets.length === 0 ? (
        <Card className="flex-1 flex items-center justify-center">
          <CardContent className="pt-6 text-center">
            <Image
              width={171}
              height={120}
              src={isDark ? "/emptyDataDark.svg" : "/emptyData.svg"}
              alt="empty"
              className="h-[120px] w-auto mx-auto mb-4"
            />
            <p className='text-[20px] font-semibold leading-[28px] mb-2'>{t("noPendingTags")}</p>
            <p className="text-sm text-basic-5">{t("enableAutoTaggingDesc")}</p>
            <Button variant="default" size="sm" className="mt-6" onClick={() => dispatchMuseDAMClientAction("goto", { url: "/home/dashboard/tag" })}>{t("goToTaggingManagement")}</Button>
          </CardContent>
        </Card>
      ) : <>
        <div ref={listScrollRef} className="min-h-[240px] flex-1 space-y-[10px] overflow-y-auto max-md:flex-none max-md:overflow-visible">
        {assets.map((asset) => (
          <ReviewItem
            onFeatureRefresh={() => void refreshDataWithFilters()}
            contentScope={contentFilter === "tags" || contentFilter === "features" ? contentFilter : "all"}
            {...asset}
            metadataAvailable={metadataAvailable}
            excludedMetadataIds={excludedMetadataByAsset[asset.assetObject.id] ?? []}
            onToggleMetadata={(id) => setExcludedMetadataByAsset(current => {
              const excluded = current[asset.assetObject.id] ?? [];
              return { ...current, [asset.assetObject.id]: excluded.includes(id)
                ? excluded.filter(item => item !== id) : [...excluded, id] };
            })}
            batchLoading={loading}
            rejectedFeatureKeys={rejectedFeaturesByAsset[asset.assetObject.id] ?? []}
            onToggleFeatureKey={(key) => setRejectedFeaturesByAsset((current) => {
              const rejected = current[asset.assetObject.id] ?? [];
              return { ...current, [asset.assetObject.id]: rejected.includes(key)
                ? rejected.filter((item) => item !== key) : [...rejected, key] };
            })}
            manualTags={manualTagsByAsset[asset.assetObject.id] ?? []}
            onAddManualTags={(tags) => setManualTagsByAsset((current) => {
              const merged = new Map((current[asset.assetObject.id] ?? []).map((tag) => [tag.id, tag]));
              tags.forEach((tag) => merged.set(tag.id, tag));
              return { ...current, [asset.assetObject.id]: [...merged.values()] };
            })}
            onRemoveManualTag={(id) => setManualTagsByAsset((current) => ({
              ...current, [asset.assetObject.id]: (current[asset.assetObject.id] ?? []).filter((tag) => tag.id !== id),
            }))}
            manualFeatures={manualFeaturesByAsset[asset.assetObject.id] ?? []}
            onAddManualFeatures={(features) => setManualFeaturesByAsset((current) => {
              const existing = current[asset.assetObject.id] ?? [];
              const existingKeys = new Set(existing.map((feature) => featureKey(feature.featureType, feature.id)));
              return { ...current, [asset.assetObject.id]: [
                ...existing,
                ...features.filter((feature) => !existingKeys.has(featureKey(feature.featureType, feature.id))),
              ] };
            })}
            onRemoveManualFeature={(key) => setManualFeaturesByAsset((current) => ({
              ...current,
              [asset.assetObject.id]: (current[asset.assetObject.id] ?? []).filter(
                (feature) => featureKey(feature.featureType, feature.id) !== key,
              ),
            }))}
            onSuccess={() => {
              setManualTagsByAsset((current) => {
                const next = { ...current };
                delete next[asset.assetObject.id];
                return next;
              });
              setManualFeaturesByAsset((current) => {
                const next = { ...current };
                delete next[asset.assetObject.id];
                return next;
              });
              refreshDataWithFilters();
            }}
            CheckboxComponent={<Checkbox
              className="size-4"
              checked={selectedAssetIds.has(asset.assetObject.id)}
              onCheckedChange={(checked) => handleSelectAsset(asset, checked as boolean)}
            />}
            key={asset.assetObject.id}
          />
        ))}
        {hasMoreInPage && (
          <div ref={loadMoreRef} className="flex min-h-12 items-center justify-center p-4">
            <Button variant="ghost" size="sm" disabled={isLoadingMore || loading}
              onClick={() => void handleLoadMore()}>
              {isLoadingMore ? <Loader2Icon className="size-4 animate-spin" /> : tCommon("pagination.next")}
            </Button>
          </div>
        )}
        </div>

        {/* 分页组件 */}
        <div className="flex shrink-0 flex-col sm:flex-row items-center justify-between gap-4 pt-1">
          {/* 页码输入 */}
          <Input
            placeholder={t("pageInputPlaceholder")}
            min="1"
            max={totalPages}
            onKeyDown={handlePageInputSubmit}
            className="rounded-[6px] max-w-[270px] flex-1 h-[38px]"
          />


          {/* 分页导航 */}
          <div className="flex max-w-full items-center gap-2 overflow-x-auto">
            <Pagination>
              <PaginationContent>
                <PaginationItem>
                  <PaginationPrevious
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      if (currentPage > 1) {
                        handlePageChange(currentPage - 1);
                      }
                    }}
                    disabled={currentPage <= 1}
                    ariaLabel={tCommon("pagination.goToPreviousPage")}
                  />
                </PaginationItem>

                {/* 页码 */}
                {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                  let pageNum;
                  if (totalPages <= 5) {
                    pageNum = i + 1;
                  } else if (currentPage <= 3) {
                    pageNum = i + 1;
                  } else if (currentPage >= totalPages - 2) {
                    pageNum = totalPages - 4 + i;
                  } else {
                    pageNum = currentPage - 2 + i;
                  }

                  return (
                    <PaginationItem key={pageNum}>
                      <PaginationLink
                        href="#"
                        onClick={(e) => {
                          e.preventDefault();
                          handlePageChange(pageNum);
                        }}
                        isActive={currentPage === pageNum}
                      >
                        {pageNum}
                      </PaginationLink>
                    </PaginationItem>
                  );
                })}

                <PaginationItem>
                  <PaginationNext
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      if (currentPage < totalPages) {
                        handlePageChange(currentPage + 1);
                      }
                    }}
                    disabled={currentPage >= totalPages}
                    ariaLabel={tCommon("pagination.goToNextPage")}
                  />
                </PaginationItem>
              </PaginationContent>
            </Pagination>
            {/* 每页条数选择 */}
            <div className="flex items-center gap-2 text-sm text-basic-5">
              <Select value={pageSize.toString()} onValueChange={handlePageSizeChange}>
                <SelectTrigger className="h-8">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[10, 20, 40, 50, 100].map((item) => (
                    <SelectItem key={item} value={item.toString()}>{t("itemsPerPage", { count: item })}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span>{t("itemsUnit")}</span>
            </div>
          </div>
        </div>
      </>
      }
      </>}
    </div>
  );
}
