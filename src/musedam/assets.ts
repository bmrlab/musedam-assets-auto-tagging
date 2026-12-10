import { idToSlug, slugToId } from "@/lib/slug";
import { buildParentSelect, buildTagNamePath, TagWithParentChain } from "@/lib/tagging/tag-level";
import { AssetObjectTags } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { retrieveTeamCredentials } from "./apiKey";
import type {
  MuseDAMBindFeatureMaterialInputBody,
  MuseDAMBindFeatureMaterialOutput,
} from "./bind-feature-material-types";
import { requestMuseDAMAPI } from "./lib";
import type { QueryFeaturesByMaterialsOutput } from "./query-features-by-materials-types";
import type { SaveFeatureToMuseDAMInput, SaveFeatureToMuseDAMOutput } from "./save-feature-types";
import {
  missingExpectedMuseDAMTagIds,
  partitionMissingMuseDAMTagIds,
} from "./tag-write-verify";
import { MuseDAMID } from "./types";

export {
  missingExpectedMuseDAMTagIds,
  partitionMissingMuseDAMTagIds,
} from "./tag-write-verify";

export type MuseDAMTagWriteVerifyResult = {
  failedAssetIds: MuseDAMID[];
  skippedDeletedTagIds: MuseDAMID[];
};

/** Active local tags that still map to the given MuseDAM tag ids. */
async function aliveMuseDAMTagIdSet({
  teamId,
  musedamTagIds,
}: {
  teamId: number;
  musedamTagIds: MuseDAMID[];
}): Promise<Set<string>> {
  if (musedamTagIds.length === 0) return new Set();
  const slugs = [...new Set(musedamTagIds.map((id) => idToSlug("assetTag", id)))];
  const tags = await prisma.assetTag.findMany({
    where: { teamId, deletedAt: null, slug: { in: slugs } },
    select: { slug: true },
  });
  const alive = new Set<string>();
  for (const tag of tags) {
    if (!tag.slug) continue;
    try {
      alive.add(slugToId("assetTag", tag.slug).toString());
    } catch {
      /* ignore malformed slug */
    }
  }
  return alive;
}

/** 素材在多个文件夹时，各文件夹完整路径之间的分隔符（匹配与 prompt 都把它当普通文本）。 */
const MATERIALIZED_PATH_SEPARATOR = " | ";

/**
 * 素材所有父文件夹的完整路径，按 parentIds 顺序去重后用 MATERIALIZED_PATH_SEPARATOR 拼接。
 * 之前只取 parentIds[0]：素材同时在多个文件夹时，其他文件夹路径里的 SKU/语言等信息完全参与不了打标。
 */
async function fetchMuseDAMFolderPaths({
  team,
  musedamFolderIds,
}: {
  team: {
    id: number;
    slug: string;
  };
  musedamFolderIds: MuseDAMID[];
}): Promise<string> {
  if (musedamFolderIds.length === 0) return "";
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const result: {
    [_id: string]: string;
  } = await requestMuseDAMAPI("/api/muse/folder-path", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body: musedamFolderIds,
    timeoutMs: 30_000,
  });

  const paths = musedamFolderIds
    .map((folderId) => result?.[folderId.toString()])
    .filter((path): path is string => !!path);
  return Array.from(new Set(paths)).join(MATERIALIZED_PATH_SEPARATOR);
}

/**
 * 获取文件夹下的子文件夹id
 * @param param0
 * @returns
 */
export async function fetchMuseDAMFolderSubIds({
  team,
  musedamFolderIds,
}: {
  team: {
    id: number;
    slug: string;
  };
  musedamFolderIds: MuseDAMID[];
}) {
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  // 返回 { [选中文件夹 id]: 其所有子文件夹 id 列表 }
  const result: {
    [_id: string]: Array<number | string>;
  } = await requestMuseDAMAPI("/api/muse/get-sub-folder-ids", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body: musedamFolderIds,
  });

  return result;
}

