import { bumpTagConfigVersion } from "@/lib/tagging/tag-config-version";
import { assertTagImportOwnership, runTagImportExclusive } from "@/lib/tagging/tag-import-lock";
import prisma from "@/prisma/prisma";
import { createHash } from "node:crypto";
import "server-only";
import { z } from "zod";
import { inspectTagConflicts } from "./syncFromMuseDAM";

// Only the reviewed snapshot can be applied. No client-supplied rows or arbitrary restore targets.
const reviewed = "83ee8c2a8ade25802732092c7a64c92d22198085b661eb611eec9f3ede199e70";
export const reviewedBatch = z.object({ snapshot: z.literal(reviewed) }).strict();

type Inspection = Awaited<ReturnType<typeof inspectTagConflicts>>;
export function verifiedBatch(report: Inspection) {
  const rows = [...report.conflicts].sort((a, b) => a.id - b.id);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        report.teamId,
        report.teamSlug,
        rows.map((x) => [x.id, x.slug, x.parentId, x.name, x.level, x.deletedAt, x.remotePath]),
      ]),
    )
    .digest("hex");
  if (
    fingerprint !== reviewed ||
    report.pendingSince ||
    report.localOnly.length ||
    rows.some(
      (x) => x.activeId !== null || !x.deletedAt || !x.slug || x.remotePath.length !== x.level,
    )
  )
    throw new Error("Tag conflicts changed");
  return rows;
}

export async function restoreReviewedBatch(team: { id: number; slug: string }, userId: number) {
  return runTagImportExclusive(team.id, userId, async () => {
    const report = await inspectTagConflicts(team);
    const rows = verifiedBatch(report);
    return prisma.$transaction(
      async (tx) => {
        await assertTagImportOwnership(tx);
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${team.id}::int, 5521735::int)::text`;
        const active = await tx.assetTag.findMany({
          where: { teamId: team.id, deletedAt: null },
          select: { id: true, slug: true, parentId: true, name: true, level: true },
        });
        const parents = new Map([...active, ...rows].map((x) => [x.slug, x]));
        if (parents.size !== active.length + rows.length) throw new Error("Tag conflicts changed");
        const changes = rows.map((row) => {
          const parent = row.remoteParentSlug === null ? null : parents.get(row.remoteParentSlug);
          if (
            parent === undefined ||
            (parent?.level ?? 0) !== row.level - 1 ||
            (parent && parent.name !== row.remotePath.at(-2)) ||
            (row.parentId !== (parent?.id ?? null) && row.level !== 2)
          )
            throw new Error("Tag conflicts changed");
          return {
            id: row.id,
            slug: row.slug,
            name: row.name,
            level: row.level,
            old_parent: row.parentId,
            new_parent: parent?.id ?? null,
            deleted: row.deletedAt,
            sort: row.remoteSort,
          };
        });
        if (changes.filter((c) => c.old_parent !== c.new_parent).length !== 4)
          throw new Error("Tag conflicts changed");
        const configuration = () => tx.assetTag.findMany({
          where: { teamId: team.id, id: { in: rows.map(row => row.id) } },
          select: { id: true, slug: true, extra: true, taggingEnabled: true },
          orderBy: { id: "asc" },
        });
        const before = await configuration();
        const count = await tx.$executeRaw`
        UPDATE "AssetTag" t SET "deletedAt" = NULL, "updatedAt" = now(),
          "parentId" = p.new_parent, "sort" = p.sort
        FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb)
          AS p(id int, slug text, name text, level int, old_parent int, new_parent int, deleted timestamptz, sort int)
        WHERE t."teamId" = ${team.id} AND t.id = p.id AND t.slug = p.slug AND t.name = p.name
          AND t.level = p.level AND t."parentId" IS NOT DISTINCT FROM p.old_parent
          AND date_trunc('milliseconds', t."deletedAt") = p.deleted`;
        if (count !== rows.length) throw new Error("Conflicts changed");
        if (JSON.stringify(before) !== JSON.stringify(await configuration()))
          throw new Error("Conflicts changed");
        await bumpTagConfigVersion(tx, team.id);
        await assertTagImportOwnership(tx);
        return count;
      },
      { timeout: 30000 },
    );
  });
}
