import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 从 MuseDAM 同步标签树：两边都有的保留 id；MuseDAM 没有的本地删除；MuseDAM 有而本地没有的新增。
 * 回归：之前是 deleteMany 全表再重建，所有 id 变化，审核项 / 特征库推荐标签的外键全部被置空。
 */

type Row = {
  id: number;
  teamId: number;
  name: string;
  slug: string | null;
  parentId: number | null;
  level: number;
  sort: number;
  deletedAt?: Date;
  extra?: { keywords: string[] };
  taggingEnabled?: boolean;
};

const mocks = vi.hoisted(() => {
  const rows: Row[] = [];
  let nextId = 1000;
  const assetTag = {
    findMany: vi.fn(async ({ where }: { where: { teamId: number } }) =>
      rows.filter((r) => r.teamId === where.teamId && !r.deletedAt).map((row) => ({ ...row })),
    ),
    create: vi.fn(async ({ data }: { data: Omit<Row, "id"> }) => {
      if (
        rows.some(
          (row) =>
            !row.deletedAt &&
            row.teamId === data.teamId &&
            row.parentId === data.parentId &&
            row.name === data.name,
        )
      ) {
        throw new Error("Duplicate sibling name");
      }
      const row = { id: nextId++, ...data };
      rows.push(row);
      return row;
    }),
    createManyAndReturn: vi.fn(async ({ data }: { data: Array<Omit<Row, "id">> }) => {
      const created = [];
      for (const item of data) created.push(await assetTag.create({ data: item }));
      return created;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: number }; data: Partial<Row> }) => {
      const row = rows.find((r) => r.id === where.id)!;
      const next = { ...row, ...data };
      if (
        rows.some(
          (other) =>
            !other.deletedAt &&
            other.id !== row.id &&
            other.teamId === next.teamId &&
            other.parentId === next.parentId &&
            other.name === next.name,
        )
      ) {
        throw new Error("Duplicate sibling name");
      }
      Object.assign(row, data);
      return row;
    }),
    findFirst: vi.fn(async (): Promise<Pick<Row, "id" | "slug" | "deletedAt"> | null> => null),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { teamId: number; id: { in: number[] } };
        data: Partial<Row>;
      }) => {
        const affected = rows.filter(
          (row) => row.teamId === where.teamId && where.id.in.includes(row.id),
        );
        affected.forEach((row) => Object.assign(row, data));
        return { count: affected.length };
      },
    ),
  };
  const executeRaw = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Array.from(strings).join(" ");
    const payload = JSON.parse(String(values[0])) as Array<Record<string, unknown>>;
    const teamId = Number(values[1]);
    const next = rows.map((row) => ({ ...row }));
    for (const item of payload) {
      const row = next.find((entry) => entry.id === item.id && entry.teamId === teamId && !entry.deletedAt);
      if (!row) throw new Error("missing tag");
      if (sql.includes('"slug"')) {
        row.name = String(item.name);
        row.slug = String(item.slug);
        row.sort = Number(item.sort);
        row.level = Number(item.level);
        row.parentId = (item.parentId ?? null) as number | null;
      } else {
        row.name = String(item.name);
      }
    }
    const seen = new Set<string>();
    for (const row of next) {
      if (row.deletedAt) continue;
      const key = JSON.stringify([row.teamId, row.parentId, row.name]);
      if (seen.has(key)) throw new Error("Duplicate sibling name");
      seen.add(key);
    }
    rows.splice(0, rows.length, ...next);
    return payload.length;
  });
  const transaction = vi.fn(
    async (
      fn: (tx: {
        assetTag: typeof assetTag;
        $queryRaw: ReturnType<typeof vi.fn>;
        $executeRaw: typeof executeRaw;
      }) => Promise<unknown>,
    ) => {
      const snapshot = rows.map((row) => ({ ...row }));
      try {
        return await fn({
          assetTag,
          $queryRaw: vi.fn(async () => []),
          $executeRaw: executeRaw,
        });
      } catch (error) {
        rows.splice(0, rows.length, ...snapshot);
        throw error;
      }
    },
  );
  return {
    rows,
    assetTag,
    executeRaw,
    transaction,
    reset: () => {
      rows.length = 0;
      nextId = 1000;
    },
    requestMuseDAMAPI: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/prisma/prisma", () => ({
  default: { assetTag: mocks.assetTag, $transaction: mocks.transaction },
}));
vi.mock("@/musedam/apiKey", () => ({
  retrieveTeamCredentials: vi.fn(async () => ({ apiKey: "k" })),
}));
vi.mock("@/musedam/lib", () => ({ requestMuseDAMAPI: mocks.requestMuseDAMAPI }));

