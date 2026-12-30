import { AUTH_TOKEN_HEADER, getAuthSession } from "@/app/(auth)/requestAuth";
import { withTagManagementAuth } from "@/app/tags/tagManagementAuth";
import { isAdminUserSlug } from "@/lib/admin";
import { reviewedBatch, restoreReviewedBatch } from "@/musedam/tags/restoreReviewedBatch";
import { repairInput, restoreHiddenTags } from "@/musedam/tags/restoreHiddenTags";
import { inspectTagConflicts } from "@/musedam/tags/syncFromMuseDAM";

export async function GET(request: Request) {
  if (!request.headers.get(AUTH_TOKEN_HEADER)) return new Response(null, { status: 401 });
  const session = await getAuthSession();
  if (!session?.team || !isAdminUserSlug(session.user?.slug)) {
    return new Response(null, { status: 403 });
  }
  try {
    const { id, slug } = session.team;
    return Response.json(await inspectTagConflicts({ id, slug }), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return new Response(null, { status: 502 });
  }
}

export async function POST(request: Request) {
  if (!request.headers.get(AUTH_TOKEN_HEADER)) return new Response(null, { status: 401 });
  const session = await getAuthSession();
  if (!session?.team || !isAdminUserSlug(session.user?.slug))
    return new Response(null, { status: 403 });
  const input = repairInput.or(reviewedBatch).safeParse(await request.json().catch(() => null));
  if (!input.success) return new Response(null, { status: 400 });
  return withTagManagementAuth(async ({ user, team }) => {
    if ("snapshot" in input.data) {
      const restored = await restoreReviewedBatch(team, user.id);
      console.info("Restored reviewed tag snapshot", { teamId: team.id, userId: user.id, restored });
      return { success: true, data: { restored } };
    }
    const restored = await restoreHiddenTags(team, user.id, input.data);
    console.info("Restored hidden fourth-level tags", {
      teamId: team.id,
      userId: user.id,
      restored,
      requestId: input.data.rejectedRequestId,
    });
    return { success: true, data: { restored } };
  })
    .then((result) => Response.json(result, { status: result.success ? 200 : 403 }))
    .catch((error) => {
      console.warn("Hidden tag repair aborted", {
        teamId: session.team!.id,
        error:
          error instanceof Error &&
          [
            "Team changed",
            "Tag conflicts changed",
            "Unmatched import",
            "Conflicts changed",
            "Mutation changed",
          ].includes(error.message)
            ? error.message
            : "repair failed",
      });
      return new Response(null, { status: 409 });
    });
}
