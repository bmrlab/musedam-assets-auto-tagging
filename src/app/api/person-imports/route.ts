import { getAuthSession } from "@/app/(auth)/requestAuth";
import {
  createPersonImportUpload,
  getLatestPersonImportJobForUser,
  getPersonImportJobStatus,
} from "@/lib/person/person-import-jobs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const createUploadSchema = z.object({
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/\.(zip|csv|xlsx)$/i),
  size: z.number().int().positive(),
  manifestFilename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/\.(csv|xlsx)$/i)
    .optional(),
  manifestSize: z.number().int().positive().optional(),
});

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  const session = await getAuthSession();
  if (!session?.user || !session.team) {
    return json({ success: false, message: "Authentication required" }, 401);
  }

  const parsed = createUploadSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ success: false, message: "Invalid import upload request" }, 400);
  }

  try {
    const data = await createPersonImportUpload({
      teamId: session.team.id,
      userId: session.user.id,
      filename: parsed.data.filename,
      size: parsed.data.size,
      manifestFilename: parsed.data.manifestFilename,
      manifestSize: parsed.data.manifestSize,
    });
    return json({ success: true, data });
  } catch (error) {
    return json(
      {
        success: false,
        message: error instanceof Error ? error.message : "Failed to initialize person import upload",
      },
      400,
    );
  }
}

export async function GET(request: NextRequest) {
  const session = await getAuthSession();
  if (!session?.user || !session.team) {
    return json({ success: false, message: "Authentication required" }, 401);
  }

  const jobId = request.nextUrl.searchParams.get("jobId");
  if (jobId) {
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

  const latest = await getLatestPersonImportJobForUser({
    teamId: session.team.id,
    userId: session.user.id,
  });
  return json({ success: true, data: latest });
}
