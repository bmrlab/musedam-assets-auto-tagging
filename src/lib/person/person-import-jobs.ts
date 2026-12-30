import "server-only";

import { parseCsv, parseXlsx, splitBatchValues } from "@/app/(tagging)/tagging/batchFile";
import { MAX_TOTAL_NEW_REFERENCE_UPLOAD_BYTES } from "@/lib/brand/upload-constants";
import { rootLogger } from "@/lib/logging";
import {
  buildAssetPersonObjectKey,
  buildPersonImportObjectKey,
  getBrowserS3ObjectUploadUrl,
  headS3Object,
  signS3ObjectUrl,
  uploadS3Object,
} from "@/lib/s3";
import {
  createMissingBatchImportTagTrees,
  findMissingBatchImportTagPaths,
  normalizeBatchImportTagPath,
} from "@/lib/tagging/batch-import-tags";
import {
  BatchReferenceImageError,
  downloadAndPrepareBatchReferenceImage,
} from "@/lib/tagging/batch-reference-image";
import { assertQueueExecutionOwned, queueAbortSignal } from "@/lib/tagging/queue-execution";
import { buildParentInclude } from "@/lib/tagging/tag-level";
import { syncTagsFromMuseDAM } from "@/musedam/tags/syncFromMuseDAM";
import type { AssetPersonType, AssetTag, Prisma, TaggingQueueItem } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { getPersonTypeAccessForUser, type PersonTypeAccessMap } from "./person-permissions";
import { upsertPerson, type PersonUpsertImageInput, type PersonUpsertMode } from "./person-upsert";
import {
  normalizeZipEntryPath,
  openZipArchiveFromUrl,
  type ZipArchiveHandle,
  type ZipEntryHeader,
} from "./zip-reader";

export const PERSON_IMPORT_JOB_KIND = "person-library-import";
const PERSON_IMPORT_CONFIG_PREFIX = "person-import-job:";
const PERSON_IMPORT_UPLOAD_TTL_MS = 60 * 60 * 1000;
const MAX_PERSON_IMPORT_ZIP_BYTES = 1024 * 1024 * 1024;
const MAX_PERSON_IMPORT_MANIFEST_BYTES = 20 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"]);

export type PersonImportJobStatus =
  | "uploaded"
  | "prechecked"
  | "pending"
  | "processing"
  | "completed"
  | "failed";

export type PersonImportMissingPhoto = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  reference: string;
};

export type PersonImportRowError = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  message: string;
};

export type PersonImportSampleRow = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  personTypeName: string;
  action: "create" | "update" | "metadata_update";
  photoCount: number;
  tagCount: number;
  enabled: boolean;
  hasError: boolean;
  error?: string;
};

export type PersonImportPrecheckResult = {
  jobId: string;
  totalRows: number;
  toCreate: number;
  toUpdate: number;
  metadataOnlyUpdates: number;
  missingPhotos: PersonImportMissingPhoto[];
  missingTags: string[];
  syncedTagsFromMuseDAM: boolean;
  forbiddenTypes: string[];
  rowErrors: PersonImportRowError[];
  sampleRows: PersonImportSampleRow[];
  canCommit: boolean;
};

export type PersonImportFailureItem = {
  rowNumber: number;
  externalId: string | null;
  name: string;
  filename?: string;
  reason: string;
};

export type PersonImportJobProgress = {
  totalRows: number;
  processedRows: number;
  createdCount: number;
  updatedCount: number;
  failedCount: number;
  failures: PersonImportFailureItem[];
  message?: string;
};

export type PersonImportJobReceipt = {
  jobId: string;
  teamId: number;
  userId: number | null;
  source: "browser" | "internal-sftp";
  objectKey: string;
  filename: string;
  size: number;
  manifestObjectKey?: string;
  manifestFilename?: string;
  manifestSize?: number;
  createdAt: number;
  expiresAt: number;
  queueItemId?: number;
  options?: {
    updateMode: PersonUpsertMode;
    createMissingTags: boolean;
  };
  precheck?: PersonImportPrecheckResult;
};

export type PersonImportQueueExtra = {
  jobKind: typeof PERSON_IMPORT_JOB_KIND;
  jobId: string;
  userId: number | null;
  updateMode: PersonUpsertMode;
  createMissingTags: boolean;
};

export type PersonImportJobStatusResponse = {
  jobId: string;
  queueItemId: number | null;
  status: PersonImportJobStatus;
  filename: string;
  createdAt: number;
  updatedAt: string | null;
  options: {
    updateMode: PersonUpsertMode;
    createMissingTags: boolean;
  } | null;
  precheck: PersonImportPrecheckResult | null;
  progress: PersonImportJobProgress | null;
};

type ManifestColumnKey =
  | "externalId"
  | "name"
  | "personTypeName"
  | "tagPaths"
  | "facePhotos"
  | "enabled"
  | "notes";

type ParsedManifestRow = {
  rowNumber: number;
  externalId: string;
  name: string;
  personTypeName: string;
  tagPaths: string;
  facePhotos: string;
  enabled: string;
  notes: string;
};

type ResolvedPhotoRef =
  | { kind: "url"; url: string; displayName: string }
  | { kind: "zip"; entry: ZipEntryHeader; displayName: string };

type AssetTagWithParents = AssetTag & { parent?: AssetTagWithParents | null };

const MANIFEST_COLUMN_ALIASES: Record<ManifestColumnKey, string[]> = {
  externalId: [
    "external id",
    "externalid",
    "external_id",
    "外部编号",
    "外部id",
    "学号",
    "工号",
    "人员编号",
    "学生编号",
  ],
  name: ["person name", "name", "人物名称", "人物姓名", "姓名", "名称"],
  personTypeName: [
    "identity / role",
    "identity/role",
    "identity",
    "role",
    "person type",
    "group",
    "身份/角色",
    "身份 / 角色",
    "身份类型",
    "人物分组",
    "分组",
    "所属分组",
    "身份",
    "类型",
  ],
  tagPaths: ["linked tags", "tags", "tag paths", "关联标签", "标签", "标签路径"],
  facePhotos: [
    "face photos",
    "face photo download url",
    "face photo",
    "image download url",
    "photos",
    "image urls",
    "参考照片",
    "人脸照片",
    "人脸图片下载链接",
    "图片下载 URL",
    "图片下载URL",
    "图片链接",
    "照片",
  ],
  enabled: ["enabled status", "enabled", "status", "启用状态", "状态"],
  notes: ["notes", "note", "remarks", "备注", "备注信息"],
};

