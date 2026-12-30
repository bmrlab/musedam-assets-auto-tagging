import "server-only";

import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export function verifyInternalApiKey(request: NextRequest): NextResponse | null {
  const configured = process.env.INTERNAL_API_KEY?.trim();
  if (!configured) {
    return NextResponse.json(
      { success: false, message: "Internal API key is not configured" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const provided = request.headers.get("x-internal-api-key")?.trim() ?? "";
  const expectedBuf = Buffer.from(configured, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");

  if (
    expectedBuf.byteLength !== providedBuf.byteLength ||
    !timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return NextResponse.json(
      { success: false, message: "Unauthorized" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }

  return null;
}