async function fetchContentAnalysisFromMuseDAM({
  team,
  musedamAssetId,
}: {
  team: {
    id: number;
    slug: string;
  };
  musedamAssetId: MuseDAMID;
}) {
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const result: {
    [_id: string]: string;
  } = await requestMuseDAMAPI("/api/muse/get-asset-analysis-result", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body: [musedamAssetId],
    timeoutMs: 30_000,
  });
  return result[musedamAssetId.toString()];
}

/**
 * Push feature metadata to MuseDAM after the user finishes adding or updating a feature.
 */
export async function saveFeatureToMuseDAM({
  team,
  ...body
}: {
  team: {
    id: number;
    slug: string;
  };
} & SaveFeatureToMuseDAMInput): Promise<SaveFeatureToMuseDAMOutput> {
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  return requestMuseDAMAPI<SaveFeatureToMuseDAMOutput>("/api/muse/save-feature", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body,
  });
}

/**
 * Fetch feature snapshots already bound to MuseDAM materials (read-only).
 */
export async function getFeatureByAssetFromMuseDAM({
  team,
  materialIds,
}: {
  team: {
    id: number;
    slug: string;
  };
  materialIds: MuseDAMID[];
}): Promise<QueryFeaturesByMaterialsOutput> {
  if (materialIds.length === 0) {
    return [];
  }

  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  return requestMuseDAMAPI<QueryFeaturesByMaterialsOutput>(
    "/api/muse/query-features-by-materials",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${musedamTeamApiKey}`,
      },
      body: {
        materialIds: materialIds.map((id) => Number(id.toString())),
      },
    },
  );
}

// build AssetObjectTags from tags response from musedam
async function buildAssetObjectTags(
  teamId: number,
  musedamTags: { id: MuseDAMID; name: string }[],
): Promise<AssetObjectTags> {
  const tagSlugs = musedamTags.map(({ id: musedamTagId }) => idToSlug("assetTag", musedamTagId));
  const fields = { id: true, slug: true, name: true } as const;
  const assetTags = await prisma.assetTag.findMany({
    where: { deletedAt: null, teamId, slug: { in: tagSlugs } },
    // 向上取完整祖先链（MAX_TAG_LEVEL - 1 层）以拼出完整 tagPath；动态深度无法推导类型，按 fields 声明
    select: { ...fields, ...buildParentSelect(fields) } as typeof fields,
  });
  return (assetTags as TagWithParentChain<{ id: number; slug: string | null; name: string }>[]).map(
    (tag) => ({
      tagId: tag.id,
      tagSlug: tag.slug!, // 因为有 where { slug }，这里不可能为空
      tagPath: buildTagNamePath(tag),
    }),
  );
}

/**
 * 根据单个 MuseDAM asset ID 获取素材详情并同步到数据库
 */
export async function syncSingleAssetFromMuseDAM({
  musedamAssetId,
  team,
}: {
  musedamAssetId: MuseDAMID;
  team: {
    id: number;
    slug: string;
  };
}) {
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });

  // 调用 assets-by-ids API 获取单个素材
  const assets = await requestMuseDAMAPI<{ id: MuseDAMID }[]>("/api/muse/assets-by-ids", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body: [musedamAssetId],
    timeoutMs: 30_000,
  });

  if (!assets || assets.length === 0) {
    throw new Error(`Asset not found`);
  }

  const musedamAsset = assets[0] as {
    id: MuseDAMID;
    name: string;
    parentIds: MuseDAMID[];
    description: string | null;
    tags: { id: MuseDAMID; name: string }[] | null;
    thumbnailAccessUrl: string;
    /** 像素宽高（图片/视频），接口未返回时为 undefined；整个对象会原样落到 assetObject.extra */
    width?: number;
    height?: number;
  };

  const [folderPath, contentAnalysis, tags] = await Promise.all([
    fetchMuseDAMFolderPaths({ team, musedamFolderIds: musedamAsset.parentIds ?? [] }),
    fetchContentAnalysisFromMuseDAM({ team, musedamAssetId }),
    buildAssetObjectTags(team.id, musedamAsset.tags ?? []),
  ]);
  const assetSlug = idToSlug("assetObject", musedamAsset.id);
  // 更新或创建 asset 记录
  const assetObject = await prisma.assetObject.upsert({
    where: {
      teamId: team.id,
      slug: assetSlug,
    },
    create: {
      teamId: team.id,
      slug: assetSlug,
      name: musedamAsset.name,
      description: musedamAsset.description || "",
      materializedPath: folderPath,
      content: contentAnalysis,
      tags,
      extra: musedamAsset,
    },
    update: {
      name: musedamAsset.name,
      description: musedamAsset.description || "",
      materializedPath: folderPath,
      content: contentAnalysis,
      tags,
      extra: musedamAsset,
    },
  });

  return { assetObject, musedamAsset };
}

/**
 * 批量同步资产的 thumbnailAccessUrl（轻量级，只更新缩略图URL，防止签名过期）。
 * 返回实际写库的 slug → 新 URL，调用方可内存合并，不必再整表重查。
 */
export async function batchSyncAssetThumbnails({
  musedamAssetIds,
  team,
}: {
  musedamAssetIds: MuseDAMID[];
  team: {
    id: number;
    slug: string;
  };
}): Promise<Map<string, string>> {
  const updatedBySlug = new Map<string, string>();
  if (musedamAssetIds.length === 0) return updatedBySlug;

  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });

  // 批量调用 assets-by-ids API 获取所有资产的基本信息
  const assets = await requestMuseDAMAPI<
    Array<{
      id: MuseDAMID;
      thumbnailAccessUrl: string;
    }>
  >("/api/muse/assets-by-ids", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body: musedamAssetIds,
  });

  if (!assets || assets.length === 0) return updatedBySlug;

  // 一次查出现有资产，只对缩略图 URL 实际变化的资产写库，避免每次读列表都整行重写 extra
  const slugs = assets.map((musedamAsset) => {
    try {
      return idToSlug("assetObject", musedamAsset.id);
    } catch {
      return null;
    }
  });
  const existingAssets = await prisma.assetObject.findMany({
    where: {
      teamId: team.id,
      slug: { in: slugs.filter((slug): slug is string => slug !== null) },
    },
    select: { id: true, slug: true, extra: true },
  });
  const existingBySlug = new Map(existingAssets.map((asset) => [asset.slug, asset]));

  await Promise.all(
    assets.map(async (musedamAsset, index) => {
      try {
        const slug = slugs[index];
        const existingAsset = slug ? existingBySlug.get(slug) : undefined;
        if (!existingAsset || !slug) return;

        // 只更新 extra 中的 thumbnailAccessUrl，保留其他字段
        const extra = (existingAsset.extra as Record<string, unknown>) || {};
        if (extra.thumbnailAccessUrl === musedamAsset.thumbnailAccessUrl) return;

        await prisma.assetObject.update({
          where: { id: existingAsset.id },
          data: {
            extra: {
              ...extra,
              thumbnailAccessUrl: musedamAsset.thumbnailAccessUrl,
            },
          },
        });
        updatedBySlug.set(slug, musedamAsset.thumbnailAccessUrl);
      } catch (error) {
        // 单个资产更新失败不影响其他资产
        console.error(`更新资产缩略图失败 (assetId: ${musedamAsset.id}):`, error);
      }
    }),
  );

  return updatedBySlug;
}

async function fetchMuseDAMAssetsTagState({
  team,
  musedamAssetIds,
}: {
  team: { id: number; slug: string };
  musedamAssetIds: MuseDAMID[];
}): Promise<Map<string, { id: MuseDAMID; tags: { id: MuseDAMID; name: string }[] | null }>> {
  if (musedamAssetIds.length === 0) return new Map();
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const assets = await requestMuseDAMAPI<
    Array<{ id: MuseDAMID; tags?: { id: MuseDAMID; name: string }[] | null }>
  >("/api/muse/assets-by-ids", {
    method: "POST",
    headers: { Authorization: `Bearer ${musedamTeamApiKey}` },
    body: musedamAssetIds,
  });
  const byId = new Map<string, { id: MuseDAMID; tags: { id: MuseDAMID; name: string }[] | null }>();
  for (const asset of Array.isArray(assets) ? assets : []) {
    byId.set(asset.id.toString(), { id: asset.id, tags: asset.tags ?? null });
  }
  return byId;
}

export async function setAssetTagsToMuseDAM({
  musedamAssetId,
  musedamTagIds,
  append,
  team,
}: {
  musedamAssetId: MuseDAMID;
  musedamTagIds: MuseDAMID[];
  append: boolean;
  team: {
    id: number;
    slug: string;
  };
}) {
  // console.log("setTag musedamAssetId = ", musedamAssetId);
  // console.log("setTag musedamTagIds = ", musedamTagIds);
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const result = await requestMuseDAMAPI("/api/muse/set-assets-tags", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body: {
      assetIds: [musedamAssetId],
      tagIds: musedamTagIds,
      remove: !append,
    },
  });
  // Open API may return success without persisting tags; refuse only when still-alive tags are missing.
  const skippedDeletedTagIds: MuseDAMID[] = [];
  if (musedamTagIds.length > 0) {
    const byId = await fetchMuseDAMAssetsTagState({ team, musedamAssetIds: [musedamAssetId] });
    const missing = missingExpectedMuseDAMTagIds(byId.get(musedamAssetId.toString())?.tags, musedamTagIds);
    if (missing.length > 0) {
      const alive = await aliveMuseDAMTagIdSet({ teamId: team.id, musedamTagIds: missing });
      const { unresolvedAlive, removedFromTree } = partitionMissingMuseDAMTagIds({
        missingTagIds: missing,
        aliveTagIdSet: alive,
      });
      skippedDeletedTagIds.push(...removedFromTree);
      if (unresolvedAlive.length > 0) {
        throw new Error(
          `MuseDAM tags were not applied for asset ${musedamAssetId.toString()} (missing ${unresolvedAlive.length})`,
        );
      }
    }
  }
  return { result, skippedDeletedTagIds };
}

/** Per-asset tag write; returns failed asset ids and tags skipped because they left the tree. Max 50 items. */
export async function setAssetsTagsItemsToMuseDAM({
  team,
  append,
  items,
}: {
  team: { id: number; slug: string };
  append: boolean;
  items: Array<{ musedamAssetId: MuseDAMID; musedamTagIds: MuseDAMID[] }>;
}): Promise<MuseDAMTagWriteVerifyResult> {
  if (items.length === 0) return { failedAssetIds: [], skippedDeletedTagIds: [] };
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const failed = await requestMuseDAMAPI<Array<string | number>>("/api/muse/set-assets-tags-items", {
    method: "POST",
    headers: { Authorization: `Bearer ${musedamTeamApiKey}` },
    body: {
      remove: !append,
      items: items.map(({ musedamAssetId, musedamTagIds }) => ({
        assetId: Number(musedamAssetId.toString()),
        tagIds: musedamTagIds.map((id) => Number(id.toString())),
      })),
    },
  });
  const failedIds = new Set(
    (Array.isArray(failed) ? failed : []).map((id) => MuseDAMID.from(id).toString()),
  );
  // Items API verifies tag_material binding server-side. Re-check only that assets still exist;
  // assets-by-ids tag payloads can lag ES and would false-fail still-alive writes.
  const toConfirm = items.filter(
    (item) => item.musedamTagIds.length > 0 && !failedIds.has(item.musedamAssetId.toString()),
  );
  if (toConfirm.length > 0) {
    const byId = await fetchMuseDAMAssetsTagState({
      team,
      musedamAssetIds: toConfirm.map((item) => item.musedamAssetId),
    });
    for (const item of toConfirm) {
      if (!byId.has(item.musedamAssetId.toString())) {
        failedIds.add(item.musedamAssetId.toString());
      }
    }
  }
  return {
    failedAssetIds: [...failedIds].map((id) => MuseDAMID.from(id)),
    skippedDeletedTagIds: [],
  };
}

export async function bindFeatureMaterialToMuseDAM({
  team,
  identifierId,
  materialId,
}: {
  team: {
    id: number;
    slug: string;
  };
  identifierId: string;
  materialId: number;
}): Promise<MuseDAMBindFeatureMaterialOutput> {
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const body: MuseDAMBindFeatureMaterialInputBody = { identifierId, materialId };
  return requestMuseDAMAPI<MuseDAMBindFeatureMaterialOutput>("/api/muse/bind-feature-material", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${musedamTeamApiKey}`,
    },
    body,
  });
}

