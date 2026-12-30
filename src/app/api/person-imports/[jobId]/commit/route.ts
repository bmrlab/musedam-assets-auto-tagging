import { getAuthSession } from "@/app/(auth)/requestAuth";
import { kickQueueProcessing } from "@/app/(tagging)/queue";
import { commitPersonImportJob } from "@/lib/person/person-import-jobs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const commitSchema = z.object({
  updateMode: z.enum(["replace", "append"]).default("replace"),
  createMissingTags: z.boolean().default(false),
});

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ jobId: string }> },
) {
  const session = await getAuthSession();
  if (!session?.user || !session.team) {
    return json({ success: false, message: "Authentication required" }, 401);
  }

  const { jobId } = await context.params;
  if (!z.string().uuid().safeParse(jobId).success) {
    return json({ success: false, message: "Invalid job ID" }, 400);
  }

  const rawBody = await request.json().catch(() => ({}));
  const parsed = commitSchema.safeParse(rawBody);
  if (!parsed.success) {
    return json({ success: false, message: "Invalid commit request" }, 400);
  }

  try {
    const data = await commitPersonImportJob({
      team: session.team,
      user: session.user,
      jobId,
      updateMode: parsed.data.updateMode,
      createMissingTags: parsed.data.createMissingTags,
    });
    kickQueueProcessing();
    return json({ success: true, data });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Commit failed";
    const status = message.includes("forbidden")
      ? 403
      : message.includes("not found")
        ? 404
        : 400;
    return json({ success: false, message }, status);
  }
}
