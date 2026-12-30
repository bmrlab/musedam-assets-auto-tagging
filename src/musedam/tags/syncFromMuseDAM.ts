import { bumpTagConfigVersion } from "@/lib/tagging/tag-config-version";
import { assertTagImportOwnership } from "@/lib/tagging/tag-import-lock";
import "server-only";

import { idToSlug, slugToId } from "@/lib/slug";
import { retrieveTeamCredentials } from "@/musedam/apiKey";
import { MUSE_CALL_BUDGET_MS } from "@/musedam/budget";
import { requestMuseDAMAPI } from "@/musedam/lib";
import { schedulePushFeatureToMuseDAM } from "@/musedam/push-feature-to-musedam";
import type { AssetTag, Prisma } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { randomUUID } from "node:crypto";
import { MuseDAMID } from "../types";

export class DeletedTagConflictError extends Error {}

type MuseDAMTagTree = {
  id: MuseDAMID;
  name: string;
  sort: number;
  children: MuseDAMTagTree | null;
}[];

type SyncNode = {
  name: string;
  slug: string;
  sort: number;
  children: SyncNode[];
};

type PlannedTag = {
  node: SyncNode;
  existing?: AssetTag;
  parent: PlannedTag | null;
  level: number;
  id?: number;
};

/** Validate the complete response before making any local changes. */
function readTagTree(value: unknown, slugs = new Set<string>()): SyncNode[] {
  if (!Array.isArray(value)) throw new Error("Invalid MuseDAM tag tree");
  const siblingNames = new Set<string>();
  return value.map((node) => {
    if (
      !node ||
      typeof node !== "object" ||
      typeof node.name !== "string" ||
      !node.name.trim() ||
      node.name.length > 100 ||
      !/^\d+$/.test(String(node.id)) ||
      BigInt(String(node.id)) <= BigInt(0) ||
      (node.sort !== undefined &&
        (!Number.isInteger(node.sort) || node.sort < -2147483648 || node.sort > 2147483647)) ||
      siblingNames.has(node.name)
    ) {
      throw new Error("Invalid MuseDAM tag tree");
    }
    siblingNames.add(node.name);
    const slug = idToSlug("assetTag", MuseDAMID.from(node.id));
    if (slugs.has(slug)) throw new Error("Duplicate MuseDAM tag id");
    slugs.add(slug);
    return {
      name: node.name,
      slug,
      sort: node.sort ?? 0,
      children: node.children == null ? [] : readTagTree(node.children, slugs),
    };
  });
}

async function fetchTagTree(team: { id: number; slug: string }) {
  const { apiKey } = await retrieveTeamCredentials({ team });
  const result = await requestMuseDAMAPI("/api/muse/query-tag-tree", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: { orgId: slugToId("team", team.slug) },
    timeoutMs: MUSE_CALL_BUDGET_MS,
  });
  const nodes = readTagTree(result);
  return { nodes, result };
}

