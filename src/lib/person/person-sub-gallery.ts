import "server-only";

import { slugToId } from "@/lib/slug";
import { fetchMuseDAMFolderSubIds } from "@/musedam/assets";
import { MuseDAMID } from "@/musedam/types";
import type { Prisma } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { randomUUID } from "node:crypto";

export const PERSON_FOLDER_SUB_GALLERY_RULES_KEY = "personFolderSubGalleryRules";

export type PersonFolderSubGalleryRule = {
  id: string;
  folderId?: string;
  folderSlug?: string;
  folderName: string;
  folderPathPrefix?: string;
  personTypeIds: string[];
  enabled: boolean;
};

type CachedFolderExpansion = {
  expiresAt: number;
  expandedFolderIdsByRoot: Map<string, Set<string>>;
};

const FOLDER_EXPANSION_CACHE_TTL_MS = 60_000;
const folderExpansionCache = new Map<string, CachedFolderExpansion>();

function extractNumericFolderId(rule: PersonFolderSubGalleryRule): string | null {
  if (rule.folderId?.trim()) {
    const raw = rule.folderId.trim();
    if (/^\d+$/.test(raw)) return raw;
    try {
      return slugToId("assetFolder", raw).toString();
    } catch {
      return null;
    }
  }
  if (rule.folderSlug?.trim()) {
    const raw = rule.folderSlug.trim();
    if (/^\d+$/.test(raw)) return raw;
    try {
      return slugToId("assetFolder", raw).toString();
    } catch {
      return null;
    }
  }
  return null;
}

function normalizePath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}

function parseRules(raw: unknown): PersonFolderSubGalleryRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: PersonFolderSubGalleryRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const folderName = typeof obj.folderName === "string" ? obj.folderName.trim() : "";
    const folderId = typeof obj.folderId === "string" ? obj.folderId.trim() : undefined;
    const folderSlug = typeof obj.folderSlug === "string" ? obj.folderSlug.trim() : undefined;
    const folderPathPrefix =
      typeof obj.folderPathPrefix === "string" ? obj.folderPathPrefix.trim() : undefined;
    const personTypeIds = Array.isArray(obj.personTypeIds)
      ? [...new Set(obj.personTypeIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
      : [];
    if (!folderName && !folderId && !folderSlug && !folderPathPrefix) continue;
    rules.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : randomUUID(),
      ...(folderId ? { folderId } : {}),
      ...(folderSlug ? { folderSlug } : {}),
      folderName: folderName || folderPathPrefix || folderSlug || folderId || "",
      ...(folderPathPrefix ? { folderPathPrefix } : {}),
      personTypeIds,
      enabled: obj.enabled !== false,
    });
  }
  return rules;
}

export async function getPersonFolderSubGalleryRules(
  teamId: number,
): Promise<PersonFolderSubGalleryRule[]> {
  const row = await prisma.teamConfig.findUnique({
    where: {
      teamId_key: {
        teamId,
        key: PERSON_FOLDER_SUB_GALLERY_RULES_KEY,
      },
    },
    select: { value: true },
  });
  return parseRules(row?.value);
}

export async function savePersonFolderSubGalleryRules(
  teamId: number,
  rules: PersonFolderSubGalleryRule[],
): Promise<PersonFolderSubGalleryRule[]> {
  const normalized = parseRules(rules);
  await prisma.teamConfig.upsert({
    where: {
      teamId_key: {
        teamId,
        key: PERSON_FOLDER_SUB_GALLERY_RULES_KEY,
      },
    },
    create: {
      teamId,
      key: PERSON_FOLDER_SUB_GALLERY_RULES_KEY,
      value: normalized as unknown as Prisma.InputJsonValue,
    },
    update: {
      value: normalized as unknown as Prisma.InputJsonValue,
    },
  });
  for (const key of folderExpansionCache.keys()) {
    if (key.startsWith(`${teamId}:`)) {
      folderExpansionCache.delete(key);
    }
  }
  return normalized;
}

