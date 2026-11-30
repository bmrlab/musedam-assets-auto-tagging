// @vitest-environment node
import { PrismaClient } from "@/prisma/client";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const bin = process.env.MIGRATION_TEST_PG_BIN;
const runtime = process.env.MIGRATION_TEST_PRISMA_RUNTIME;
const execute = promisify(execFile);

// Starts a fresh loopback-only instance; never reads the application's DATABASE_URL.
describe.skipIf(!bin || !runtime)("production migration entrypoint — isolated PostgreSQL", () => {
  let directory: string, app: string, data: string;
  let started = false;
  let db: PrismaClient | undefined;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "tagging-release-pg-"));
    app = join(directory, "app");
    data = join(directory, "data");
    const password = randomBytes(24).toString("hex");
    const passwordFile = join(directory, "init-password");
    await writeFile(passwordFile, password, { mode: 0o600 });
    await execute(
      join(bin!, "initdb"),
      [
        "-D",
        data,
        "-U",
        "postgres",
        "--auth=scram-sha-256",
        "--pwfile=" + passwordFile,
        "--locale=C",
        "--encoding=UTF8",
      ],
      { timeout: 30000 },
    );
    await unlink(passwordFile);
    const probe = createServer();
    await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((done) => probe.close(() => done()));
    await execute(
      join(bin!, "pg_ctl"),
      [
        "-D",
        data,
        "-l",
        join(directory, "postgres.log"),
        "-o",
        "-h 127.0.0.1 -p " + port,
        "-w",
        "start",
      ],
      { timeout: 30000 },
    );
    started = true;
    const url = `postgresql://postgres:${password}@127.0.0.1:${port}/`;
    const admin = new PrismaClient({ datasources: { db: { url: url + "postgres" } } });
    try {
      await admin.$executeRawUnsafe("CREATE DATABASE auto_tagging_migration_release_test");
    } finally {
      await admin.$disconnect();
    }
    const databaseUrl = url + "auto_tagging_migration_release_test";
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    env = {
      ...process.env,
      DATABASE_URL: databaseUrl,
      PATH: join(runtime!, "node_modules/.bin") + ":" + process.env.PATH,
    };
    await mkdir(join(app, "prisma/migrations"), { recursive: true });
    await writeFile(
      join(app, "prisma/schema.prisma"),
      `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
model ReleaseProbe {
  id Int @id
  value String
}
`,
    );
    await writeFile(
      join(app, "prisma/migrations/migration_lock.toml"),
      'provider = "postgresql"\n',
    );
    await mkdir(join(app, "scripts/deploy"), { recursive: true });
    await copyFile(
      "scripts/deploy/verify-migrations.mjs",
      join(app, "scripts/deploy/verify-migrations.mjs"),
    );
    await mkdir(join(app, "src/prisma"), { recursive: true });
    await symlink(resolve("src/prisma/client"), join(app, "src/prisma/client"), "dir");
  }, 60000);

  afterAll(async () => {
    await db?.$disconnect();
    if (started)
      await execute(join(bin!, "pg_ctl"), ["-D", data, "-w", "-t", "30", "stop", "-m", "fast"], {
        timeout: 35000,
      });
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("applies pending migrations, preserves data, verifies history and blocks startup on migration failure", async () => {
    const migration = async (name: string, sql: string) => {
      const folder = join(app, "prisma/migrations", name);
      await mkdir(folder);
      await writeFile(join(folder, "migration.sql"), sql);
    };
    const start = () =>
      spawnSync(
        "/bin/sh",
        [
          resolve("scripts/deploy/docker-entrypoint.sh"),
          process.execPath,
          "-e",
          'require("node:fs").writeFileSync("service-started", "yes")',
        ],
        { cwd: app, env, encoding: "utf8", timeout: 30000 },
      );
    const verify = () =>
      spawnSync(process.execPath, [join(app, "scripts/deploy/verify-migrations.mjs")], {
        cwd: app,
        env,
        encoding: "utf8",
        timeout: 30000,
      });

    await migration(
      "20260101000000_initial",
      'CREATE TABLE "ReleaseProbe" (id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO "ReleaseProbe" VALUES (1,\'retained\');',
    );
    expect(start().status).toBe(0);
    expect(verify().status).toBe(0);
    await migration(
      "20260102000000_index",
      'CREATE INDEX "ReleaseProbe_value_idx" ON "ReleaseProbe"(value);',
    );
    const pending = verify();
    expect(pending.status).toBe(1);
    expect(JSON.parse(pending.stdout).missing).toEqual(["20260102000000_index"]);
    expect(start().status).toBe(0);
    expect(JSON.parse(verify().stdout).status).toBe("passed");
    const repeat = start();
    expect(repeat.status).toBe(0);
    expect(repeat.stdout).toContain("No pending migrations to apply");
    expect(await db!.$queryRawUnsafe('SELECT * FROM "ReleaseProbe"')).toEqual([
      { id: 1, value: "retained" },
    ]);
    expect(
      await db!.$queryRawUnsafe('SELECT count(*)::int AS count FROM "_prisma_migrations"'),
    ).toEqual([{ count: 2 }]);

    await migration("20260103000000_invalid", "SELECT migration_test_missing_function();");
    await unlink(join(app, "service-started"));
    const failed = start();
    expect(failed.status).not.toBe(0);
    expect(failed.error).toBeUndefined();
    await expect(
      import("node:fs/promises").then(({ access }) => access(join(app, "service-started"))),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const report = verify();
    expect(report.status).toBe(1);
    expect(JSON.parse(report.stdout).unfinished).toEqual(["20260103000000_invalid"]);
    expect(await db!.$queryRawUnsafe('SELECT * FROM "ReleaseProbe"')).toEqual([
      { id: 1, value: "retained" },
    ]);
  }, 60000);
});
