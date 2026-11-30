// @vitest-environment node
import { load } from "js-yaml";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const entrypoint = resolve("scripts/deploy/docker-entrypoint.sh");

it("packages the exact locked Prisma dependency graph without application dependencies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tagging-prisma-package-"));
  try {
    const result = spawnSync(
      process.execPath,
      [resolve("scripts/prepare-migration-runtime.mjs"), directory],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const original = load(await readFile("pnpm-lock.yaml", "utf8")) as any;
    const isolated = load(await readFile(join(directory, "pnpm-lock.yaml"), "utf8")) as any;
    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    const prisma = original.importers["."].devDependencies.prisma;
    expect(manifest.dependencies).toEqual({ prisma: prisma.specifier });
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.packageManager).toBe(
      JSON.parse(await readFile("package.json", "utf8")).packageManager,
    );
    expect(isolated.importers).toEqual({ ".": { dependencies: { prisma } } });
    expect(isolated.packages).toEqual(original.packages);
    expect(isolated.snapshots).toEqual(original.snapshots);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([0, 37])(
  "gates service startup on migration success (migration exit %s)",
  async (migrationStatus) => {
    const directory = await mkdtemp(join(tmpdir(), "tagging-migration-entrypoint-"));
    try {
      await mkdir(join(directory, "node_modules/.bin"), { recursive: true });
      // Substitute only the CLI: exercise the real shell entrypoint without a database.
      await writeFile(
        join(directory, "node_modules/.bin/prisma"),
        `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync("events.jsonl", JSON.stringify({
  role: "migration", args: process.argv.slice(2), database: process.env.DATABASE_URL
}) + "\\n");
process.exit(${migrationStatus});
`,
        { mode: 0o755 },
      );
      const application = `
const fs = require("node:fs");
fs.appendFileSync("events.jsonl", JSON.stringify({
  role: "application", args: process.argv.slice(1), pid: process.pid
}) + "\\n");
process.exit(23);
`;
      const result = spawnSync(
        "/bin/sh",
        [
          entrypoint,
          process.execPath,
          "-e",
          application,
          "argument with spaces",
          "--role=workflow",
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            DATABASE_URL: "postgresql://fixture.invalid/test",
            PATH: join(directory, "node_modules/.bin") + ":" + process.env.PATH,
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(migrationStatus || 23);
      const events = (await readFile(join(directory, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events[0]).toEqual({
        role: "migration",
        args: ["migrate", "deploy", "--schema", "prisma/schema.prisma"],
        database: "postgresql://fixture.invalid/test",
      });
      if (migrationStatus === 0) {
        expect(events).toHaveLength(2);
        expect(events[1]).toEqual({
          role: "application",
          args: ["argument with spaces", "--role=workflow"],
          // exec replaces the entrypoint so the service receives container signals directly.
          pid: result.pid,
        });
      } else {
        expect(events).toHaveLength(1);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
