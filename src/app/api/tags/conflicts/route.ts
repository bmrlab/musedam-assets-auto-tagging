import { AUTH_TOKEN_HEADER, getAuthSession } from "@/app/(auth)/requestAuth";
import { isAdminUserSlug } from "@/lib/admin";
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