const FILE_ERROR_MESSAGES = {
  missingHeader: "Missing manifest header row",
  noDataRows: "Manifest contains no data rows",
  excelMissingWorksheet: "Excel file is missing a worksheet",
  excelInvalidStructure: "Invalid Excel file structure",
  excelUnsupportedCompression: "Excel file uses an unsupported compression method",
};

function jobConfigKey(jobId: string) {
  return `${PERSON_IMPORT_CONFIG_PREFIX}${jobId}`;
}

export function isPersonImportJob(item: Pick<TaggingQueueItem, "extra">): boolean {
  return (item.extra as Record<string, unknown> | null)?.jobKind === PERSON_IMPORT_JOB_KIND;
}

function normalizeHeaderName(value: string): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_（）()/\\-]+/g, "");
}

function parseManifestRows(rows: string[][]): {
  records: ParsedManifestRow[];
  errors: PersonImportRowError[];
} {
  const cleanedRows = rows.map((row) => row.map((cell) => String(cell ?? "")));
  while (
    cleanedRows.length > 0 &&
    cleanedRows[cleanedRows.length - 1].every((cell) => cell.trim().length === 0)
  ) {
    cleanedRows.pop();
  }

  const [headerRow, ...dataRows] = cleanedRows;
  if (!headerRow) {
    return {
      records: [],
      errors: [{ rowNumber: 1, externalId: null, name: "", message: FILE_ERROR_MESSAGES.missingHeader }],
    };
  }

  const aliasToKey = new Map<string, ManifestColumnKey>();
  for (const [key, aliases] of Object.entries(MANIFEST_COLUMN_ALIASES) as Array<
    [ManifestColumnKey, string[]]
  >) {
    for (const alias of aliases) {
      aliasToKey.set(normalizeHeaderName(alias), key);
    }
  }

  const headerMap: Partial<Record<ManifestColumnKey, number>> = {};
  headerRow.forEach((cell, index) => {
    const key = aliasToKey.get(normalizeHeaderName(cell));
    if (key && headerMap[key] === undefined) {
      headerMap[key] = index;
    }
  });

  const required: ManifestColumnKey[] = ["name", "personTypeName", "tagPaths"];
  const missingHeaders = required.filter((key) => headerMap[key] === undefined);
  if (missingHeaders.length > 0) {
    return {
      records: [],
      errors: [
        {
          rowNumber: 1,
          externalId: null,
          name: "",
          message: `Missing required columns: ${missingHeaders.join(", ")}`,
        },
      ],
    };
  }

  const getCell = (row: string[], key: ManifestColumnKey) => {
    const idx = headerMap[key];
    return idx === undefined ? "" : String(row[idx] ?? "").trim();
  };

  const records = dataRows
    .map((row, idx) => ({ row, rowNumber: idx + 2 }))
    .filter(({ row }) => row.some((cell) => String(cell ?? "").trim().length > 0))
    .map(({ row, rowNumber }) => ({
      rowNumber,
      externalId: getCell(row, "externalId"),
      name: getCell(row, "name"),
      personTypeName: getCell(row, "personTypeName"),
      tagPaths: getCell(row, "tagPaths"),
      facePhotos: getCell(row, "facePhotos"),
      enabled: getCell(row, "enabled"),
      notes: getCell(row, "notes"),
    }));

  if (records.length === 0) {
    return {
      records: [],
      errors: [{ rowNumber: 2, externalId: null, name: "", message: FILE_ERROR_MESSAGES.noDataRows }],
    };
  }

  return { records, errors: [] };
}

function parseEnabledCell(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (["true", "1", "yes", "y", "enabled", "启用", "已启用", "是"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n", "disabled", "禁用", "已禁用", "停用", "否"].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid Enabled Status value: "${value}"`);
}

function getExtension(path: string): string {
  const match = path.match(/\.[a-zA-Z0-9]+$/);
  return match ? match[0].toLowerCase() : "";
}

function isImageEntryPath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(getExtension(path));
}

function parseSpreadsheetBuffer(filename: string, buffer: Buffer): string[][] {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".csv")) {
    return parseCsv(buffer);
  }
  if (lower.endsWith(".xlsx")) {
    return parseXlsx(buffer, FILE_ERROR_MESSAGES);
  }
  throw new Error(`Unsupported manifest file type: ${filename}`);
}

function buildTagPath(tag: AssetTagWithParents): string[] {
  const path: string[] = [];
  let current: AssetTagWithParents | AssetTag | null = tag;
  while (current) {
    path.unshift(current.name);
    current =
      "parent" in current && current.parent
        ? (current.parent as AssetTagWithParents | AssetTag)
        : null;
  }
  return path;
}

async function buildTagPathLookup(teamId: number) {
  const tags = await prisma.assetTag.findMany({
    where: { deletedAt: null, teamId },
    include: buildParentInclude(),
  });
  const tagLookup = new Map<string, { assetTagId: number; tagPath: string[] }>();
  for (const tag of tags) {
    const tagPath = buildTagPath(tag as AssetTagWithParents);
    tagLookup.set(normalizeBatchImportTagPath(tagPath.join(" > ")), {
      assetTagId: tag.id,
      tagPath,
    });
  }
  return tagLookup;
}

function findManifestEntryInZip(
  entries: ZipEntryHeader[],
  preferredName?: string,
): ZipEntryHeader | null {
  const candidates = entries.filter((entry) => {
    const lower = entry.normalizedPath.toLowerCase();
    return lower.endsWith(".csv") || lower.endsWith(".xlsx");
  });
  if (candidates.length === 0) return null;

  if (preferredName?.trim()) {
    const normalizedPreferred = normalizeZipEntryPath(preferredName.trim()).toLowerCase();
    const exact = candidates.find((e) => e.normalizedPath.toLowerCase() === normalizedPreferred);
    if (exact) return exact;
  }

  const manifestNamed = candidates
    .filter((e) => {
      const base = e.normalizedPath.split("/").at(-1)?.toLowerCase() ?? "";
      return base.startsWith("manifest.");
    })
    .sort((a, b) => a.normalizedPath.split("/").length - b.normalizedPath.split("/").length);

  if (manifestNamed.length > 0) return manifestNamed[0];

  return candidates.sort(
    (a, b) => a.normalizedPath.split("/").length - b.normalizedPath.split("/").length,
  )[0];
}