import { idToSlug } from "@/lib/slug";
import { DeletedTagConflictError, syncTagsFromMuseDAM } from "@/musedam/tags/syncFromMuseDAM";
import { MuseDAMID } from "@/musedam/types";

const team = { id: 1, slug: idToSlug("team", MuseDAMID.from(77)) };
const seed = (row: Omit<Row, "teamId">) => mocks.rows.push({ teamId: 1, ...row });
const mid = (n: number) => MuseDAMID.from(n);
const slugOf = (n: number) => idToSlug("assetTag", mid(n));

describe("syncTagsFromMuseDAM", () => {
  beforeEach(() => {
    mocks.reset();
    vi.clearAllMocks();
    mocks.requestMuseDAMAPI.mockReset();
  });

  it("preserves missing branches and their configuration during merge recovery", async () => {
    seed({ id: 10, name: "品牌", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    seed({ id: 11, name: "子项", slug: slugOf(2), parentId: 10, level: 2, sort: 0, extra: { keywords: ["保留"] } });
    mocks.requestMuseDAMAPI.mockResolvedValue([{ id: mid(3), name: "新增", sort: 1, children: null }]);
    await syncTagsFromMuseDAM({ team, preserveMissing: true });
    expect(mocks.rows.filter(row => !row.deletedAt)).toHaveLength(3);
    expect(mocks.rows.find(row => row.id === 11)?.extra?.keywords).toEqual(["保留"]);
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
  });

  it("does not rebind an existing ID by name on a partial merge response", async () => {
    seed({ id: 10, name: "品牌", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue([{ id: mid(2), name: "品牌", sort: 1, children: null }]);
    await expect(syncTagsFromMuseDAM({ team, preserveMissing: true })).rejects.toThrow();
    expect(mocks.rows).toMatchObject([{ id: 10, slug: slugOf(1) }]);
  });

  it("keeps ids of tags that exist on both sides, adds missing ones, deletes stale ones", async () => {
    // 本地：车型信息(10) > 品牌(11) > 小米汽车(12)；CMF属性(20) > 基础色系(21) > 蓝色系(22)
    seed({ id: 10, name: "车型信息", slug: slugOf(1), parentId: null, level: 1, sort: 5 });
    seed({ id: 11, name: "品牌", slug: slugOf(2), parentId: 10, level: 2, sort: 5 });
    seed({ id: 12, name: "小米汽车", slug: slugOf(3), parentId: 11, level: 3, sort: 5 });
    seed({ id: 20, name: "CMF属性", slug: null, parentId: null, level: 1, sort: 0 });
    seed({ id: 21, name: "基础色系", slug: null, parentId: 20, level: 2, sort: 0 });
    seed({ id: 22, name: "蓝色系", slug: null, parentId: 21, level: 3, sort: 0 });

    // MuseDAM：车型信息 > 品牌 > 小米汽车（sort 变了）；车型信息 > 车型（新增）；没有 CMF属性
    mocks.requestMuseDAMAPI.mockResolvedValue([
      {
        id: mid(1),
        name: "车型信息",
        sort: 9,
        children: [
          {
            id: mid(2),
            name: "品牌",
            sort: 5,
            children: [{ id: mid(3), name: "小米汽车", sort: 5, children: null }],
          },
          { id: mid(4), name: "车型", sort: 3, children: null },
        ],
      },
    ]);

    await syncTagsFromMuseDAM({ team });

    const byName = (name: string) => mocks.rows.find((r) => !r.deletedAt && r.name === name);
    // 两边都有：id 不变
    expect(byName("车型信息")?.id).toBe(10);
    expect(byName("品牌")?.id).toBe(11);
    expect(byName("小米汽车")?.id).toBe(12);
    // sort 变化的被回填
    expect(byName("车型信息")?.sort).toBe(9);
    // MuseDAM 有、本地没有：新增，挂在原 id 的父节点下
    expect(byName("车型")).toMatchObject({ parentId: 10, level: 2, slug: slugOf(4) });
    // 本地有、MuseDAM 没有：连同子孙删除
    expect(byName("CMF属性")).toBeUndefined();
    expect(byName("基础色系")).toBeUndefined();
    expect(byName("蓝色系")).toBeUndefined();
    expect(mocks.rows.filter((row) => !row.deletedAt)).toHaveLength(4);

    expect(mocks.assetTag.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(mocks.assetTag.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.assetTag.updateMany.mock.calls[0][0].where.id.in.sort()).toEqual([20, 21, 22]);
  });

  it("does not touch rows that are already identical", async () => {
    seed({ id: 10, name: "车型信息", slug: slugOf(1), parentId: null, level: 1, sort: 5 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      { id: mid(1), name: "车型信息", sort: 5, children: null },
    ]);

    await syncTagsFromMuseDAM({ team });

    expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
    expect(mocks.rows[0].id).toBe(10);
  });

  it("backfills a missing slug on an existing tag without changing its id", async () => {
    seed({ id: 10, name: "车型信息", slug: null, parentId: null, level: 1, sort: 5 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      { id: mid(1), name: "车型信息", sort: 5, children: null },
    ]);

    await syncTagsFromMuseDAM({ team });

    expect(mocks.rows[0]).toMatchObject({ id: 10, slug: slugOf(1) });
    expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("syncs 4-level trees and keeps existing level-4 tags instead of deleting them", async () => {
    // 本地已有 4 级：车型信息(10) > 品牌(11) > 小米汽车(12) > SU7(13)
    seed({ id: 10, name: "车型信息", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    seed({ id: 11, name: "品牌", slug: slugOf(2), parentId: 10, level: 2, sort: 0 });
    seed({ id: 12, name: "小米汽车", slug: slugOf(3), parentId: 11, level: 3, sort: 0 });
    seed({ id: 13, name: "SU7", slug: slugOf(5), parentId: 12, level: 4, sort: 0 });

    mocks.requestMuseDAMAPI.mockResolvedValue([
      {
        id: mid(1),
        name: "车型信息",
        sort: 0,
        children: [
          {
            id: mid(2),
            name: "品牌",
            sort: 0,
            children: [
              {
                id: mid(3),
                name: "小米汽车",
                sort: 0,
                children: [
                  { id: mid(5), name: "SU7", sort: 0, children: null },
                  { id: mid(6), name: "YU7", sort: 1, children: null },
                ],
              },
            ],
          },
        ],
      },
    ]);

    await syncTagsFromMuseDAM({ team });

    const byName = (name: string) => mocks.rows.find((r) => !r.deletedAt && r.name === name);
    expect(byName("SU7")?.id).toBe(13);
    expect(byName("YU7")).toMatchObject({ parentId: 12, level: 4, slug: slugOf(6) });
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
    expect(mocks.rows).toHaveLength(5);
  });

  it("preserves the same id, AI configuration and children when MuseDAM renames a parent", async () => {
    seed({
      id: 10,
      name: "旧名称",
      slug: slugOf(1),
      parentId: null,
      level: 1,
      sort: 0,
      taggingEnabled: false,
      extra: { keywords: ["保留"] },
    });
    seed({ id: 11, name: "子标签", slug: slugOf(2), parentId: 10, level: 2, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      {
        id: mid(1),
        name: "新名称",
        sort: 1,
        children: [{ id: mid(2), name: "子标签", sort: 0, children: null }],
      },
    ]);
    await syncTagsFromMuseDAM({ team });
    expect(mocks.rows.find((row) => row.id === 10)).toMatchObject({
      name: "新名称",
      sort: 1,
      taggingEnabled: false,
      extra: { keywords: ["保留"] },
    });
    expect(mocks.rows.find((row) => row.id === 11)?.parentId).toBe(10);
    expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
  });

  it("moves an existing tag out of a stale parent without recreating it", async () => {
    seed({ id: 10, name: "旧父标签", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    seed({ id: 11, name: "保留标签", slug: slugOf(2), parentId: 10, level: 2, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      {
        id: mid(3),
        name: "新父标签",
        sort: 0,
        children: [{ id: mid(2), name: "保留标签", sort: 0, children: null }],
      },
    ]);
    await syncTagsFromMuseDAM({ team });
    const parent = mocks.rows.find((row) => row.slug === slugOf(3));
    expect(mocks.rows.find((row) => row.id === 11)).toMatchObject({ parentId: parent?.id });
    expect(mocks.rows.find((row) => row.id === 10)?.deletedAt).toBeInstanceOf(Date);
    expect(mocks.assetTag.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(mocks.assetTag.updateMany.mock.calls[0][0].where.id.in).toEqual([10]);
  });

  it("keeps identity when two same-level tags exchange names", async () => {
    seed({ id: 10, name: "A", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    seed({ id: 11, name: "B", slug: slugOf(2), parentId: null, level: 1, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      { id: mid(1), name: "B", sort: 0, children: null },
      { id: mid(2), name: "A", sort: 0, children: null },
    ]);
    await syncTagsFromMuseDAM({ team });
    expect(mocks.rows.find((row) => row.id === 10)?.name).toBe("B");
    expect(mocks.rows.find((row) => row.id === 11)?.name).toBe("A");
    expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
  });

  it("does not steal a tag by name when its MuseDAM id belongs to a renamed tag", async () => {
    seed({ id: 10, name: "A", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      { id: mid(2), name: "A", sort: 0, children: null },
      { id: mid(1), name: "B", sort: 0, children: null },
    ]);
    await syncTagsFromMuseDAM({ team });
    expect(mocks.rows.find((row) => row.id === 10)).toMatchObject({ name: "B", slug: slugOf(1) });
    expect(mocks.rows.find((row) => row.slug === slugOf(2))?.id).not.toBe(10);
  });

  it.each([
    null,
    {},
    [{ id: mid(1), name: "A", children: {} }],
    [
      { id: mid(1), name: "A" },
      { id: mid(1), name: "B" },
    ],
  ])("rejects malformed responses before changing local tags: %j", async (response) => {
    seed({ id: 10, name: "保留", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue(response);
    await expect(syncTagsFromMuseDAM({ team })).rejects.toThrow();
    expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
  });

  it("rolls back local changes on a write error", async () => {
    seed({ id: 10, name: "旧名称", slug: slugOf(1), parentId: null, level: 1, sort: 0 });
    mocks.requestMuseDAMAPI.mockResolvedValue([
      { id: mid(1), name: "新名称", sort: 0, children: null },
      { id: mid(2), name: "新标签", sort: 0, children: null },
    ]);
    mocks.assetTag.createManyAndReturn.mockRejectedValueOnce(new Error("write failed"));
    await expect(syncTagsFromMuseDAM({ team })).rejects.toThrow("write failed");
    expect(mocks.rows).toEqual([
      { id: 10, teamId: 1, name: "旧名称", slug: slugOf(1), parentId: null, level: 1, sort: 0 },
    ]);
    expect(mocks.transaction).toHaveBeenCalled();
  });

  it("is idempotent when syncing the same tree twice", async () => {
    mocks.requestMuseDAMAPI.mockResolvedValue([{ id: mid(1), name: "A", sort: 0, children: null }]);
    await syncTagsFromMuseDAM({ team });
    const originalId = mocks.rows[0].id;
    vi.clearAllMocks();
    await syncTagsFromMuseDAM({ team });
    expect(mocks.rows[0].id).toBe(originalId);
    expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
    expect(mocks.assetTag.updateMany).not.toHaveBeenCalled();
  });
});

it("rejects stale remote snapshots containing a tombstoned slug", async () => {
  mocks.reset();
  vi.clearAllMocks();
  mocks.requestMuseDAMAPI.mockResolvedValue([
    { id: mid(1), name: "deleted", sort: 0, children: null },
  ]);
  mocks.assetTag.findFirst.mockResolvedValueOnce({ id: 7, slug: "g/1", deletedAt: new Date() });
  await expect(syncTagsFromMuseDAM({ team })).rejects.toThrow(DeletedTagConflictError);
  expect(mocks.assetTag.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { teamId: team.id, deletedAt: { not: null }, slug: { in: ["g/1"] } },
  }));
  expect(mocks.assetTag.createManyAndReturn).not.toHaveBeenCalled();
});

vi.mock("@/lib/tagging/tag-config-version", () => ({ bumpTagConfigVersion: vi.fn() }));

vi.mock("@/lib/tagging/tag-import-lock", () => ({ assertTagImportOwnership: vi.fn() }));
