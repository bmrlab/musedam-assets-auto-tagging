import { verifyInternalApiKey } from "@/lib/person/internal-api-auth";
import { setPersonVectorEnabledByPersonIdsTx } from "@/lib/person/pgvector";
import prisma from "@/prisma/prisma";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const statusSchema = z.object({
  teamSlug: z.string().trim().min(1).max(64),
  items: z
    .array(
      z.object({
        externalId: z.string().trim().min(1).max(128),
        enabled: z.boolean(),
      }),
    )
    .max(5000),
});

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  const authError = verifyInternalApiKey(request);
  if (authError) return authError;

  const parsed = statusSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ success: false, message: "Invalid request payload" }, 400);
  }

  const { teamSlug, items } = parsed.data;
  const team = await prisma.team.findUnique({
    where: { slug: teamSlug },
    select: { id: true, slug: true },
  });
  if (!team) {
    return json({ success: false, message: "Team not found" }, 404);
  }

  if (items.length === 0) {
    return json({ updatedCount: 0, notFoundExternalIds: [] });
  }

  const desiredByExternalId = new Map<string, boolean>();
  for (const item of items) {
    desiredByExternalId.set(item.externalId, item.enabled);
  }
  const externalIds = [...desiredByExternalId.keys()];

  const matchedPersons = await prisma.assetPerson.findMany({
    where: {
      teamId: team.id,
      externalId: { in: externalIds },
    },
    select: { id: true, externalId: true },
  });

  const personByExternalId = new Map<string, string>();
  for (const person of matchedPersons) {
    if (person.externalId) {
      personByExternalId.set(person.externalId, person.id);
    }
  }

  const enableIds: string[] = [];
  const disableIds: string[] = [];
  const notFoundExternalIds: string[] = [];

  for (const [extId, enabled] of desiredByExternalId) {
    const personId = personByExternalId.get(extId);
    if (!personId) {
      notFoundExternalIds.push(extId);
      continue;
    }
    if (enabled) {
      enableIds.push(personId);
    } else {
      disableIds.push(personId);
    }
  }

  await prisma.$transaction(async (tx) => {
    if (enableIds.length > 0) {
      await tx.assetPerson.updateMany({
        where: { teamId: team.id, id: { in: enableIds } },
        data: { enabled: true },
      });
      await setPersonVectorEnabledByPersonIdsTx(tx, {
        teamId: team.id,
        assetPersonIds: enableIds,
        enabled: true,
      });
    }

    if (disableIds.length > 0) {
      await tx.assetPerson.updateMany({
        where: { teamId: team.id, id: { in: disableIds } },
        data: { enabled: false },
      });
      await setPersonVectorEnabledByPersonIdsTx(tx, {
        teamId: team.id,
        assetPersonIds: disableIds,
        enabled: false,
      });
    }
  });

  return json({
    updatedCount: enableIds.length + disableIds.length,
    notFoundExternalIds,
  });
}
