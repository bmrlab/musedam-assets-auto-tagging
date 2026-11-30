// @vitest-environment node
import { load } from "js-yaml";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { verifyDeployment } from "../scripts/deploy/verify-deployment.mjs";
import { verifyMigrationState } from "../scripts/deploy/verify-migrations.mjs";

const image = "musecr.azurecr.cn/muse/musedam-auto-tagging:v-test";
it("redacts database configuration when the real verifier cannot connect", () => {
  const secret = "DO_NOT_PRINT_DATABASE_URL";
  const result = spawnSync(process.execPath, [resolve("scripts/deploy/verify-migrations.mjs")], {
    env: { ...process.env, DATABASE_URL: secret },
    encoding: "utf8",
    timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).not.toContain(secret);
  expect(result.stderr).toContain("Database migration verification failed");
});

it("rejects unfinished or missing migrations while accepting resolved failures", () => {
  const expected = ["migration-a"];
  const applied = {
    migration_name: "migration-a",
    finished_at: "2026-11-30",
    rolled_back_at: null,
  };
  expect(verifyMigrationState(expected, [applied]).status).toBe("passed");
  expect(verifyMigrationState([], []).status).toBe("failed");
  expect(verifyMigrationState(expected, []).missing).toEqual(expected);
  const failed = { ...applied, finished_at: null };
  expect(verifyMigrationState(expected, [failed]).unfinished).toEqual(expected);
  expect(
    verifyMigrationState(expected, [applied, { ...failed, rolled_back_at: "2026-11-30" }]).status,
  ).toBe("passed");
});

it("rejects stale generations and zero replicas even when a Deployment reports readiness", () => {
  const deployment = {
    metadata: { generation: 2 },
    spec: {
      replicas: 1,
      template: { spec: { containers: [{ name: "musedam-auto-tagging", image }] } },
    },
    status: {
      observedGeneration: 1,
      replicas: 1,
      updatedReplicas: 1,
      readyReplicas: 1,
      availableReplicas: 1,
    },
  };
  expect(() => verifyDeployment(deployment, image)).toThrow(/rollout/);
  deployment.status.observedGeneration = 2;
  expect(verifyDeployment(deployment, image).status).toBe("passed");
  deployment.spec.replicas = 0;
  expect(() => verifyDeployment(deployment, image)).toThrow(/rollout/);
});

const workflow = load(
  await readFile(resolve(".github/workflows/build-push-deploy.yml"), "utf8"),
) as {
  jobs: Record<string, { steps: Array<{ name: string; run?: string; shell?: string }> }>;
};
const deploySteps = workflow.jobs["sync-and-deploy"].steps.filter((step) =>
  step.name.startsWith("Deploy and verify"),
);
it("runs release verification in both production regions", () => {
  expect(deploySteps.map((step) => step.name)).toEqual([
    "Deploy and verify China region",
    "Deploy and verify US region",
  ]);
});

for (const step of deploySteps) {
  it.each(["success", "command", "rollout", "database", "get", "image"])(
    `${step.name}: stops at the failed verification (%s) without leaking configuration`,
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), "workflow-release-verification-"));
      try {
        const bin = join(directory, "bin");
        await mkdir(bin);
        await writeFile(join(directory, "summary"), "");
        await writeFile(
          join(bin, "kubectl"),
          `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const action = args.find((arg) => ["get", "set", "rollout", "exec"].includes(arg));
const root = process.env.MOCK_DIRECTORY;
const mode = process.env.MOCK_MODE;
fs.appendFileSync(root + "/calls", JSON.stringify({ action, args }) + "\\n");
if (mode === action || (mode === "database" && action === "exec")) process.exit(7);
if (action === "set") fs.writeFileSync(root + "/updated", "yes");
if (action === "get") {
  const updated = fs.existsSync(root + "/updated");
  console.log(JSON.stringify({
    metadata: { generation: 2 },
    spec: { replicas: 1, template: { spec: { containers: [{
      name: "musedam-auto-tagging", image: updated && mode !== "image" ? process.env.RELEASE_IMAGE : "old-image",
      ...(mode === "command" ? { command: ["node", "server.js"] } : {}),
      env: [{ name: "DATABASE_URL", value: "DO_NOT_PRINT_DATABASE_SECRET" }]
    }] } } },
    status: { observedGeneration: 2, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 }
  }));
}
if (action === "exec") console.log('{"check":"database-migrations","status":"passed"}');
`,
          { mode: 0o755 },
        );
        expect(step.shell).toBe("bash");
        const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run!], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PATH: bin + ":" + process.env.PATH,
            RELEASE_IMAGE: image,
            MOCK_DIRECTORY: directory,
            MOCK_MODE: mode,
            GITHUB_STEP_SUMMARY: join(directory, "summary"),
          },
          encoding: "utf8",
          timeout: 15000,
        });
        expect(result.error).toBeUndefined();
        expect(result.stdout + result.stderr).not.toContain("DO_NOT_PRINT_DATABASE_SECRET");
        const calls = (await readFile(join(directory, "calls"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const expectedActions =
          mode === "get" || mode === "command"
            ? ["get"]
            : mode === "rollout"
              ? ["get", "set", "rollout"]
              : mode === "image"
                ? ["get", "set", "rollout", "get"]
                : ["get", "set", "rollout", "get", "exec"];
        expect(calls.map((call) => call.action)).toEqual(expectedActions);
        for (const call of calls) {
          expect(call.args.slice(0, 4)).toEqual([
            "--context",
            step.name.includes("China") ? "muse-aws-cn-prod" : "muse-aws-us-prod",
            "-n",
            "musedam",
          ]);
        }
        expect(result.status === 0).toBe(mode === "success");
        const summary = await readFile(join(directory, "summary"), "utf8");
        expect(summary.includes("verification passed")).toBe(mode === "success");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}
