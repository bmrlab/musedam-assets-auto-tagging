import "server-only";

import { schedulePushFeatureToMuseDAM } from "@/musedam/push-feature-to-musedam";
import type { AssetPerson, AssetPersonImage, AssetPersonTag } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { randomUUID } from "node:crypto";
import pLimit from "p-limit";
import { validateAndExtractSingleFaceEmbedding } from "./person-processing";
import {
  deletePersonVectorPointsByPersonTx,
  setPersonVectorPayloadByPersonTx,
  upsertPersonVectorPointsTx,
} from "./pgvector";

const UPSERT_FACE_CONCURRENCY = 4;

export type PersonUpsertMode = "replace" | "append";

export type PersonUpsertImageInput = {
  objectKey: string;
  mimeType: string;
  size: number;
  name?: string;
};

export type PersonUpsertTagInput = {
  assetTagId: number;
  tagPath: string[];
  sort?: number;
};

export type UpsertPersonInput = {
  team: { id: number; slug: string };
  externalId?: string | null;
  personId?: string;
  name: string;
  personTypeId: string;
  personTypeName: string;
  tags: PersonUpsertTagInput[];
  enabled: boolean;
  notes: string;
  images?: PersonUpsertImageInput[];
  updateMode?: PersonUpsertMode;
};

export type UpsertPersonRecord = AssetPerson & {
  images: AssetPersonImage[];
  tags: AssetPersonTag[];
};

export type UpsertPersonResult = {
  action: "created" | "updated";
  person: UpsertPersonRecord;
};

function normalizeExternalId(externalId?: string | null): string | null {
  const trimmed = externalId?.trim();
  return trimmed ? trimmed : null;
}

async function validateNewImagesBeforeWrite(images: PersonUpsertImageInput[]) {
  const limit = pLimit(UPSERT_FACE_CONCURRENCY);
  return Promise.all(
    images.map((image, index) =>
      limit(async () => {
        const identifier = image.name || image.objectKey || `image ${index + 1}`;
        const result = await validateAndExtractSingleFaceEmbedding({
          objectKey: image.objectKey,
          identifier,
        });
        return {
          image,
          embedding: result.embedding,
        };
      }),
    ),
  );
}

export async function findPersonByExternalId(teamId: number, externalId: string) {
  const normalized = normalizeExternalId(externalId);
  if (!normalized) return null;
  return prisma.assetPerson.findFirst({
    where: { teamId, externalId: normalized },
    include: {
      images: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
      tags: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
    },
  });
}