async function getExpandedFolderIdsByRoot({
  team,
  rootFolderIds,
}: {
  team: { id: number; slug: string };
  rootFolderIds: string[];
}): Promise<Map<string, Set<string>>> {
  const uniqueRoots = [...new Set(rootFolderIds)].sort();
  if (uniqueRoots.length === 0) {
    return new Map();
  }

  const cacheKey = `${team.id}:${uniqueRoots.join(",")}`;
  const cached = folderExpansionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.expandedFolderIdsByRoot;
  }

  const expandedMap = new Map<string, Set<string>>();
  for (const id of uniqueRoots) {
    expandedMap.set(id, new Set([id]));
  }

  try {
    const subIdsByFolder = await fetchMuseDAMFolderSubIds({
      team,
      musedamFolderIds: uniqueRoots.map((id) => MuseDAMID.from(id)),
    });
    for (const [rootId, subIds] of Object.entries(subIdsByFolder ?? {})) {
      const set = expandedMap.get(rootId) ?? new Set([rootId]);
      for (const subId of subIds ?? []) {
        set.add(String(subId));
      }
      expandedMap.set(rootId, set);
    }
  } catch {
    for (const id of uniqueRoots) {
      expandedMap.set(id, new Set([id]));
    }
  }

  folderExpansionCache.set(cacheKey, {
    expiresAt: Date.now() + FOLDER_EXPANSION_CACHE_TTL_MS,
    expandedFolderIdsByRoot: expandedMap,
  });

  return expandedMap;
}

export async function resolveSubGalleryPersonTypeIds({
  team,
  folderIds,
  materializedPath,
}: {
  team: { id: number; slug?: string };
  folderIds?: Array<string | number>;
  materializedPath?: string | null;
}): Promise<string[] | undefined> {
  const rules = (await getPersonFolderSubGalleryRules(team.id)).filter(
    (rule) => rule.enabled && rule.personTypeIds.length > 0,
  );
  if (rules.length === 0) {
    return undefined;
  }

  const assetFolderIdSet = new Set(
    (folderIds ?? []).map((id) => String(id).trim()).filter(Boolean),
  );
  const assetPaths = (materializedPath ?? "")
    .split(" | ")
    .map(normalizePath)
    .filter(Boolean);

  const rootFolderIds = rules
    .map(extractNumericFolderId)
    .filter((id): id is string => Boolean(id));

  let expandedMap = new Map<string, Set<string>>();
  if (assetFolderIdSet.size > 0 && rootFolderIds.length > 0) {
    const resolvedSlug =
      team.slug ??
      (
        await prisma.team.findUnique({
          where: { id: team.id },
          select: { slug: true },
        })
      )?.slug;
    if (resolvedSlug) {
      expandedMap = await getExpandedFolderIdsByRoot({
        team: { id: team.id, slug: resolvedSlug },
        rootFolderIds,
      });
    } else {
      for (const id of rootFolderIds) {
        expandedMap.set(id, new Set([id]));
      }
    }
  }

  const matchedTypeIds = new Set<string>();

  for (const rule of rules) {
    let matched = false;
    const ruleFolderId = extractNumericFolderId(rule);

    if (ruleFolderId && assetFolderIdSet.size > 0) {
      const allowedFolderIds = expandedMap.get(ruleFolderId) ?? new Set([ruleFolderId]);
      for (const folderId of assetFolderIdSet) {
        if (allowedFolderIds.has(folderId)) {
          matched = true;
          break;
        }
      }
    }

    if (!matched && assetPaths.length > 0) {
      const prefixCandidate = rule.folderPathPrefix
        ? normalizePath(rule.folderPathPrefix)
        : !ruleFolderId && rule.folderName
          ? normalizePath(rule.folderName)
          : "";
      if (prefixCandidate) {
        for (const assetPath of assetPaths) {
          if (
            assetPath === prefixCandidate ||
            assetPath.startsWith(`${prefixCandidate}/`) ||
            assetPath.split("/").includes(prefixCandidate)
          ) {
            matched = true;
            break;
          }
        }
      }
    }

    if (matched) {
      for (const typeId of rule.personTypeIds) {
        matchedTypeIds.add(typeId);
      }
    }
  }

  return matchedTypeIds.size > 0 ? [...matchedTypeIds] : undefined;
}
