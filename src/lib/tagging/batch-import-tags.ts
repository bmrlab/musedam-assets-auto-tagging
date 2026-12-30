import "server-only";

import type { TagNode } from "@/app/tags/types";
import { syncTagsToMuseDAM } from "@/musedam/tags/syncToMuseDAM";
import prisma from "@/prisma/prisma";

export type BatchImportTagLookup = Map<
  string,
  {
    assetTagId: number;
    tagPath: string[];
  }
>;

export function normalizeBatchImportTagPath(value: string) {
  return value
    .split(">")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join(">");
}

function splitTagPath(value: string) {
  return value
    .split(">")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function findMissingBatchImportTagPaths({
  tagPathValues,
  tagLookup,
}: {
  tagPathValues: string[];
  tagLookup: BatchImportTagLookup;
}) {
  const missingPaths = new Map<string, string>();

  for (const value of tagPathValues) {
    const path = splitTagPath(value);
    const normalizedPath = normalizeBatchImportTagPath(path.join(" > "));

    if (!normalizedPath || tagLookup.has(normalizedPath) || missingPaths.has(normalizedPath)) {
      continue;
    }

    missingPaths.set(normalizedPath, path.join(" > "));
  }

  return Array.from(missingPaths.values());
}

export async function createMissingBatchImportTagTrees({
  teamId,
  team,
  tagPaths,
}: {
  teamId: number;
  team?: { id: number; slug: string };
  tagPaths: string[];
}) {
  const paths = tagPaths.map(splitTagPath).filter((path) => path.length);
  if (paths.some((path) => path.length > 4)) throw new Error("标签层级不能超过 4 级");
  if (!paths.length) return;
  const createdIds: number[] = [];
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${teamId}::int, 5521735::int)::text`;
      const key = (parentId: number | null, name: string) =>
        JSON.stringify([parentId, name.toLowerCase()]);
      const load = async () =>
        new Map(
          (
            await tx.assetTag.findMany({
              where: { teamId, deletedAt: null },
              select: { id: true, parentId: true, name: true },
              orderBy: { id: "asc" },
            })
          ).map((tag) => [key(tag.parentId, tag.name), tag]),
        );
      let index = await load();
      let level = paths.map((names) => ({ names, parentId: null as number | null }));
      let depth = 1;
      while (level.length) {
        const missing = new Map<
          string,
          { teamId: number; parentId: number | null; name: string; level: number }
        >();
        for (const { names, parentId } of level) {
          const k = key(parentId, names[0]);
          if (!index.has(k) && !missing.has(k))
            missing.set(k, { teamId, parentId, name: names[0], level: depth });
        }
        const data = [...missing.values()];
        for (let offset = 0; offset < data.length; offset += 500) {
          const chunk = data.slice(offset, offset + 500);
          const created = await tx.assetTag.createManyAndReturn({
            data: chunk,
            skipDuplicates: true,
            select: { id: true, parentId: true, name: true },
          });
          for (const tag of created) {
            index.set(key(tag.parentId, tag.name), tag);
            createdIds.push(tag.id);
          }
          if (created.length < chunk.length) index = await load();
        }
        level = level.flatMap(({ names, parentId }) => {
          const tag = index.get(key(parentId, names[0]));
          if (!tag) throw new Error("标签创建冲突，请刷新后重试");
          return names.length > 1 ? [{ names: names.slice(1), parentId: tag.id }] : [];
        });
        depth++;
      }
    },
    { timeout: 60_000 },
  );

  if (team && createdIds.length > 0) {
    await syncCreatedBatchImportTagsToMuseDAM({ team, tagIds: createdIds });
  } else if (createdIds.length > 0) {
    const teamRow = await prisma.team.findUnique({
      where: { id: teamId },
      select: { id: true, slug: true },
    });
    if (teamRow) {
      await syncCreatedBatchImportTagsToMuseDAM({ team: teamRow, tagIds: createdIds });
    }
  }
}

export async function syncCreatedBatchImportTagsToMuseDAM({
  team,
  tagIds,
}: {
  team: { id: number; slug: string };
  tagIds?: number[];
}): Promise<number> {
  const allTags = await prisma.assetTag.findMany({
    where: { teamId: team.id, deletedAt: null },
    select: { id: true, parentId: true, name: true, slug: true, sort: true },
    orderBy: [{ level: "asc" }, { id: "asc" }],
  });

  if (allTags.length === 0) {
    return 0;
  }

  const byId = new Map(allTags.map((tag) => [tag.id, tag]));
  const targetIdSet = tagIds?.length ? new Set(tagIds) : null;
  const unsyncedIds = new Set<number>();

  for (const tag of allTags) {
    if (tag.slug) continue;
    if (targetIdSet && !targetIdSet.has(tag.id)) continue;
    unsyncedIds.add(tag.id);
  }

  if (unsyncedIds.size === 0) {
    return 0;
  }

  const includedIds = new Set<number>();
  for (const id of unsyncedIds) {
    let currentId: number | null = id;
    while (currentId !== null && !includedIds.has(currentId)) {
      const node = byId.get(currentId);
      if (!node) break;
      includedIds.add(node.id);
      if (!node.slug) {
        unsyncedIds.add(node.id);
      }
      currentId = node.parentId;
    }
  }

  const childrenByParent = new Map<number | null, typeof allTags>();
  for (const tag of allTags) {
    if (!includedIds.has(tag.id)) continue;
    const list = childrenByParent.get(tag.parentId) ?? [];
    list.push(tag);
    childrenByParent.set(tag.parentId, list);
  }

  const buildNodes = (parentId: number | null): TagNode[] => {
    const list = childrenByParent.get(parentId) ?? [];
    return list.map((tag) => ({
      id: tag.id,
      slug: tag.slug,
      name: tag.name,
      sort: tag.sort,
      ...(unsyncedIds.has(tag.id)
        ? {
            verb: "create" as const,
            tempId: `batch-tag-${tag.id}`,
          }
        : {}),
      children: buildNodes(tag.id),
    }));
  };

  const tagsTree = buildNodes(null);
  if (tagsTree.length === 0) {
    return 0;
  }

  await syncTagsToMuseDAM({ team, tagsTree });
  return unsyncedIds.size;
}
