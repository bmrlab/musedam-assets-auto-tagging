import "server-only";

import { resolvePersonImageUrl } from "@/lib/person/person-image-url";
import { getS3PublicObjectUrl } from "@/lib/s3";
import { slugToId } from "@/lib/slug";
import prisma from "@/prisma/prisma";

import { retrieveTeamCredentials } from "./apiKey";
import { saveFeatureToMuseDAM } from "./assets";
import { requestMuseDAMAPI } from "./lib";
import type { MuseDAMSaveFeatureType } from "./save-feature-types";

export async function resolveMuseDAMTagIdsForAssetTags(
  teamId: number,
  assetTagIds: number[],
): Promise<number[]> {
  if (assetTagIds.length === 0) {
    return [];
  }

  const unique = [...new Set(assetTagIds)];
  const tags = await prisma.assetTag.findMany({
    where: { deletedAt: null, teamId, id: { in: unique } },
    select: { id: true, slug: true },
  });

  const byId = new Map(tags.map((row) => [row.id, row]));
  const musedamTagIds: number[] = [];

  for (const id of unique) {
    const tag = byId.get(id);
    if (!tag?.slug) {
      continue;
    }
    try {
      musedamTagIds.push(Number(slugToId("assetTag", tag.slug).toString()));
    } catch {
      // slug is not a MuseDAM assetTag slug (e.g. not yet synced)
    }
  }

  return musedamTagIds;
}

/**
 * Notify MuseDAM after a tagging feature is created or updated.
 * Runs asynchronously; failures are logged and do not affect the server action result.
 */
export function schedulePushFeatureToMuseDAM(payload: {
  team: { id: number; slug: string };
  featureType: MuseDAMSaveFeatureType;
  identifierId: string;
  identifierName: string;
  identifierTypeId: string;
  identifierTypeName: string;
  firstImageObjectKey: string | undefined;
  internalAssetTagIds: number[];
}): void {
  const {
    team,
    featureType,
    identifierId,
    identifierName,
    identifierTypeId,
    identifierTypeName,
    firstImageObjectKey,
    internalAssetTagIds,
  } = payload;

  if (!firstImageObjectKey) {
    return;
  }

  void (async () => {
    try {
      const tagIdList = await resolveMuseDAMTagIdsForAssetTags(team.id, internalAssetTagIds);
      const identifierImagePath =
        featureType === "person"
          ? resolvePersonImageUrl(firstImageObjectKey)
          : getS3PublicObjectUrl(firstImageObjectKey);
      await saveFeatureToMuseDAM({
        team,
        featureType,
        identifierId,
        identifierName,
        identifierTypeId,
        identifierTypeName,
        identifierImagePath,
        tagIdList,
      });
    } catch (error) {
      console.warn("[MuseDAM] save-feature failed (non-blocking):", error);
    }
  })();
}

export async function deleteFeatureFromMuseDAM(
  teamOrSlug: string | { id: number; slug: string },
  identifierId: string,
): Promise<void> {
  if (!identifierId) {
    return;
  }

  try {
    const team =
      typeof teamOrSlug === "string"
        ? await prisma.team.findUnique({
            where: { slug: teamOrSlug },
            select: { id: true, slug: true },
          })
        : teamOrSlug;

    if (!team) {
      return;
    }

    const { apiKey } = await retrieveTeamCredentials({ team });
    await requestMuseDAMAPI("/api/muse/delete-feature", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: {
        identifierId,
      },
    });
  } catch (error) {
    console.warn("[MuseDAM] delete-feature failed (non-blocking):", error);
  }
}
