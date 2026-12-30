import "server-only";

import {
  classifyPersonFaceEmbeddings,
  detectPersonFaceBoxes,
  PersonDetectionBox,
  PersonTopMatch,
} from "@/lib/person/person-classification";
import { isAcceptedPersonFace } from "@/lib/person/person-match-policy";
import { resolveSubGalleryPersonTypeIds } from "@/lib/person/person-sub-gallery";
import {
  ClassificationRemoteImageInput,
  fetchRemotePersonImageInput,
} from "@/lib/tagging/classification-image";
import type { TaggingPersonRecommendation, TaggingPersonRecommendedTag } from "@/prisma/client";
import prisma from "@/prisma/prisma";

function normalizePersonRecommendedTags({
  tags,
  match,
}: {
  tags: PersonTopMatch["recommendedTags"];
  match: Pick<PersonTopMatch, "assetPersonId" | "personName" | "detectionIndex" | "confidence">;
}): TaggingPersonRecommendedTag[] {
  const seen = new Set<number>();

  return tags.flatMap((tag) => {
    if (!tag.assetTagId || seen.has(tag.assetTagId)) {
      return [];
    }

    seen.add(tag.assetTagId);

    return [
      {
        assetTagId: tag.assetTagId,
        tagPath: Array.isArray(tag.tagPath) ? tag.tagPath.map(String) : [],
        assetPersonId: match.assetPersonId,
        personName: match.personName,
        detectionIndex: match.detectionIndex,
        confidence: match.confidence,
      },
    ];
  });
}

function normalizePersonMatch(match: PersonTopMatch) {
  return {
    assetPersonId: match.assetPersonId,
    personName: match.personName,
    personTypeId: match.personTypeId,
    personTypeName: match.personTypeName,
    rawSimilarity: match.rawSimilarity,
    similarity: match.similarity,
    confidence: match.confidence,
    detectionIndex: match.detectionIndex,
    supportingReferenceCount: match.supportingReferenceCount,
    recommendedTags: normalizePersonRecommendedTags({
      tags: match.recommendedTags,
      match,
    }),
  };
}

function serializeDetectionBox(box: PersonDetectionBox) {
  return {
    xMin: box.xMin,
    yMin: box.yMin,
    xMax: box.xMax,
    yMax: box.yMax,
    score: box.score,
    label: box.label,
  };
}

export type PersonFaceDetectionForClassification = {
  detections: PersonDetectionBox[];
  faceCount: number;
  found: boolean;
};

/**
 * Fetch the person image and run face detection (+ embeddings).
 * Call this once, then reuse the result for AI tagging inputs and person matching.
 */
export async function detectAssetPersonFaces({
  imageUrl,
  imageInput: providedImageInput,
}: {
  imageUrl?: string | null;
  imageInput?: ClassificationRemoteImageInput | null;
}): Promise<PersonFaceDetectionForClassification | null> {
  if (!providedImageInput && !imageUrl) {
    return null;
  }

  const imageInput =
    providedImageInput ??
    (await fetchRemotePersonImageInput(imageUrl as string, "person classification"));

  return detectPersonFaceBoxes({
    imageBase64: imageInput.dataUrl,
    includeEmbedding: true,
  });
}

async function buildPersonRecommendationFromDetection({
  teamId,
  detection,
  personTypeIds,
}: {
  teamId: number;
  detection: PersonFaceDetectionForClassification;
  personTypeIds?: string[];
}): Promise<TaggingPersonRecommendation> {
  const faces = detection.detections
    .map((box: PersonDetectionBox, detectionIndex: number) =>
      box.embedding
        ? {
            detectionIndex,
            box,
            embedding: box.embedding,
          }
        : null,
    )
    .filter(
      (face): face is { detectionIndex: number; box: PersonDetectionBox; embedding: number[] } =>
        Boolean(face),
    );

  if (faces.length === 0) {
    return {
      noConfidentMatch: true,
      faceCount: detection.faceCount,
      faces: detection.detections.map((box, detectionIndex) => ({
        detectionIndex,
        box: serializeDetectionBox(box),
        topMatches: [],
        bestMatch: null,
        noConfidentMatch: true,
      })),
      recommendedTags: [],
    };
  }

  const result = await classifyPersonFaceEmbeddings({
    teamId,
    faces,
    personTypeIds,
  });

  const faceMap = new Map(result.faces.map((face) => [face.detectionIndex, face]));

  const recommendationFaces = detection.detections.map((box, detectionIndex) => {
    const face = faceMap.get(detectionIndex);

    if (!face) {
      return {
        detectionIndex,
        box: serializeDetectionBox(box),
        topMatches: [],
        bestMatch: null,
        noConfidentMatch: true,
      };
    }

    return {
      detectionIndex,
      box: serializeDetectionBox(box),
      topMatches: face.topMatches.map(normalizePersonMatch),
      bestMatch: face.bestMatch ? normalizePersonMatch(face.bestMatch) : null,
      noConfidentMatch: face.noConfidentMatch,
    };
  });

  const acceptedFaces = recommendationFaces.filter(isAcceptedPersonFace);
  const recommendedTags = acceptedFaces.flatMap((face) => face.bestMatch?.recommendedTags ?? []);

  return {
    noConfidentMatch: acceptedFaces.length === 0,
    faceCount: detection.faceCount,
    faces: recommendationFaces,
    recommendedTags,
  };
}

export async function classifyAssetPersonRecommendation({
  imageUrl,
  teamId,
  teamSlug,
  imageInput: providedImageInput,
  detection: providedDetection,
  personTypeIds: providedPersonTypeIds,
  assetMaterializedPath,
  assetFolderIds,
}: {
  teamId: number;
  teamSlug?: string;
  imageUrl?: string | null;
  imageInput?: ClassificationRemoteImageInput | null;
  detection?: PersonFaceDetectionForClassification | null;
  personTypeIds?: string[];
  assetMaterializedPath?: string | null;
  assetFolderIds?: Array<string | number>;
}): Promise<TaggingPersonRecommendation | null> {
  if (!providedDetection && !providedImageInput && !imageUrl) {
    return null;
  }

  const resolvedPersonTypeIds =
    providedPersonTypeIds !== undefined
      ? providedPersonTypeIds
      : assetMaterializedPath || (assetFolderIds && assetFolderIds.length > 0)
        ? await resolveSubGalleryPersonTypeIds({
            team: { id: teamId, slug: teamSlug },
            folderIds: assetFolderIds,
            materializedPath: assetMaterializedPath,
          })
        : undefined;

  const scopedTypeIds = resolvedPersonTypeIds?.filter(Boolean) ?? [];
  const referenceCount = await prisma.personVector.count({
    where: {
      teamId,
      enabled: true,
      status: "completed",
      ...(scopedTypeIds.length > 0 ? { personTypeId: { in: scopedTypeIds } } : {}),
    },
  });
  if (referenceCount === 0) {
    return null;
  }

  const detection =
    providedDetection ??
    (await detectAssetPersonFaces({
      imageUrl,
      imageInput: providedImageInput,
    }));

  if (!detection) {
    return null;
  }

  return buildPersonRecommendationFromDetection({
    teamId,
    detection,
    personTypeIds: scopedTypeIds.length > 0 ? scopedTypeIds : undefined,
  });
}