function buildZipPhotoResolver(entries: ZipEntryHeader[], manifestDirPrefix: string) {
  const imageEntries = entries.filter((entry) => isImageEntryPath(entry.normalizedPath));
  const exactByLower = new Map<string, ZipEntryHeader>();
  for (const entry of imageEntries) {
    exactByLower.set(entry.normalizedPath.toLowerCase(), entry);
  }

  const resolveRelativeCandidates = (token: string): string[] => {
    const normalized = normalizeZipEntryPath(token);
    if (!normalized) return [];
    const results = [normalized];
    if (manifestDirPrefix && !normalized.toLowerCase().startsWith(manifestDirPrefix.toLowerCase())) {
      results.unshift(`${manifestDirPrefix}${normalized}`);
    }
    return results;
  };

  return (rawToken: string): ResolvedPhotoRef[] => {
    const token = rawToken.trim();
    if (!token) return [];
    if (/^https?:\/\//i.test(token)) {
      return [{ kind: "url", url: token, displayName: token }];
    }

    const candidates = resolveRelativeCandidates(token);
    const isFolderHint = token.endsWith("/") || token.endsWith("\\");

    if (!isFolderHint) {
      for (const candidate of candidates) {
        const matched = exactByLower.get(candidate.toLowerCase());
        if (matched) {
          return [{ kind: "zip", entry: matched, displayName: matched.normalizedPath }];
        }
      }
    }

    for (const candidate of candidates) {
      const folderPrefix = (candidate.endsWith("/") ? candidate : `${candidate}/`).toLowerCase();
      const folderMatches = imageEntries
        .filter((entry) => entry.normalizedPath.toLowerCase().startsWith(folderPrefix))
        .sort((a, b) => a.normalizedPath.localeCompare(b.normalizedPath));
      if (folderMatches.length > 0) {
        return folderMatches.map((entry) => ({
          kind: "zip",
          entry,
          displayName: entry.normalizedPath,
        }));
      }
    }

    return [];
  };
}

