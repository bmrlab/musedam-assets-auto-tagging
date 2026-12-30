import { getAuthSession } from "@/app/(auth)/requestAuth";
import { getPersonImportJobStatus } from "@/lib/person/person-import-jobs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(
  _request: NextRequest,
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

  const status = await getPersonImportJobStatus({
    teamId: session.team.id,
    userId: session.user.id,
    jobId,
  });

  if (!status) {
    return json({ success: false, message: "Import job not found" }, 404);
  }

  return json({ success: true, data: status });
}
