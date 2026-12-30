import { bumpTagConfigVersion } from "@/lib/tagging/tag-config-version";
import { assertTagImportOwnership, runTagImportExclusive } from "@/lib/tagging/tag-import-lock";
import prisma from "@/prisma/prisma";
import "server-only";
import { z } from "zod";
import { inspectTagConflicts } from "./syncFromMuseDAM";

export const repairInput = z
  .object({
    teamId: z.number().int().positive(),
    teamSlug: z.string().regex(/^t\/\d+$/),
    pendingSince: z.string().datetime(),
    rejectedRequestId: z.string().regex(/^tag-tree-[a-f0-9-]{36}$/),
    deletedAt: z.string().datetime(),
    ids: z.array(z.number().int().positive()).min(1).max(1000),
  })
  .strict();

type Input = z.infer<typeof repairInput>;

/** 仅用于人工确认主站已拒绝的导入。不能自动复活普通删除，也不整树覆盖。 */
export async function restoreHiddenTags(
  team: { id: number; slug: string },
  userId: number,
  input: Input,
) {
  if (team.id !== input.teamId || team.slug !== input.teamSlug) throw new Error("Team changed");
  return runTagImportExclusive(team.id, userId, async () => {
    const { conflicts, pendingSince } = await inspectTagConflicts(team);
    const ids = new Set(input.ids);
    if (
      pendingSince?.toISOString() !== input.pendingSince ||
      ids.size !== input.ids.length ||
      conflicts.length !== ids.size ||
      new Set(conflicts.map((tag) => tag.slug)).size !== ids.size ||
      conflicts.some(
        (tag) =>
          !ids.has(tag.id) ||
          tag.level !== 4 ||
          !tag.sameAncestors ||
          tag.activeId !== null ||
          tag.deletedAt?.toISOString() !== input.deletedAt ||
          tag.path.length !== 4 ||
          JSON.stringify(tag.path) !== JSON.stringify(tag.remotePath),
      )
    ) {
      throw new Error("Tag conflicts changed");
    }
    return prisma.$transaction(async (tx) => {
      await assertTagImportOwnership(tx);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${team.id}::int, 5521735::int)::text`;
      // 主站明确拒绝的请求必须仍为 pending，任何已收到成功回执的请求均不允许走此流程。
      const cancelled = await tx.$executeRaw`UPDATE "TeamConfig"
        SET "value" = jsonb_set("value", '{state}', '"cancelled"'::jsonb), "updatedAt" = now()
        WHERE "teamId" = ${team.id} AND "key" LIKE 'tag-tree-import:%'
          AND "value"->>'requestId' = ${input.rejectedRequestId} AND "value"->>'state' = 'pending'
          AND NOT ("value" ? 'result')
          AND "updatedAt" BETWEEN ${pendingSince} AND ${pendingSince} + interval '1 minute'`;
      if (cancelled !== 1) throw new Error("Unmatched import");
      const restored = await tx.assetTag.updateMany({
        where: {
          teamId: team.id,
          level: 4,
          deletedAt: new Date(input.deletedAt),
          parent: { teamId: team.id, deletedAt: null, level: 3 },
          OR: conflicts.map(({ id, slug, parentId, name }) => ({ id, slug, parentId, name })),
        },
        data: { deletedAt: null },
      });
      if (restored.count !== ids.size) throw new Error("Conflicts changed");
      const cleared = await tx.teamConfig.deleteMany({
        where: { teamId: team.id, key: "tag-mutation-pending", updatedAt: pendingSince },
      });
      if (cleared.count !== 1) throw new Error("Mutation changed");
      await bumpTagConfigVersion(tx, team.id);
      await assertTagImportOwnership(tx);
      return restored.count;
    });
  });
}