async function fetchS3ObjectBuffer(objectKey: string, maxBytes: number): Promise<Buffer> {
  const { signedUrl } = signS3ObjectUrl({ objectKey, expiresInSeconds: 600 });
  const response = await fetch(signedUrl, {
    cache: "no-store",
    signal: queueAbortSignal(AbortSignal.timeout(60_000)),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to read uploaded file (${response.status})`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("Uploaded file exceeds size limit");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("Uploaded file exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

async function openImportPackage(
  receipt: PersonImportJobReceipt,
  preferredManifestName?: string,
): Promise<{
  zipHandle: ZipArchiveHandle | null;
  manifestDirPrefix: string;
  manifestFilename: string;
  manifestBuffer: Buffer;
}> {
  const isZip = receipt.filename.toLowerCase().endsWith(".zip");
  let zipHandle: ZipArchiveHandle | null = null;
  let manifestDirPrefix = "";
  let manifestFilename = receipt.manifestFilename ?? receipt.filename;
  let manifestBuffer: Buffer;

  if (isZip) {
    const { signedUrl } = signS3ObjectUrl({ objectKey: receipt.objectKey, expiresInSeconds: 1800 });
    zipHandle = await openZipArchiveFromUrl(signedUrl, {
      signal: queueAbortSignal(AbortSignal.timeout(60_000)),
    });

    if (receipt.manifestObjectKey && receipt.manifestFilename) {
      manifestFilename = receipt.manifestFilename;
      manifestBuffer = await fetchS3ObjectBuffer(
        receipt.manifestObjectKey,
        MAX_PERSON_IMPORT_MANIFEST_BYTES,
      );
      const topFolders = new Set(
        zipHandle.entries
          .map((e) => e.normalizedPath.split("/")[0])
          .filter(Boolean),
      );
      if (topFolders.size === 1) {
        const onlyFolder = [...topFolders][0];
        if (zipHandle.entries.every((e) => e.normalizedPath.startsWith(`${onlyFolder}/`))) {
          manifestDirPrefix = `${onlyFolder}/`;
        }
      }
    } else {
      const manifestEntry = findManifestEntryInZip(zipHandle.entries, preferredManifestName);
      if (!manifestEntry) {
        throw new Error("ZIP archive does not contain a .csv or .xlsx manifest file");
      }
      manifestFilename = manifestEntry.normalizedPath;
      const lastSlash = manifestEntry.normalizedPath.lastIndexOf("/");
      manifestDirPrefix = lastSlash >= 0 ? manifestEntry.normalizedPath.slice(0, lastSlash + 1) : "";
      manifestBuffer = await zipHandle.readEntry(manifestEntry);
    }
  } else {
    manifestBuffer = await fetchS3ObjectBuffer(receipt.objectKey, MAX_PERSON_IMPORT_MANIFEST_BYTES);
  }

  return { zipHandle, manifestDirPrefix, manifestFilename, manifestBuffer };
}

export async function createPersonImportUpload({
  teamId,
  userId,
  filename,
  size,
  manifestFilename,
  manifestSize,
}: {
  teamId: number;
  userId: number;
  filename: string;
  size: number;
  manifestFilename?: string;
  manifestSize?: number;
}) {
  const lower = filename.toLowerCase();
  if (!lower.endsWith(".zip") && !lower.endsWith(".csv") && !lower.endsWith(".xlsx")) {
    throw new Error("Unsupported file format. Upload a .zip, .csv, or .xlsx file.");
  }
  const maxSize = lower.endsWith(".zip")
    ? MAX_PERSON_IMPORT_ZIP_BYTES
    : MAX_PERSON_IMPORT_MANIFEST_BYTES;
  if (size <= 0 || size > maxSize) {
    throw new Error("File size exceeds limit");
  }

  const jobId = randomUUID();
  const objectKey = buildPersonImportObjectKey(teamId, jobId, filename);
  const now = Date.now();
  const expiresAt = now + PERSON_IMPORT_UPLOAD_TTL_MS;

  let manifestObjectKey: string | undefined;
  let manifestUploadUrl: string | undefined;
  if (manifestFilename) {
    const manifestLower = manifestFilename.toLowerCase();
    if (!manifestLower.endsWith(".csv") && !manifestLower.endsWith(".xlsx")) {
      throw new Error("Manifest file must be .csv or .xlsx");
    }
    manifestObjectKey = buildPersonImportObjectKey(teamId, jobId, `manifest-${manifestFilename}`);
    manifestUploadUrl = getBrowserS3ObjectUploadUrl({
      objectKey: manifestObjectKey,
      contentType: "application/octet-stream",
      expiresInSeconds: 3600,
      acl: "private",
    }).signedUrl;
  }

  const receipt: PersonImportJobReceipt = {
    jobId,
    teamId,
    userId,
    source: "browser",
    objectKey,
    filename,
    size,
    ...(manifestObjectKey
      ? {
          manifestObjectKey,
          manifestFilename,
          manifestSize,
        }
      : {}),
    createdAt: now,
    expiresAt,
  };

  await prisma.teamConfig.create({
    data: {
      teamId,
      key: jobConfigKey(jobId),
      value: receipt as unknown as Prisma.InputJsonValue,
    },
  });

  const { signedUrl: uploadUrl } = getBrowserS3ObjectUploadUrl({
    objectKey,
    contentType: "application/octet-stream",
    expiresInSeconds: 3600,
    acl: "private",
  });

  return {
    jobId,
    objectKey,
    uploadUrl,
    uploadAcl: "private" as const,
    ...(manifestObjectKey && manifestUploadUrl
      ? { manifestObjectKey, manifestUploadUrl }
      : {}),
    expiresAt,
  };
}

export async function getPersonImportReceipt({
  teamId,
  jobId,
  userId,
}: {
  teamId: number;
  jobId: string;
  userId?: number | null;
}): Promise<PersonImportJobReceipt> {
  const row = await prisma.teamConfig.findUnique({
    where: { teamId_key: { teamId, key: jobConfigKey(jobId) } },
  });
  const receipt = row?.value as PersonImportJobReceipt | null;
  if (!receipt || receipt.jobId !== jobId || receipt.teamId !== teamId) {
    throw new Error("Person import job not found");
  }
  if (userId !== undefined && userId !== null && receipt.userId !== userId) {
    throw new Error("Person import job not found");
  }
  return receipt;
}

export async function precheckPersonImportJob({
  team,
  user,
  jobId,
  manifestFileName,
}: {
  team: { id: number; slug: string };
  user: { id: number; slug: string; isAdmin?: boolean };
  jobId: string;
  manifestFileName?: string;
}): Promise<PersonImportPrecheckResult> {
  const receipt = await getPersonImportReceipt({ teamId: team.id, jobId, userId: user.id });
  if (receipt.expiresAt < Date.now() && !receipt.queueItemId) {
    throw new Error("Import upload has expired; please upload again");
  }

  const exists = await headS3Object(receipt.objectKey);
  if (!exists) {
    throw new Error("Uploaded import file was not found in storage");
  }

  const { zipHandle, manifestDirPrefix, manifestFilename, manifestBuffer } =
    await openImportPackage(receipt, manifestFileName);

  const rawRows = parseSpreadsheetBuffer(manifestFilename, manifestBuffer);
  const parsed = parseManifestRows(rawRows);

  if (parsed.errors.length > 0 && parsed.records.length === 0) {
    const emptyPrecheck: PersonImportPrecheckResult = {
      jobId,
      totalRows: 0,
      toCreate: 0,
      toUpdate: 0,
      metadataOnlyUpdates: 0,
      missingPhotos: [],
      missingTags: [],
      syncedTagsFromMuseDAM: false,
      forbiddenTypes: [],
      rowErrors: parsed.errors,
      sampleRows: [],
      canCommit: false,
    };
    return emptyPrecheck;
  }

  const resolvePhotoRef = buildZipPhotoResolver(zipHandle?.entries ?? [], manifestDirPrefix);
  const access = await getPersonTypeAccessForUser({ team, user });

  let tagLookup = await buildTagPathLookup(team.id);
  const allTagPathValues = parsed.records.flatMap((row) => splitBatchValues(row.tagPaths));
  let missingTags = findMissingBatchImportTagPaths({
    tagPathValues: allTagPathValues,
    tagLookup,
  });

  let syncedTagsFromMuseDAM = false;
  if (missingTags.length > 0) {
    try {
      await syncTagsFromMuseDAM({ team });
      syncedTagsFromMuseDAM = true;
      tagLookup = await buildTagPathLookup(team.id);
      missingTags = findMissingBatchImportTagPaths({
        tagPathValues: allTagPathValues,
        tagLookup,
      });
    } catch (error) {
      rootLogger.warn({
        msg: "Person import precheck auto tag sync failed",
        teamId: team.id,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const externalIds = [
    ...new Set(parsed.records.map((r) => r.externalId.trim()).filter(Boolean)),
  ];
  const existingPersons = externalIds.length
    ? await prisma.assetPerson.findMany({
        where: { teamId: team.id, externalId: { in: externalIds } },
        select: { id: true, externalId: true, personTypeId: true },
      })
    : [];
  const existingByExternalId = new Map(
    existingPersons
      .filter((p): p is { id: string; externalId: string; personTypeId: string | null } =>
        Boolean(p.externalId),
      )
      .map((p) => [p.externalId, p]),
  );

  const personTypes = await prisma.assetPersonType.findMany({
    where: { teamId: team.id },
    select: { id: true, name: true },
  });
  const typeByLowerName = new Map(personTypes.map((t) => [t.name.toLowerCase(), t]));

  let toCreate = 0;
  let toUpdate = 0;
  let metadataOnlyUpdates = 0;
  const missingPhotos: PersonImportMissingPhoto[] = [];
  const forbiddenTypeSet = new Set<string>();
  const rowErrors: PersonImportRowError[] = [...parsed.errors];
  const sampleRows: PersonImportSampleRow[] = [];

  for (const row of parsed.records) {
    const extId = row.externalId.trim() || null;
    const name = row.name.trim();
    const personTypeName = row.personTypeName.trim();
    const existing = extId ? existingByExternalId.get(extId) : undefined;
    const errorsForRow: string[] = [];

    if (!name) errorsForRow.push("Person Name is required");
    if (name.length > 255) errorsForRow.push("Person Name exceeds 255 characters");
    if (!personTypeName) errorsForRow.push("Identity / Role is required");
    if (personTypeName.length > 100) errorsForRow.push("Identity / Role exceeds 100 characters");
    if (row.notes.length > 5000) errorsForRow.push("Notes exceed 5000 characters");

    let enabled = true;
    try {
      enabled = parseEnabledCell(row.enabled);
    } catch (error) {
      errorsForRow.push(error instanceof Error ? error.message : "Invalid Enabled Status");
    }

    if (personTypeName) {
      const existingType = typeByLowerName.get(personTypeName.toLowerCase());
      if (existingType) {
        if (!access.canManageType(existingType.id)) {
          forbiddenTypeSet.add(existingType.name);
          errorsForRow.push(`No permission to manage person group "${existingType.name}"`);
        }
      } else if (!access.isAdmin && access.roleCode !== "content") {
        forbiddenTypeSet.add(personTypeName);
        errorsForRow.push(`No permission to create new person group "${personTypeName}"`);
      }
    }

    if (existing && existing.personTypeId && !access.canManageType(existing.personTypeId)) {
      const currentType = personTypes.find((t) => t.id === existing.personTypeId);
      const label = currentType?.name ?? existing.personTypeId;
      forbiddenTypeSet.add(label);
      errorsForRow.push(`No permission to modify existing person in group "${label}"`);
    }

    const tagValues = splitBatchValues(row.tagPaths);
    if (tagValues.length === 0) {
      errorsForRow.push("Linked Tags is required");
    } else if (tagValues.length > 100) {
      errorsForRow.push("Linked Tags exceeds maximum limit (100)");
    }

    const photoTokens = splitBatchValues(row.facePhotos);
    const resolvedPhotos: ResolvedPhotoRef[] = [];
    for (const token of photoTokens) {
      const refs = resolvePhotoRef(token);
      if (refs.length === 0) {
        missingPhotos.push({
          rowNumber: row.rowNumber,
          externalId: extId,
          name,
          reference: token,
        });
        errorsForRow.push(`Photo not found in package: ${token}`);
      } else {
        resolvedPhotos.push(...refs);
      }
    }

    if (!existing && resolvedPhotos.length === 0 && photoTokens.length === 0) {
      errorsForRow.push("At least one face photo is required for new persons");
    }
    if (resolvedPhotos.length > 100) {
      errorsForRow.push("Face photos exceed maximum limit (100)");
    }

    let action: "create" | "update" | "metadata_update";
    if (!existing) {
      action = "create";
      toCreate += 1;
    } else if (photoTokens.length === 0) {
      action = "metadata_update";
      toUpdate += 1;
      metadataOnlyUpdates += 1;
    } else {
      action = "update";
      toUpdate += 1;
    }

    if (errorsForRow.length > 0) {
      rowErrors.push({
        rowNumber: row.rowNumber,
        externalId: extId,
        name,
        message: errorsForRow.join("; "),
      });
    }

    if (sampleRows.length < 20) {
      sampleRows.push({
        rowNumber: row.rowNumber,
        externalId: extId,
        name,
        personTypeName,
        action,
        photoCount: resolvedPhotos.length,
        tagCount: tagValues.length,
        enabled,
        hasError: errorsForRow.length > 0,
        ...(errorsForRow.length > 0 ? { error: errorsForRow.join("; ") } : {}),
      });
    }
  }

  const forbiddenTypes = [...forbiddenTypeSet];
  const precheckResult: PersonImportPrecheckResult = {
    jobId,
    totalRows: parsed.records.length,
    toCreate,
    toUpdate,
    metadataOnlyUpdates,
    missingPhotos,
    missingTags,
    syncedTagsFromMuseDAM,
    forbiddenTypes,
    rowErrors,
    sampleRows,
    canCommit: parsed.records.length > 0 && forbiddenTypes.length === 0,
  };

  await prisma.teamConfig.update({
    where: { teamId_key: { teamId: team.id, key: jobConfigKey(jobId) } },
    data: {
      value: {
        ...receipt,
        precheck: precheckResult,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return precheckResult;
}

export async function commitPersonImportJob({
  team,
  user,
  jobId,
  updateMode = "replace",
  createMissingTags = false,
}: {
  team: { id: number; slug: string };
  user: { id: number; slug: string; isAdmin?: boolean };
  jobId: string;
  updateMode?: PersonUpsertMode;
  createMissingTags?: boolean;
}) {
  const receipt = await getPersonImportReceipt({ teamId: team.id, jobId, userId: user.id });
  if (receipt.precheck && receipt.precheck.forbiddenTypes.length > 0) {
    throw new Error(
      `Cannot commit import with forbidden person groups: ${receipt.precheck.forbiddenTypes.join(", ")}`,
    );
  }

  const queueItem = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "TeamConfig" WHERE "teamId" = ${team.id} AND "key" = ${jobConfigKey(jobId)} FOR UPDATE`;
    const row = await tx.teamConfig.findUnique({
      where: { teamId_key: { teamId: team.id, key: jobConfigKey(jobId) } },
    });
    const current = row?.value as PersonImportJobReceipt | null;
    if (!current || current.userId !== user.id) {
      throw new Error("Person import job not found");
    }
    if (current.queueItemId) {
      const existingItem = await tx.taggingQueueItem.findUnique({
        where: { id: current.queueItemId },
        select: { id: true, status: true },
      });
      if (existingItem) {
        return existingItem;
      }
    }
    if (current.expiresAt < Date.now()) {
      throw new Error("Import upload has expired");
    }

    const initialProgress: PersonImportJobProgress = {
      totalRows: current.precheck?.totalRows ?? 0,
      processedRows: 0,
      createdCount: 0,
      updatedCount: 0,
      failedCount: 0,
      failures: [],
    };

    const created = await tx.taggingQueueItem.create({
      data: {
        teamId: team.id,
        assetObjectId: null,
        status: "pending",
        taskType: "manual",
        result: initialProgress as unknown as Prisma.InputJsonValue,
        extra: {
          jobKind: PERSON_IMPORT_JOB_KIND,
          jobId,
          userId: user.id,
          updateMode,
          createMissingTags,
        } satisfies PersonImportQueueExtra as unknown as Prisma.InputJsonValue,
      },
      select: { id: true, status: true },
    });

    await tx.teamConfig.update({
      where: { teamId_key: { teamId: team.id, key: jobConfigKey(jobId) } },
      data: {
        value: {
          ...current,
          queueItemId: created.id,
          options: { updateMode, createMissingTags },
        } as unknown as Prisma.InputJsonValue,
      },
    });

    return created;
  });

  rootLogger.info({
    msg: "Person import job accepted",
    jobId,
    queueItemId: queueItem.id,
    teamId: team.id,
    userId: user.id,
    updateMode,
    createMissingTags,
  });

  return {
    jobId,
    queueItemId: queueItem.id,
    status: queueItem.status,
  };
}

