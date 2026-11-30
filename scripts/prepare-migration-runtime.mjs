import yaml from "js-yaml";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Package only the Prisma CLI, using the application's exact locked dependency graph.
const lock = yaml.load(await readFile(new URL("../pnpm-lock.yaml", import.meta.url), "utf8"));
const app = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const prisma = lock.importers["."].devDependencies.prisma;
const destination = resolve(process.argv[2]);
await mkdir(destination, { recursive: true });
await writeFile(
  resolve(destination, "package.json"),
  JSON.stringify({
    name: "musedam-auto-tagging-migrations",
    private: true,
    packageManager: app.packageManager,
    dependencies: { prisma: prisma.specifier },
    pnpm: { onlyBuiltDependencies: ["@prisma/engines"] },
  }),
);
await writeFile(
  resolve(destination, "pnpm-lock.yaml"),
  yaml.dump({
    ...lock,
    importers: { ".": { dependencies: { prisma } } },
  }),
);
