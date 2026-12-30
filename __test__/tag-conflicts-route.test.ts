// @vitest-environment node
import { GET, POST } from "@/app/api/tags/conflicts/route";
import { expect, it, vi } from "vitest";

const { auth, inspect } = vi.hoisted(() => ({ auth: vi.fn(), inspect: vi.fn() }));
vi.mock("@/app/(auth)/requestAuth", () => ({
  AUTH_TOKEN_HEADER: "x-auth-token",
  getAuthSession: auth,
}));
vi.mock("@/lib/admin", () => ({ isAdminUserSlug: (slug: string) => slug === "u/1" }));
vi.mock("@/musedam/tags/syncFromMuseDAM", () => ({ inspectTagConflicts: inspect }));
vi.mock("server-only", () => ({}));
vi.mock("@/app/tags/tagManagementAuth", () => ({ withTagManagementAuth: vi.fn() }));
vi.mock("@/prisma/prisma", () => ({ default: {} }));
vi.mock("@/lib/tagging/tag-import-lock", () => ({}));
const url = "https://localhost/api/tags/conflicts?teamId=999";
const req = new Request(url, { headers: { "x-auth-token": "test" } });

it("requires explicit authentication and app admin access", async () => {
  expect((await GET(new Request(url))).status).toBe(401);
  auth.mockResolvedValue({ user: { slug: "u/2" }, team: { id: 1 } });
  expect((await GET(req)).status).toBe(403);
  expect((await POST(req)).status).toBe(403);
  expect(inspect).not.toHaveBeenCalled();
});

it("only inspects the authenticated team and never exposes upstream errors", async () => {
  const team = { id: 1, slug: "t/42" };
  auth.mockResolvedValue({ user: { slug: "u/1" }, team });
  inspect.mockResolvedValueOnce({ conflicts: [] }).mockRejectedValueOnce(new Error("private"));
  const response = await GET(req);
  expect(inspect).toHaveBeenCalledWith(team);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ conflicts: [] });
  const failure = await GET(req);
  expect(failure.status).toBe(502);
  expect(await failure.text()).toBe("");
});

it("rejects unreviewed batch requests even for an app administrator", async () => {
  auth.mockResolvedValue({ user: { slug: "u/1" }, team: { id: 1, slug: "t/42" } });
  const response = await POST(new Request(url, {
    method: "POST",
    headers: { "x-auth-token": "test" },
    body: JSON.stringify({ snapshot: "a".repeat(64) }),
  }));
  expect(response.status).toBe(400);
});