export async function enqueueInternalSftpPersonImport({
  team,
  objectKey,
  manifestObjectKey,
  updateMode = "replace",
  createMissingTags = false,
}: {
  team: { id: number; slug: string };
  objectKey: string;
  manifestObjectKey?: string;
  updateMode?: PersonUpsertMode;
  createMissingTags?: boolean;
}) {
  const exists = await headS3Object(objectKey);
  if (!exists) {
    throw new Error("SFTP import objectKey not found in storage");
  }

  const jobId = randomUUID();
  const filename = objectKey.split("/").at(-1) || "sftp-import.zip";
  const manifestFilename = manifestObjectKey?.split("/").at(-1);
  const now = Date.now();

  const created = await prisma.$transaction(async (tx) => {
    const item = await tx.taggingQueueItem.create({
      data: {
        teamId: team.id,
        assetObjectId: null,
        status: "pending",
        taskType: "manual",
        result: {
          totalRows: 0,
          processedRows: 0,
          createdCount: 0,
          updatedCount: 0,
          failedCount: 0,
          failures: [],
        } satisfies PersonImportJobProgress as unknown as Prisma.InputJsonValue,
        extra: {
          jobKind: PERSON_IMPORT_JOB_KIND,
          jobId,
          userId: null,
          updateMode,
          createMissingTags,
        } satisfies PersonImportQueueExtra as unknown as Prisma.InputJsonValue,
      },
      select: { id: true, status: true },
    });

    const receipt: PersonImportJobReceipt = {
      jobId,
      teamId: team.id,
      userId: null,
      source: "internal-sftp",
      objectKey,
      filename,
      size: 0,
      ...(manifestObjectKey ? { manifestObjectKey, manifestFilename } : {}),
      createdAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000,
      queueItemId: item.id,
      options: { updateMode, createMissingTags },
    };

    await tx.teamConfig.create({
      data: {
        teamId: team.id,
        key: jobConfigKey(jobId),
        value: receipt as unknown as Prisma.InputJsonValue,
      },
    });

    return item;
  });

  rootLogger.info({
    msg: "Internal SFTP person import job accepted",
    jobId,
    queueItemId: created.id,
    teamId: team.id,
    objectKey,
  });

  return {
    jobId,
    queueItemId: created.id,
    status: created.status,
  };
}