/** 只读比对，不执行待恢复操作，也不返回标签配置或团队凭据。 */
export async function inspectTagConflicts(team: { id: number; slug: string }) {
  const { nodes } = await fetchTagTree(team);
  const remote = new Map<string, string[]>();
  const remoteSorts = new Map<string, number>();
  const remoteParents = new Map<string, string | null>();
  function visit(tree: SyncNode[], parent: string[], parentSlug: string | null) {
    for (const node of tree) {
      const path = [...parent, node.name];
      remote.set(node.slug, path);
      remoteSorts.set(node.slug, node.sort);
      remoteParents.set(node.slug, parentSlug);
      visit(node.children, path, node.slug);
    }
  }
  visit(nodes, [], null);
  const [pending, tags] = await prisma.$transaction([
    prisma.teamConfig.findUnique({
      where: { teamId_key: { teamId: team.id, key: "tag-mutation-pending" } },
      select: { updatedAt: true },
    }),
    prisma.assetTag.findMany({
      where: { teamId: team.id, OR: [{ deletedAt: null }, { slug: { in: [...remote.keys()] } }] },
      select: {
        id: true,
        slug: true,
        parentId: true,
        name: true,
        level: true,
        deletedAt: true,
        createdAt: true,
        sort: true,
      },
    }),
  ]);
  const byId = new Map(tags.map((tag) => [tag.id, tag]));
  const active = tags.filter((tag) => !tag.deletedAt);
  const activeSlugs = new Map(active.map((tag) => [tag.slug, tag.id]));
  const byLocalId = new Map(active.map(tag => [tag.id, tag.slug]));
  const mismatches = active.flatMap(tag => {
    if (!tag.slug || !remote.has(tag.slug)) return [];
    const path = remote.get(tag.slug)!;
    const parent = tag.parentId === null ? null : byLocalId.get(tag.parentId);
    const structure = path.at(-1) !== tag.name || path.length !== tag.level ||
      parent !== remoteParents.get(tag.slug);
    const sort = tag.sort !== remoteSorts.get(tag.slug);
    return structure || sort ? [{ id: tag.id, structure, sort, remoteSort: remoteSorts.get(tag.slug) }] : [];
  });
  const conflicts = tags
    .filter((tag) => tag.deletedAt && tag.slug && remote.has(tag.slug))
    .map((tag) => {
      const path = [tag.name];
      let parentId = tag.parentId;
      let expectedParent = remoteParents.get(tag.slug!);
      let sameAncestors = true;
      while (parentId && path.length < 16) {
        const parent = byId.get(parentId);
        if (!parent) break;
        if (parent.deletedAt || !parent.slug || parent.slug !== expectedParent)
          sameAncestors = false;
        expectedParent = parent.slug ? remoteParents.get(parent.slug) : undefined;
        path.unshift(parent.name);
        parentId = parent.parentId;
      }
      return {
        ...tag,
        path,
        sameAncestors: sameAncestors && parentId === null && expectedParent === null,
        remotePath: remote.get(tag.slug!)!,
        remoteParentSlug: remoteParents.get(tag.slug!) ?? null,
        remoteSort: remoteSorts.get(tag.slug!)!,
        activeId: activeSlugs.get(tag.slug) ?? null,
      };
    });
  return {
    teamId: team.id,
    teamSlug: team.slug,
    pendingSince: pending?.updatedAt ?? null,
    remoteCount: remote.size,
    activeCount: active.length,
    mismatches,
    conflicts,
    localOnly: active.filter((tag) => !tag.slug || !remote.has(tag.slug)).map((tag) => tag.id),
    remoteOnly: [...remote.keys()].filter((slug) => !activeSlugs.has(slug)),
  };
}

/**
 * 按 MuseDAM ID 优先、同父级同名兜底匹配，保留已有 AssetTag 的 id、配置和关联。
 * 改名、移动也更新原行；只新增缺失标签、软删除 MuseDAM 中已不存在的标签。
 * 整次本地同步在事务中完成，不能因半途失败留下临时名称或不完整的标签树。
 */
