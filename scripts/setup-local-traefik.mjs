import fs from "node:fs";
import path from "node:path";

const traefikDir =
  process.env.TRAEFIK_DIR || path.join(process.env.HOME || "", "Documents", "traefik");
const appHost = process.env.AUTO_TAGGING_HOST || "musedam-auto-tagging.test.tezign.com";
const portlessPort = process.env.PORTLESS_PORT || "1359";
const upstreamHost = process.env.TRAEFIK_UPSTREAM_HOST || "host.docker.internal";
const containerCertsDir = process.env.TRAEFIK_CONTAINER_CERTS || "/traefik/certs";
const configPath = path.join(traefikDir, "fileConfig.yml");

const routerHttpName = "musedam-auto-tagging-http";
const routerHttpsName = "musedam-auto-tagging-https";
const serviceName = "musedam-auto-tagging-service";
const certFile = `${containerCertsDir}/${appHost}.pem`;
const keyFile = `${containerCertsDir}/${appHost}-key.pem`;
const upstreamUrl = `http://${upstreamHost}:${portlessPort}`;

function insertAfterSectionHeader(content, headerPattern, block) {
  const match = headerPattern.exec(content);
  if (!match) {
    return null;
  }
  const insertPos = match.index + match[0].length;
  return `${content.slice(0, insertPos)}\n${block}${content.slice(insertPos)}`;
}

function replaceNamedBlock(content, keyName, indent, newBlock) {
  const escaped = keyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRe = new RegExp(`^${indent}${escaped}:\\n(?:(?:${indent}  .*|[ \\t]*)\\n)*`, "m");
  if (!blockRe.test(content)) {
    return null;
  }
  return content.replace(blockRe, `${newBlock}\n`);
}

function ensureBaselineConfig() {
  return [
    "http:",
    "  routers:",
    "",
    "  services:",
    "",
    "  middlewares:",
    "    redirect-https:",
    "      redirectScheme:",
    "        scheme: https",
    "        permanent: true",
    "",
    "tls:",
    "  certificates:",
    "",
  ].join("\n");
}

fs.mkdirSync(traefikDir, { recursive: true });
const existed = fs.existsSync(configPath);
const original = existed ? fs.readFileSync(configPath, "utf8") : ensureBaselineConfig();
let updated = original;

const httpRouterBlock = [
  `    ${routerHttpName}:`,
  "      entrypoints: [web]",
  `      rule: "Host(\`${appHost}\`)"`,
  `      service: ${serviceName}`,
  "      middlewares: [redirect-https]",
  "",
].join("\n");

const httpsRouterBlock = [
  `    ${routerHttpsName}:`,
  "      entrypoints: [websecure]",
  `      rule: "Host(\`${appHost}\`)"`,
  `      service: ${serviceName}`,
  "      tls: {}",
  "",
].join("\n");

const serviceBlock = [
  `    ${serviceName}:`,
  "      loadBalancer:",
  "        passHostHeader: true",
  "        servers:",
  `          - url: "${upstreamUrl}"`,
  "",
].join("\n");

const certEntryBlock = [`    - certFile: ${certFile}`, `      keyFile: ${keyFile}`].join("\n");

const replacedHttp = replaceNamedBlock(updated, routerHttpName, "    ", httpRouterBlock);
if (replacedHttp !== null) {
  updated = replacedHttp;
} else {
  const next = insertAfterSectionHeader(updated, /^  routers:\s*$/m, httpRouterBlock);
  if (next === null) {
    throw new Error(`Could not find "  routers:" section in ${configPath}`);
  }
  updated = next;
}

const replacedHttps = replaceNamedBlock(updated, routerHttpsName, "    ", httpsRouterBlock);
if (replacedHttps !== null) {
  updated = replacedHttps;
} else {
  const next = insertAfterSectionHeader(updated, /^  routers:\s*$/m, httpsRouterBlock);
  if (next === null) {
    throw new Error(`Could not find "  routers:" section in ${configPath}`);
  }
  updated = next;
}

const replacedService = replaceNamedBlock(updated, serviceName, "    ", serviceBlock);
if (replacedService !== null) {
  updated = replacedService;
} else {
  const next = insertAfterSectionHeader(updated, /^  services:\s*$/m, serviceBlock);
  if (next === null) {
    throw new Error(`Could not find "  services:" section in ${configPath}`);
  }
  updated = next;
}

if (!/^    redirect-https:/m.test(updated)) {
  const redirectBlock = [
    "    redirect-https:",
    "      redirectScheme:",
    "        scheme: https",
    "        permanent: true",
    "",
  ].join("\n");
  const next = insertAfterSectionHeader(updated, /^  middlewares:\s*$/m, redirectBlock);
  if (next !== null) {
    updated = next;
  } else {
    updated = `${updated.trimEnd()}\n\n  middlewares:\n${redirectBlock}`;
  }
}

if (!updated.includes(`certFile: ${certFile}`)) {
  const next = insertAfterSectionHeader(updated, /^  certificates:\s*$/m, `${certEntryBlock}\n`);
  if (next !== null) {
    updated = next;
  } else if (/^tls:\s*$/m.test(updated)) {
    updated = insertAfterSectionHeader(updated, /^tls:\s*$/m, `  certificates:\n${certEntryBlock}\n`);
  } else {
    updated = `${updated.trimEnd()}\n\ntls:\n  certificates:\n${certEntryBlock}\n`;
  }
}

if (existed && updated === original) {
  console.log(`Traefik config already up to date: ${configPath}`);
  process.exit(0);
}

if (existed) {
  const backupPath = `${configPath}.auto-tagging-backup-${Math.floor(Date.now() / 1000)}`;
  fs.copyFileSync(configPath, backupPath);
  console.log(`Backed up existing Traefik config to ${backupPath}`);
}

fs.writeFileSync(configPath, updated, "utf8");
console.log(`Updated Traefik config: ${configPath}`);
console.log(`  https://${appHost} -> ${upstreamUrl}`);
