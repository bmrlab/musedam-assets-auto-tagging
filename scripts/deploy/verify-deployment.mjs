import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function verifyDeployment(deployment, expectedImage) {
  const container = deployment.spec?.template?.spec?.containers?.find(
    (item) => item.name === "musedam-auto-tagging",
  );
  if (!container) throw new Error("Application container is missing");
  if (container.command?.length)
    throw new Error("Deployment command overrides the image migration entrypoint");
  if (expectedImage) {
    if (container.image !== expectedImage)
      throw new Error("Deployment image does not match this release");
    const desired = deployment.spec.replicas ?? 1;
    const status = deployment.status ?? {};
    if (
      desired < 1 ||
      !(status.observedGeneration >= deployment.metadata?.generation) ||
      status.updatedReplicas !== desired ||
      status.replicas !== desired ||
      !(status.readyReplicas >= desired) ||
      !(status.availableReplicas >= desired)
    )
      throw new Error("Deployment has not completed a nonzero replica rollout");
  }
  return {
    check: "deployment",
    status: "passed",
    image: container.image,
    entrypoint: "image-default",
    customArgs: Boolean(container.args?.length),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    // Do not print the input Deployment: it may contain literal environment secrets.
    const deployment = JSON.parse(readFileSync(0, "utf8"));
    console.log(JSON.stringify(verifyDeployment(deployment, process.argv[2])));
  } catch {
    console.error(
      "Deployment verification failed: check the container command, release image and rollout status. Configuration omitted to protect secrets.",
    );
    process.exitCode = 1;
  }
}
