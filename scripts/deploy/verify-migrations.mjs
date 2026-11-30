import { realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

export function verifyMigrationState(expected, history) {
  const applied = new Set(
    history
      .filter((row) => row.finished_at && !row.rolled_back_at)
      .map((row) => row.migration_name),
  );
  const missing = expected.filter((name) => !applied.has(name));
  const unfinished = history
    .filter((row) => !row.finished_at && !row.rolled_back_at)
    .map((row) => row.migration_name);
  return {
    check: "database-migrations",
    status: expected.length && !missing.length && !unfinished.length ? "passed" : "failed",
    expectedMigrations: expected,
    missing,
    unfinished,
  };
}

async function main() {
  const entries = await readdir(new URL("../../prisma/migrations/", import.meta.url), {
    withFileTypes: true,
  });
  const expected = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const { PrismaClient } = await import(
    fileURLToPath(new URL("../../src/prisma/client/index.js", import.meta.url))
  );
  const db = new PrismaClient();
  try {
    const report = await db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const history = await tx.$queryRawUnsafe(
          'SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"',
        );
        return verifyMigrationState(expected, history);
      },
      { timeout: 15_000 },
    );
    console.log(JSON.stringify(report));
    if (report.status !== "passed") process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(() => {
    // Prisma errors can include connection details; never forward their raw messages to CI.
    console.error(
      "Database migration verification failed. Check database connectivity and read permissions; connection details omitted.",
    );
    process.exitCode = 1;
  });
}