export async function getPersonImportJobStatus({
  teamId,
  userId,
  jobId,
}: {
  teamId: number;
  userId: number;
  jobId: string;
}): Promise<PersonImportJobStatusResponse | null> {
  const row = await prisma.teamConfig.findUnique({
    where: { teamId_key: { teamId, key: jobConfigKey(jobId) } },
  });
  const receipt = row?.value as PersonImportJobReceipt | null;
  if (!receipt || receipt.teamId !== teamId || receipt.userId !== userId) {
    return null;
  }

  let status: PersonImportJobStatus = receipt.precheck ? "prechecked" : "uploaded";
  let updatedAt: string | null = row?.updatedAt.toISOString() ?? null;
  let progress: PersonImportJobProgress | null = null;

  if (receipt.queueItemId) {
    const item = await prisma.taggingQueueItem.findFirst({
      where: { id: receipt.queueItemId, teamId },
      select: { status: true, result: true, updatedAt: true },
    });
    if (item) {
      status = item.status;
      updatedAt = item.updatedAt.toISOString();
      if (item.result && typeof item.result === "object") {
        const res = item.result as Partial<PersonImportJobProgress>;
        progress = {
          totalRows: Number(res.totalRows ?? receipt.precheck?.totalRows ?? 0),
          processedRows: Number(res.processedRows ?? 0),
          createdCount: Number(res.createdCount ?? 0),
          updatedCount: Number(res.updatedCount ?? 0),
          failedCount: Number(res.failedCount ?? 0),
          failures: Array.isArray(res.failures) ? res.failures : [],
          ...(typeof res.message === "string" ? { message: res.message } : {}),
        };
      }
    }
  }

  return {
    jobId: receipt.jobId,
    queueItemId: receipt.queueItemId ?? null,
    status,
    filename: receipt.filename,
    createdAt: receipt.createdAt,
    updatedAt,
    options: receipt.options ?? null,
    precheck: receipt.precheck ?? null,
    progress,
  };
}

export async function getLatestPersonImportJobForUser({
  teamId,
  userId,
}: {
  teamId: number;
  userId: number;
}): Promise<PersonImportJobStatusResponse | null> {
  const activeItem = await prisma.taggingQueueItem.findFirst({
    where: {
      teamId,
      status: { in: ["pending", "processing"] },
      AND: [
        { extra: { path: ["jobKind"], equals: PERSON_IMPORT_JOB_KIND } },
        { extra: { path: ["userId"], equals: userId } },
      ],
    },
    orderBy: { id: "desc" },
    select: { id: true, extra: true },
  });

  const targetItem =
    activeItem ??
    (await prisma.taggingQueueItem.findFirst({
      where: {
        teamId,
        AND: [
          { extra: { path: ["jobKind"], equals: PERSON_IMPORT_JOB_KIND } },
          { extra: { path: ["userId"], equals: userId } },
        ],
      },
      orderBy: { id: "desc" },
      select: { id: true, extra: true },
    }));

  if (!targetItem) {
    return null;
  }

  const jobId = (targetItem.extra as Partial<PersonImportQueueExtra> | null)?.jobId;
  if (!jobId) {
    return null;
  }

  return getPersonImportJobStatus({ teamId, userId, jobId });
}