/** Batch feature binds; returns failed MuseDAM material ids. Max 50 items per call. */
export async function bindFeatureMaterialsToMuseDAM({
  team,
  items,
}: {
  team: { id: number; slug: string };
  items: Array<{ identifierId: string; materialId: number }>;
}): Promise<number[]> {
  if (items.length === 0) return [];
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const failed = await requestMuseDAMAPI<Array<string | number>>("/api/muse/bind-feature-materials", {
    method: "POST",
    headers: { Authorization: `Bearer ${musedamTeamApiKey}` },
    body: { items },
  });
  return (failed ?? []).map((id) => Number(id));
}

/**
 * Best-effort: bind each feature id to the MuseDAM material. Failures are logged and do not throw.
 */
export async function bindFeatureIdentifiersToMuseDAMMaterial({
  team,
  musedamAssetId,
  identifierIds,
}: {
  team: {
    id: number;
    slug: string;
  };
  musedamAssetId: MuseDAMID;
  identifierIds: string[];
}): Promise<void> {
  const materialId = Number(musedamAssetId.toString());
  const unique = [...new Set(identifierIds.filter((id) => id.length > 0))];
  if (unique.length === 0) {
    return;
  }
  // console.log("musedamAssetId = ", musedamAssetId);
  // console.log("identifierIds = ", identifierIds);
  for (const identifierId of unique) {
    try {
      await bindFeatureMaterialToMuseDAM({ team, identifierId, materialId });
    } catch (error) {
      console.warn("[MuseDAM] bind-feature-material failed (non-blocking):", {
        identifierId,
        error,
      });
    }
  }
}

/**
 * For testing purposes.
 */
export async function syncAssetsFromMuseDAM({
  musedamFolderId,
  team,
}: {
  musedamFolderId?: MuseDAMID;
  team: {
    id: number;
    slug: string;
  };
}) {
  const { apiKey: musedamTeamApiKey } = await retrieveTeamCredentials({ team });
  const result = await requestMuseDAMAPI<{ assets: { id: MuseDAMID }[] }>(
    "/api/muse/search-assets",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${musedamTeamApiKey}`,
      },
      body: {
        parentId: musedamFolderId,
        sort: {
          sortName: "CREATE_TIME",
          sortType: "DESC",
        },
        startPoint: 0,
        endPoint: 40,
      },
    },
  );
  await Promise.all(
    result.assets.map(async (asset: { id: MuseDAMID }) => {
      const waitTime = Math.floor(Math.random() * 10000) + 1000; // 1-10 seconds in milliseconds
      await new Promise((resolve) => setTimeout(resolve, waitTime));
      await syncSingleAssetFromMuseDAM({
        musedamAssetId: asset.id,
        team,
      });
    }),
  );

  return result;
}
