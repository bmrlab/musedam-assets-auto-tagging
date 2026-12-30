import { verifyInternalApiKey } from "@/lib/person/internal-api-auth";
import { resolvePersonImageUrl } from "@/lib/person/person-image-url";
import prisma from "@/prisma/prisma";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const byTagsSchema = z.object({
  teamSlug: z.string().trim().min(1).max(64),
  tagIds: z.array(z.union([z.string().trim().min(1), z.number().int().positive()])).max(5000),
});

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

function normalizeTagSlug(tagId: string | number): string {
  const raw = String(tagId).trim();
  if (raw.startsWith("g/")) return raw;
  if (/^\d+$/.test(raw)) return `g/${raw}`;
  return raw;
}

export async function POST(request: NextRequest) {
  const authError = verifyInternalApiKey(request);
  if (authError) return authError;

  const parsed = byTagsSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ success: false, message: "Invalid request payload" }, 400);
  }

  const { teamSlug, tagIds } = parsed.data;
  const team = await prisma.team.findUnique({
    where: { slug: teamSlug },
    select: { id: true, slug: true },
  });
  if (!team) {
    return json({ success: false, message: "Team not found" }, 404);
  }

  if (tagIds.length === 0) {
    return json([]);
  }

  const slugToRequestedTagIds = new Map<string, Array<string | number>>();
  for (const tagId of tagIds) {
    const slug = normalizeTagSlug(tagId);
    const list = slugToRequestedTagIds.get(slug) ?? [];
    if (!list.some((existing) => String(existing) === String(tagId))) {
      list.push(tagId);
    }
    slugToRequestedTagIds.set(slug, list);
  }

  const slugs = [...slugToRequestedTagIds.keys()];

  const personTags = await prisma.assetPersonTag.findMany({
    where: {
      assetPerson: {
        teamId: team.id,
      },
      assetTag: {
        teamId: team.id,
        deletedAt: null,
        slug: { in: slugs },
      },
    },
    include: {
      assetTag: {
        select: { slug: true },
      },
      assetPerson: {
        select: {
          id: true,
          name: true,
          personTypeName: true,
          images: {
            orderBy: [{ sort: "asc" }, { id: "asc" }],
            take: 1,
            select: { objectKey: true },
          },
        },
      },
    },
    orderBy: [{ sort: "asc" }, { id: "asc" }],
  });

  const results: Array<{
    tagId: string | number;
    identifierId: string;
    identifierName: string;
    identifierTypeName: string | null;
    identifierImagePath: string | null;
  }> = [];

  for (const row of personTags) {
    const slug = row.assetTag?.slug;
    if (!slug) continue;
    const requestedIds = slugToRequestedTagIds.get(slug) ?? [slug];
    const firstObjectKey = row.assetPerson.images[0]?.objectKey;
    const identifierImagePath = firstObjectKey
      ? resolvePersonImageUrl(firstObjectKey)
      : null;

    for (const requestedTagId of requestedIds) {
      results.push({
        tagId: requestedTagId,
        identifierId: row.assetPerson.id,
        identifierName: row.assetPerson.name,
        identifierTypeName: row.assetPerson.personTypeName || null,
        identifierImagePath,
      });
    }
  }

  return json(results);
}