async function prepareAndUploadZipPhoto({
  teamId,
  zipHandle,
  entry,
}: {
  teamId: number;
  zipHandle: ZipArchiveHandle;
  entry: ZipEntryHeader;
}): Promise<PersonUpsertImageInput> {
  const rawBuffer = await zipHandle.readEntry(entry);
  const metadata = await sharp(rawBuffer).metadata().catch(() => null);
  if (!metadata?.width || !metadata?.height || !metadata?.format) {
    throw new Error(`Invalid image file: ${entry.normalizedPath}`);
  }

  const formatMap: Record<string, { ext: string; mime: string }> = {
    jpeg: { ext: ".jpg", mime: "image/jpeg" },
    png: { ext: ".png", mime: "image/png" },
    webp: { ext: ".webp", mime: "image/webp" },
    gif: { ext: ".gif", mime: "image/gif" },
    avif: { ext: ".avif", mime: "image/avif" },
  };
  const mapped = formatMap[metadata.format];
  const uploadBuffer = mapped ? rawBuffer : await sharp(rawBuffer).rotate().jpeg({ quality: 92 }).toBuffer();
  const extension = mapped?.ext ?? ".jpg";
  const mimeType = mapped?.mime ?? "image/jpeg";

  const objectKey = buildAssetPersonObjectKey({ teamId, extension });
  await uploadS3Object({
    body: uploadBuffer,
    contentType: mimeType,
    objectKey,
  });

  return {
    objectKey,
    mimeType,
    size: uploadBuffer.byteLength,
    name: entry.normalizedPath,
  };
}

async function prepareAndUploadUrlPhoto({
  teamId,
  url,
}: {
  teamId: number;
  url: string;
}): Promise<PersonUpsertImageInput> {
  try {
    const prepared = await downloadAndPrepareBatchReferenceImage(url);
    const objectKey = buildAssetPersonObjectKey({
      teamId,
      extension: prepared.extension,
    });
    await uploadS3Object({
      body: prepared.buffer,
      contentType: prepared.mimeType,
      objectKey,
    });
    return {
      objectKey,
      mimeType: prepared.mimeType,
      size: prepared.byteLength,
      name: url,
    };
  } catch (error) {
    if (error instanceof BatchReferenceImageError) {
      throw new Error(`Image URL error (${error.code}): ${url}`);
    }
    throw new Error(`Failed to download image URL: ${url}`);
  }
}

async function ensurePersonTypeByName({
  teamId,
  name,
  cache,
}: {
  teamId: number;
  name: string;
  cache: Map<string, AssetPersonType>;
}) {
  const key = name.toLowerCase();
  const cached = cache.get(key);
  if (cached) return cached;

  const existing = await prisma.assetPersonType.findFirst({
    where: { teamId, name },
  });
  if (existing) {
    cache.set(key, existing);
    return existing;
  }

  const last = await prisma.assetPersonType.findFirst({
    where: { teamId },
    orderBy: [{ sort: "desc" }, { id: "desc" }],
  });
  const created = await prisma.assetPersonType.create({
    data: {
      teamId,
      name,
      sort: (last?.sort ?? 0) + 1,
    },
  });
  cache.set(key, created);
  return created;
}

function formatRowErrorReason(error: unknown): { filename?: string; reason: string } {
  if (!(error instanceof Error)) {
    return { reason: String(error) };
  }
  const personErr = error as Error & {
    personProcessingErrorCode?: string;
    identifier?: string;
    actualFaceCount?: number;
  };
  if (personErr.personProcessingErrorCode === "face_count_not_one") {
    return {
      filename: personErr.identifier,
      reason: `Expected exactly 1 face in "${personErr.identifier ?? "photo"}", detected ${personErr.actualFaceCount ?? 0}`,
    };
  }
  return {
    filename: personErr.identifier,
    reason: error.message || "Unknown import error",
  };
}