export async function upsertPerson(input: UpsertPersonInput): Promise<UpsertPersonResult> {
  const {
    team,
    personId,
    name,
    personTypeId,
    personTypeName,
    tags,
    enabled,
    notes,
    images = [],
    updateMode = "replace",
  } = input;
  const externalId = normalizeExternalId(input.externalId);
  const normalizedTags = tags.map((tag, index) => ({
    assetTagId: tag.assetTagId,
    tagPath: tag.tagPath,
    sort: tag.sort ?? index + 1,
  }));

  const existing = personId
    ? await prisma.assetPerson.findFirst({
        where: { id: personId, teamId: team.id },
        include: {
          images: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
          tags: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
        },
      })
    : externalId
      ? await findPersonByExternalId(team.id, externalId)
      : null;

  if (!existing) {
    if (images.length === 0) {
      throw new Error("At least one reference image is required to create a person");
    }

    const validated = await validateNewImagesBeforeWrite(images);
    const processedAt = new Date();
    const newPersonId = randomUUID();
    const preparedImages = validated.map(({ image, embedding }, index) => ({
      id: randomUUID(),
      objectKey: image.objectKey,
      mimeType: image.mimeType,
      size: image.size,
      sort: index + 1,
      pgvectorPointId: randomUUID(),
      embeddingModel: embedding.embedding.model_name,
      embeddedAt: processedAt,
      vector: embedding.embedding.vector,
    }));

    const created = await prisma.$transaction(async (tx) => {
      const person = await tx.assetPerson.create({
        data: {
          id: newPersonId,
          teamId: team.id,
          externalId,
          name,
          personTypeId,
          personTypeName,
          status: "completed",
          processingError: null,
          processedAt,
          enabled,
          notes,
          images: {
            create: preparedImages.map((img) => ({
              id: img.id,
              objectKey: img.objectKey,
              mimeType: img.mimeType,
              size: img.size,
              sort: img.sort,
              pgvectorPointId: img.pgvectorPointId,
              embeddingModel: img.embeddingModel,
              embeddedAt: img.embeddedAt,
            })),
          },
          tags: {
            create: normalizedTags,
          },
        },
        include: {
          images: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
          tags: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
        },
      });

      await upsertPersonVectorPointsTx(
        tx,
        preparedImages.map((img) => ({
          id: img.pgvectorPointId,
          vector: img.vector,
          payload: {
            teamId: team.id,
            assetPersonId: person.id,
            assetPersonImageId: img.id,
            personTypeId,
            enabled,
            status: "completed",
          },
        })),
      );

      return person;
    });

    schedulePushFeatureToMuseDAM({
      team,
      featureType: "person",
      identifierId: created.id,
      identifierName: created.name,
      identifierTypeId: personTypeId,
      identifierTypeName: personTypeName,
      firstImageObjectKey: created.images[0]?.objectKey,
      internalAssetTagIds: normalizedTags.map((tag) => tag.assetTagId),
    });

    return { action: "created", person: created };
  }

  if (images.length === 0) {
    const updated = await prisma.$transaction(async (tx) => {
      await tx.assetPersonTag.deleteMany({
        where: { assetPersonId: existing.id },
      });

      const person = await tx.assetPerson.update({
        where: { id: existing.id },
        data: {
          ...(externalId !== null ? { externalId } : {}),
          name,
          personTypeId,
          personTypeName,
          enabled,
          notes,
          tags: {
            create: normalizedTags,
          },
        },
        include: {
          images: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
          tags: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
        },
      });

      await setPersonVectorPayloadByPersonTx(tx, {
        teamId: team.id,
        assetPersonId: existing.id,
        payload: {
          enabled,
          personTypeId,
        },
      });

      return person;
    });

    schedulePushFeatureToMuseDAM({
      team,
      featureType: "person",
      identifierId: updated.id,
      identifierName: updated.name,
      identifierTypeId: personTypeId,
      identifierTypeName: personTypeName,
      firstImageObjectKey: updated.images[0]?.objectKey,
      internalAssetTagIds: normalizedTags.map((tag) => tag.assetTagId),
    });

    return { action: "updated", person: updated };
  }

  const validated = await validateNewImagesBeforeWrite(images);
  const processedAt = new Date();

  if (updateMode === "replace") {
    const preparedImages = validated.map(({ image, embedding }, index) => ({
      id: randomUUID(),
      objectKey: image.objectKey,
      mimeType: image.mimeType,
      size: image.size,
      sort: index + 1,
      pgvectorPointId: randomUUID(),
      embeddingModel: embedding.embedding.model_name,
      embeddedAt: processedAt,
      vector: embedding.embedding.vector,
    }));

    const updated = await prisma.$transaction(async (tx) => {
      await deletePersonVectorPointsByPersonTx(tx, {
        teamId: team.id,
        assetPersonId: existing.id,
      });

      await tx.assetPersonImage.deleteMany({
        where: { assetPersonId: existing.id },
      });

      await tx.assetPersonTag.deleteMany({
        where: { assetPersonId: existing.id },
      });

      const person = await tx.assetPerson.update({
        where: { id: existing.id },
        data: {
          ...(externalId !== null ? { externalId } : {}),
          name,
          personTypeId,
          personTypeName,
          status: "completed",
          processingError: null,
          processedAt,
          enabled,
          notes,
          images: {
            create: preparedImages.map((img) => ({
              id: img.id,
              objectKey: img.objectKey,
              mimeType: img.mimeType,
              size: img.size,
              sort: img.sort,
              pgvectorPointId: img.pgvectorPointId,
              embeddingModel: img.embeddingModel,
              embeddedAt: img.embeddedAt,
            })),
          },
          tags: {
            create: normalizedTags,
          },
        },
        include: {
          images: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
          tags: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
        },
      });

      await upsertPersonVectorPointsTx(
        tx,
        preparedImages.map((img) => ({
          id: img.pgvectorPointId,
          vector: img.vector,
          payload: {
            teamId: team.id,
            assetPersonId: person.id,
            assetPersonImageId: img.id,
            personTypeId,
            enabled,
            status: "completed",
          },
        })),
      );

      return person;
    });

    schedulePushFeatureToMuseDAM({
      team,
      featureType: "person",
      identifierId: updated.id,
      identifierName: updated.name,
      identifierTypeId: personTypeId,
      identifierTypeName: personTypeName,
      firstImageObjectKey: updated.images[0]?.objectKey,
      internalAssetTagIds: normalizedTags.map((tag) => tag.assetTagId),
    });

    return { action: "updated", person: updated };
  }

  const maxSort = existing.images.reduce((max, img) => Math.max(max, img.sort), 0);
  const preparedImages = validated.map(({ image, embedding }, index) => ({
    id: randomUUID(),
    objectKey: image.objectKey,
    mimeType: image.mimeType,
    size: image.size,
    sort: maxSort + index + 1,
    pgvectorPointId: randomUUID(),
    embeddingModel: embedding.embedding.model_name,
    embeddedAt: processedAt,
    vector: embedding.embedding.vector,
  }));

  const updated = await prisma.$transaction(async (tx) => {
    await tx.assetPersonTag.deleteMany({
      where: { assetPersonId: existing.id },
    });

    const person = await tx.assetPerson.update({
      where: { id: existing.id },
      data: {
        ...(externalId !== null ? { externalId } : {}),
        name,
        personTypeId,
        personTypeName,
        status: "completed",
        processingError: null,
        processedAt,
        enabled,
        notes,
        images: {
          create: preparedImages.map((img) => ({
            id: img.id,
            objectKey: img.objectKey,
            mimeType: img.mimeType,
            size: img.size,
            sort: img.sort,
            pgvectorPointId: img.pgvectorPointId,
            embeddingModel: img.embeddingModel,
            embeddedAt: img.embeddedAt,
          })),
        },
        tags: {
          create: normalizedTags,
        },
      },
      include: {
        images: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
        tags: { orderBy: [{ sort: "asc" }, { id: "asc" }] },
      },
    });

    await setPersonVectorPayloadByPersonTx(tx, {
      teamId: team.id,
      assetPersonId: existing.id,
      payload: {
        enabled,
        personTypeId,
        status: "completed",
      },
    });

    await upsertPersonVectorPointsTx(
      tx,
      preparedImages.map((img) => ({
        id: img.pgvectorPointId,
        vector: img.vector,
        payload: {
          teamId: team.id,
          assetPersonId: person.id,
          assetPersonImageId: img.id,
          personTypeId,
          enabled,
          status: "completed",
        },
      })),
    );

    return person;
  });

  schedulePushFeatureToMuseDAM({
    team,
    featureType: "person",
    identifierId: updated.id,
    identifierName: updated.name,
    identifierTypeId: personTypeId,
    identifierTypeName: personTypeName,
    firstImageObjectKey: updated.images[0]?.objectKey,
    internalAssetTagIds: normalizedTags.map((tag) => tag.assetTagId),
  });

  return { action: "updated", person: updated };
}