export async function syncTagsFromMuseDAM({
  team,
  preserveMissing = false,
}: {
  team: { id: number; slug: string };
  preserveMissing?: boolean;
}) {
  const { nodes, result } = await fetchTagTree(team);
  const incomingSlugs = new Set<string>();
  let hasFourthLevel = false;
  const collectSlugs = (tree: SyncNode[], depth = 1) => {
    for (const node of tree) {
      incomingSlugs.add(node.slug);
      if (depth === 4) hasFourthLevel = true;
      collectSlugs(node.children, depth + 1);
    }
  };
  collectSlugs(nodes);

  const affectedPersonIds = new Set<string>();

  await prisma.$transaction(
    async (tx) => {
      await assertTagImportOwnership(tx);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${team.id}::int, 5521735::int)::text`;
      const conflict = await tx.assetTag.findFirst({
        select: { id: true, slug: true, deletedAt: true },
        where: { teamId: team.id, deletedAt: { not: null }, slug: { in: [...incomingSlugs] } },
      });
      if (conflict) {
        console.warn("Tag sync blocked by deleted tag", { teamId: team.id, ...conflict });
        throw new DeletedTagConflictError("MuseDAM 返回了已删除的标签，请等待主站同步完成后重试");
      }
      const existingTags = await tx.assetTag.findMany({
        where: { deletedAt: null, teamId: team.id },
      });
      const bySlug = new Map<string, AssetTag>();
      const byPath = new Map<string, AssetTag>();
      const keyOf = (parentId: number | null, name: string) => JSON.stringify([parentId, name]);
      for (const tag of existingTags) {
        if (tag.slug) {
          if (bySlug.has(tag.slug)) throw new Error("Duplicate local MuseDAM tag id");
          bySlug.set(tag.slug, tag);
        }
        byPath.set(keyOf(tag.parentId, tag.name), tag);
      }

      const keptIds = new Set<number>();
      const plan: PlannedTag[] = [];
      const prepare = (tree: SyncNode[], parent: PlannedTag | null, level: number) => {
        for (const node of tree) {
          let existing = bySlug.get(node.slug);
          // A new parent has no existing local children. Never match its child against a root tag.
          if (!existing && (!parent || parent.existing)) {
            const candidate = byPath.get(keyOf(parent?.existing?.id ?? null, node.name));
            // A tag whose MuseDAM ID is still present belongs to that ID, even if it was renamed.
            if (
              candidate &&
              !keptIds.has(candidate.id) &&
              (!candidate.slug || (!preserveMissing && !incomingSlugs.has(candidate.slug)))
            ) {
              existing = candidate;
            }
          }
          if (existing) {
            if (keptIds.has(existing.id)) throw new Error("Ambiguous MuseDAM tag match");
            keptIds.add(existing.id);
          }
          const item: PlannedTag = { node, existing, parent, level, id: existing?.id };
          plan.push(item);
          // Do not truncate deeper levels: hidden level-4 data must remain in the local tree.
          prepare(node.children, item, level + 1);
        }
      };
      prepare(nodes, null, 1);

      const changedPositions = new Set(
        plan
          .filter(
            (item) =>
              item.existing &&
              (item.existing.name !== item.node.name ||
                item.existing.parentId !== (item.parent ? item.parent.id : null)),
          )
          .map((item) => item.existing!.id),
      );

      // 主站按团队层级裁剪响应。未返回任何四级时，不能推断仍在原位的三级节点下的叶子已删除。
      if (!hasFourthLevel) {
        const retainedParents = new Set(
          plan
            .filter(
              ({ existing, node, level }) =>
                level === 3 && existing?.level === 3 && existing.slug === node.slug,
            )
            .map(({ id }) => id),
        );
        for (const tag of existingTags) {
          if (tag.level === 4 && tag.parentId != null && retainedParents.has(tag.parentId)) {
            keptIds.add(tag.id);
          }
        }
      }

      // Soft-delete first so stale names stop competing with retained moves/renames.
      const staleIds = existingTags.filter((tag) => !keptIds.has(tag.id)).map((tag) => tag.id);
      if (!preserveMissing && staleIds.length) {
        await tx.assetTag.updateMany({
          where: { teamId: team.id, deletedAt: null, id: { in: staleIds } },
          data: { deletedAt: new Date() },
        });
      }

      // Only rows that are about to change name or parent need a temporary name.
      // Soft-deleted stale tags no longer occupy sibling names.
      const renameIds = new Set(changedPositions);
      const byKey = new Map(
        existingTags
          .filter((tag) => keptIds.has(tag.id))
          .map((tag) => [keyOf(tag.parentId, tag.name), tag]),
      );
      for (const item of plan) {
        if (item.parent && item.parent.id == null) continue;
        const holder = byKey.get(keyOf(item.parent?.id ?? null, item.node.name));
        if (holder && holder.id !== item.existing?.id && keptIds.has(holder.id)) {
          renameIds.add(holder.id);
        }
      }
      await writeTagRows(
        tx,
        team.id,
        [...renameIds].map((id) => ({ id, name: `__musedam_sync_${randomUUID()}` })),
        "rename",
      );

      const maxLevel = plan.reduce((max, item) => Math.max(max, item.level), 0);
      for (let level = 1; level <= maxLevel; level++) {
        const updates: TagWrite[] = [];
        const creates: PlannedTag[] = [];
        for (const item of plan) {
          if (item.level !== level) continue;
          const data = {
            name: item.node.name,
            slug: item.node.slug,
            sort: item.node.sort,
            level: item.level,
            parentId: item.parent?.id ?? null,
          };
          if (item.existing) {
            const tag = item.existing;
            if (
              changedPositions.has(tag.id) ||
              tag.name !== data.name ||
              tag.slug !== data.slug ||
              tag.sort !== data.sort ||
              tag.level !== data.level ||
              tag.parentId !== data.parentId
            ) {
              updates.push({ id: tag.id, ...data });
            }
          } else {
            creates.push(item);
          }
        }
        await writeTagRows(tx, team.id, updates, "update");
        for (let offset = 0; offset < creates.length; offset += TAG_WRITE_CHUNK) {
          const slice = creates.slice(offset, offset + TAG_WRITE_CHUNK);
          const created = await tx.assetTag.createManyAndReturn({
            data: slice.map((item) => ({
              teamId: team.id,
              name: item.node.name,
              slug: item.node.slug,
              sort: item.node.sort,
              level: item.level,
              parentId: item.parent?.id ?? null,
            })),
            select: { id: true, name: true, parentId: true },
          });
          const pending = new Map(
            slice.map((item) => [tagKey(item.parent?.id ?? null, item.node.name), item]),
          );
          for (const row of created) {
            const key = tagKey(row.parentId, row.name);
            const item = pending.get(key);
            if (!item) throw new Error("新建标签未能回填");
            item.id = row.id;
            pending.delete(key);
          }
          if (pending.size > 0) throw new Error("新建标签未能回填");
        }
      }
      if (changedPositions.size > 0) {
        const refreshedTags = await tx.assetTag.findMany({
          where: { teamId: team.id, deletedAt: null },
          select: { id: true, name: true, parentId: true },
        });
        const tagById = new Map(refreshedTags.map((tag) => [tag.id, tag]));
        const pathCache = new Map<number, string[]>();
        const hasChangedAncestor = (tagId: number): boolean => {
          let currentId: number | null = tagId;
          let depth = 0;
          while (currentId !== null && depth < 16) {
            if (changedPositions.has(currentId)) return true;
            currentId = tagById.get(currentId)?.parentId ?? null;
            depth++;
          }
          return false;
        };
        const getPath = (tagId: number): string[] => {
          const cached = pathCache.get(tagId);
          if (cached) return cached;
          const parts: string[] = [];
          let currentId: number | null = tagId;
          let depth = 0;
          while (currentId !== null && depth < 16) {
            const node = tagById.get(currentId);
            if (!node) break;
            parts.unshift(node.name);
            currentId = node.parentId;
            depth++;
          }
          pathCache.set(tagId, parts);
          return parts;
        };
        const affectedTagIds = refreshedTags
          .filter((tag) => hasChangedAncestor(tag.id))
          .map((tag) => tag.id);

        if (affectedTagIds.length > 0) {
          const personTags = await tx.assetPersonTag.findMany({
            where: {
              assetTagId: { in: affectedTagIds },
              assetPerson: { teamId: team.id },
            },
            select: { id: true, assetPersonId: true, assetTagId: true },
          });
          for (const personTag of personTags) {
            if (!personTag.assetTagId) continue;
            const nextPath = getPath(personTag.assetTagId);
            await tx.assetPersonTag.update({
              where: { id: personTag.id },
              data: { tagPath: nextPath },
            });
            affectedPersonIds.add(personTag.assetPersonId);
          }
        }
      }

      await bumpTagConfigVersion(tx, team.id);
      await assertTagImportOwnership(tx);
    },
    { timeout: 60000 },
  );

  if (affectedPersonIds.size > 0) {
    const persons = await prisma.assetPerson.findMany({
      where: { teamId: team.id, id: { in: [...affectedPersonIds] } },
      include: {
        images: { orderBy: [{ sort: "asc" }, { id: "asc" }], take: 1 },
        tags: {
          where: { assetTagId: { not: null }, assetTag: { deletedAt: null } },
          select: { assetTagId: true },
        },
      },
    });
    for (const person of persons) {
      if (!person.personTypeId) continue;
      schedulePushFeatureToMuseDAM({
        team,
        featureType: "person",
        identifierId: person.id,
        identifierName: person.name,
        identifierTypeId: person.personTypeId,
        identifierTypeName: person.personTypeName,
        firstImageObjectKey: person.images[0]?.objectKey,
        internalAssetTagIds: person.tags
          .map((t) => t.assetTagId)
          .filter((id): id is number => typeof id === "number"),
      });
    }
  }

  return result as MuseDAMTagTree;
}

const TAG_WRITE_CHUNK = 500;

type TagWrite = {
  id: number;
  name: string;
  slug?: string;
  sort?: number;
  level?: number;
  parentId?: number | null;
};

function tagKey(parentId: number | null, name: string) {
  return JSON.stringify([parentId, name]);
}

async function writeTagRows(
  tx: Prisma.TransactionClient,
  teamId: number,
  rows: TagWrite[],
  mode: "rename" | "update",
) {
  for (let offset = 0; offset < rows.length; offset += TAG_WRITE_CHUNK) {
    const payload = JSON.stringify(rows.slice(offset, offset + TAG_WRITE_CHUNK));
    if (mode === "rename") {
      await tx.$executeRaw`
        UPDATE "AssetTag" AS t SET "name" = p.name, "updatedAt" = now()
        FROM jsonb_to_recordset(${payload}::jsonb) AS p(id int, name text)
        WHERE t."deletedAt" IS NULL AND t."id" = p.id AND t."teamId" = ${teamId}`;
    } else {
      await tx.$executeRaw`
        UPDATE "AssetTag" AS t SET
          "name" = p.name,
          "slug" = p.slug,
          "sort" = p.sort,
          "level" = p.level,
          "parentId" = p."parentId",
          "updatedAt" = now()
        FROM jsonb_to_recordset(${payload}::jsonb) AS p(
          id int, name text, slug text, sort int, level int, "parentId" int
        )
        WHERE t."deletedAt" IS NULL AND t."id" = p.id AND t."teamId" = ${teamId}`;
    }
  }
}