export async function processPersonImportQueueItem(item: TaggingQueueItem) {
  const extra = item.extra as unknown as PersonImportQueueExtra;
  await assertQueueExecutionOwned();
  rootLogger.info({
    msg: "Person import job started",
    queueItemId: item.id,
    jobId: extra.jobId,
    teamId: item.teamId,
  });

  const progress: PersonImportJobProgress = {
    totalRows: 0,
    processedRows: 0,
    createdCount: 0,
    updatedCount: 0,
    failedCount: 0,
    failures: [],
  };

  const persistProgress = async () => {
    await prisma.taggingQueueItem.updateMany({
      where: { id: item.id, status: "processing" },
      data: { result: progress as unknown as Prisma.InputJsonValue },
    });
  };

  try {
    const team = await prisma.team.findUniqueOrThrow({
      where: { id: item.teamId },
      select: { id: true, slug: true },
    });
    const receipt = await getPersonImportReceipt({
      teamId: item.teamId,
      jobId: extra.jobId,
    });

    let access: PersonTypeAccessMap | null = null;
    if (receipt.source === "browser" && receipt.userId !== null) {
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: receipt.userId },
        select: { id: true, slug: true },
      });
      access = await getPersonTypeAccessForUser({ team, user });
    }

    const { zipHandle, manifestDirPrefix, manifestFilename, manifestBuffer } =
      await openImportPackage(receipt);
    const rawRows = parseSpreadsheetBuffer(manifestFilename, manifestBuffer);
    const parsed = parseManifestRows(rawRows);

    if (parsed.errors.length > 0 && parsed.records.length === 0) {
      throw new Error(parsed.errors[0].message);
    }

    progress.totalRows = parsed.records.length;
    await persistProgress();

    let tagLookup = await buildTagPathLookup(team.id);
    const allTagPathValues = parsed.records.flatMap((r) => splitBatchValues(r.tagPaths));
    let missingTagPaths = findMissingBatchImportTagPaths({
      tagPathValues: allTagPathValues,
      tagLookup,
    });

    if (missingTagPaths.length > 0) {
      await syncTagsFromMuseDAM({ team }).catch(() => undefined);
      tagLookup = await buildTagPathLookup(team.id);
      missingTagPaths = findMissingBatchImportTagPaths({
        tagPathValues: allTagPathValues,
        tagLookup,
      });
    }

    if (missingTagPaths.length > 0 && extra.createMissingTags) {
      await createMissingBatchImportTagTrees({
        teamId: team.id,
        team,
        tagPaths: missingTagPaths,
      });
      tagLookup = await buildTagPathLookup(team.id);
    }

    const resolvePhotoRef = buildZipPhotoResolver(zipHandle?.entries ?? [], manifestDirPrefix);
    const personTypeCache = new Map<string, AssetPersonType>();
    const newlyCreatedTypeIds = new Set<string>();
    const existingTypes = await prisma.assetPersonType.findMany({ where: { teamId: team.id } });
    for (const t of existingTypes) {
      personTypeCache.set(t.name.toLowerCase(), t);
    }

    for (const row of parsed.records) {
      await assertQueueExecutionOwned();
      const extId = row.externalId.trim() || null;
      const name = row.name.trim();
      const personTypeName = row.personTypeName.trim();
      const notes = row.notes.trim();

      try {
        if (!name) throw new Error("Person Name is required");
        if (name.length > 255) throw new Error("Person Name exceeds 255 characters");
        if (!personTypeName) throw new Error("Identity / Role is required");
        if (personTypeName.length > 100) throw new Error("Identity / Role exceeds 100 characters");
        if (notes.length > 5000) throw new Error("Notes exceed 5000 characters");

        const enabled = parseEnabledCell(row.enabled);

        const existingType = personTypeCache.get(personTypeName.toLowerCase());
        if (access && !access.isAdmin) {
          if (
            existingType &&
            !newlyCreatedTypeIds.has(existingType.id) &&
            !access.canManageType(existingType.id)
          ) {
            throw new Error(`No permission to manage person group "${existingType.name}"`);
          }
          if (!existingType && access.roleCode !== "content") {
            throw new Error(`No permission to create new person group "${personTypeName}"`);
          }
        }

        if (extId && access && !access.isAdmin) {
          const existingPerson = await prisma.assetPerson.findFirst({
            where: { teamId: team.id, externalId: extId },
            select: { personTypeId: true },
          });
          if (
            existingPerson?.personTypeId &&
            !newlyCreatedTypeIds.has(existingPerson.personTypeId) &&
            !access.canManageType(existingPerson.personTypeId)
          ) {
            throw new Error("No permission to modify existing person in restricted group");
          }
        }

        const tagPathValues = splitBatchValues(row.tagPaths);
        if (tagPathValues.length === 0) throw new Error("Linked Tags is required");
        const selectedTags: Array<{ assetTagId: number; tagPath: string[]; sort: number }> = [];
        const seenTagIds = new Set<number>();
        const rowMissingTags: string[] = [];
        for (const tagValue of tagPathValues) {
          const matched = tagLookup.get(normalizeBatchImportTagPath(tagValue));
          if (!matched) {
            rowMissingTags.push(tagValue);
            continue;
          }
          if (seenTagIds.has(matched.assetTagId)) continue;
          seenTagIds.add(matched.assetTagId);
          selectedTags.push({
            assetTagId: matched.assetTagId,
            tagPath: matched.tagPath,
            sort: selectedTags.length + 1,
          });
        }
        if (rowMissingTags.length > 0) {
          throw new Error(`Tags not found: ${rowMissingTags.join(", ")}`);
        }

        const photoTokens = splitBatchValues(row.facePhotos);
        const resolvedRefs: ResolvedPhotoRef[] = [];
        for (const token of photoTokens) {
          const refs = resolvePhotoRef(token);
          if (refs.length === 0) {
            const err = new Error(`Photo not found: ${token}`) as Error & { identifier?: string };
            err.identifier = token;
            throw err;
          }
          resolvedRefs.push(...refs);
        }

        const uploadedImages: PersonUpsertImageInput[] = [];
        let totalBytes = 0;
        for (const ref of resolvedRefs) {
          const uploaded =
            ref.kind === "zip"
              ? await prepareAndUploadZipPhoto({
                  teamId: team.id,
                  zipHandle: zipHandle!,
                  entry: ref.entry,
                })
              : await prepareAndUploadUrlPhoto({
                  teamId: team.id,
                  url: ref.url,
                });
          totalBytes += uploaded.size;
          if (totalBytes > MAX_TOTAL_NEW_REFERENCE_UPLOAD_BYTES) {
            throw new Error("Total photo size for row exceeds upload limit");
          }
          uploadedImages.push(uploaded);
        }

        const wasNewType = !personTypeCache.has(personTypeName.toLowerCase());
        const personType = await ensurePersonTypeByName({
          teamId: team.id,
          name: personTypeName,
          cache: personTypeCache,
        });
        if (wasNewType) {
          newlyCreatedTypeIds.add(personType.id);
          if (access) {
            if (!access.viewableTypeIds.includes(personType.id)) {
              access.viewableTypeIds.push(personType.id);
            }
            if (!access.manageableTypeIds.includes(personType.id)) {
              access.manageableTypeIds.push(personType.id);
            }
          }
        }

        const result = await upsertPerson({
          team,
          externalId: extId,
          name,
          personTypeId: personType.id,
          personTypeName: personType.name,
          tags: selectedTags,
          enabled,
          notes,
          images: uploadedImages,
          updateMode: extra.updateMode,
        });

        if (result.action === "created") {
          progress.createdCount += 1;
        } else {
          progress.updatedCount += 1;
        }
      } catch (error) {
        const { filename, reason } = formatRowErrorReason(error);
        progress.failedCount += 1;
        progress.failures.push({
          rowNumber: row.rowNumber,
          externalId: extId,
          name,
          ...(filename ? { filename } : {}),
          reason,
        });
      }

      progress.processedRows += 1;
      if (progress.processedRows % 5 === 0 || progress.processedRows === progress.totalRows) {
        await persistProgress();
      }
    }

    await assertQueueExecutionOwned();
    const finalStatus =
      progress.totalRows > 0 && progress.createdCount + progress.updatedCount === 0 && progress.failedCount > 0
        ? "failed"
        : "completed";
    await prisma.taggingQueueItem.update({
      where: { id: item.id },
      data: {
        status: finalStatus,
        endsAt: new Date(),
        result: progress as unknown as Prisma.InputJsonValue,
      },
    });
    rootLogger.info({
      msg: "Person import job finished",
      queueItemId: item.id,
      jobId: extra.jobId,
      teamId: item.teamId,
      createdCount: progress.createdCount,
      updatedCount: progress.updatedCount,
      failedCount: progress.failedCount,
    });
  } catch (error) {
    progress.message = error instanceof Error ? error.message : "Person import job failed";
    rootLogger.warn({
      msg: "Person import job failed",
      queueItemId: item.id,
      jobId: extra.jobId,
      teamId: item.teamId,
      error: progress.message,
    });
    await assertQueueExecutionOwned().catch(() => undefined);
    await prisma.taggingQueueItem.update({
      where: { id: item.id },
      data: {
        status: "failed",
        endsAt: new Date(),
        result: progress as unknown as Prisma.InputJsonValue,
      },
    });
  }
}
