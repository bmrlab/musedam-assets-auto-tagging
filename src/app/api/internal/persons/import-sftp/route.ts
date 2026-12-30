import { kickQueueProcessing } from "@/app/(tagging)/queue";
import { verifyInternalApiKey } from "@/lib/person/internal-api-auth";
import { enqueueInternalSftpPersonImport } from "@/lib/person/person-import-jobs";
import prisma from "@/prisma/prisma";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const importSftpSchema = z.object({
  teamSlug: z.string().trim().min(1).max(64),
  objectKey: z.string().trim().min(1).max(1024),
  manifestObjectKey: z.string().trim().min(1).max(1024).optional(),
  updateMode: z.enum(["replace", "append"]).default("replace"),
  createMissingTags: z.boolean().default(false),
});

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  const authError = verifyInternalApiKey(request);
  if (authError) return authError;

  const parsed = importSftpSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ success: false, message: "Invalid request payload" }, 400);
  }

  const { teamSlug, objectKey, manifestObjectKey, updateMode, createMissingTags } = parsed.data;
  const team = await prisma.team.findUnique({
    where: { slug: teamSlug },
    select: { id: true, slug: true },
  });
  if (!team) {
    return json({ success: false, message: "Team not found" }, 404);
  }

  try {
    const result = await enqueueInternalSftpPersonImport({
      team,
      objectKey,
      manifestObjectKey,
      updateMode,
      createMissingTags,
    });
    kickQueueProcessing();
    return json(result, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to enqueue SFTP import";
    const status = message.includes("not found") ? 404 : 400;
    return json({ success: false, message }, status);
  }
}
