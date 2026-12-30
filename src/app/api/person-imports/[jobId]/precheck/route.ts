import { getAuthSession } from "@/app/(auth)/requestAuth";
import { precheckPersonImportJob } from "@/lib/person/person-import-jobs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const precheckSchema = z
  .object({
    manifestFileName: z.string().trim().min(1).max(255).optional(),
  })
  .optional();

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

  const rawBody = await request.json().catch(() => undefined);
  const parsed = precheckSchema.safeParse(rawBody);
  if (!parsed.success) {
    return json({ success: false, message: "Invalid precheck request" }, 400);
  }

  try {
    const data = await precheckPersonImportJob({
      team: session.team,
      user: session.user,
      jobId,
      manifestFileName: parsed.data?.manifestFileName,
    });
    return json({ success: true, data });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Precheck failed";
    const status = message.includes("not found") ? 404 : 400;
    return json({ success: false, message }, status);
  }
}
