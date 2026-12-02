import { hasEnabledTaggingOutput } from "@/musedam/metadata";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/musedam/apiKey", () => ({ retrieveTeamCredentials: async () => ({ apiKey: "test" }) }));
vi.mock("@/musedam/lib", () => ({ requestMuseDAMAPI: mocks.request }));
const team = { id: 7, slug: "t/159944" };
beforeEach(() => vi.resetAllMocks());

it.each([true, false])("checks metadata capability independently of ordinary tags (%s)", async enabled => {
  mocks.request.mockResolvedValue({ enabled });
  await expect(hasEnabledTaggingOutput(team, { isTaggingEnabled: false, isMetadataEnabled: true })).resolves.toBe(enabled);
  expect(mocks.request).toHaveBeenCalledWith("/api/muse/metadata-ai-context", expect.objectContaining({ method: "POST" }));
});

it.each([true, false])("does not require metadata context for a tag-only or disabled team (%s)", async isTaggingEnabled => {
  await expect(hasEnabledTaggingOutput(team, { isTaggingEnabled, isMetadataEnabled: false })).resolves.toBe(isTaggingEnabled);
  expect(mocks.request).not.toHaveBeenCalled();
});

it("propagates unavailable capability instead of treating metadata tasks as free", async () => {
  mocks.request.mockRejectedValue(new Error("metadata unavailable"));
  await expect(hasEnabledTaggingOutput(team, { isTaggingEnabled: false, isMetadataEnabled: true })).rejects.toThrow("metadata unavailable");
});
