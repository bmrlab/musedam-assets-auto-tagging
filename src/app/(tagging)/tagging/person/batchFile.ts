import "server-only";

import { resolvePersonImageUrl } from "@/lib/person/person-image-url";
import { getLocalizedBatchColumns } from "../batchColumnTranslations";
import {
  buildBatchTemplateRows,
  getBatchHeaders,
  parseBatchRows,
  type BatchColumnDefinition,
  type BatchFileErrorMessages,
  type BatchFileFormat,
} from "../batchFile";
import type { PersonItem } from "./types";

export type PersonBatchFileFormat = BatchFileFormat;

export type ParsedPersonBatchRow = {
  rowNumber: number;
  externalId: string;
  name: string;
  personTypeName: string;
  tagPaths: string;
  imageUrls: string;
  enabled: string;
  notes: string;
};

export type PersonBatchColumnKey =
  | "externalId"
  | "name"
  | "personTypeName"
  | "tagPaths"
  | "imageUrls"
  | "enabled"
  | "notes";

export const PERSON_BATCH_ENGLISH_HEADERS: Record<PersonBatchColumnKey, string> = {
  externalId: "External ID",
  name: "Person Name",
  personTypeName: "Identity / Role",
  tagPaths: "Linked Tags",
  imageUrls: "Face Photos",
  enabled: "Enabled Status",
  notes: "Notes",
};

const EXTRA_COLUMN_ALIASES: Record<PersonBatchColumnKey, string[]> = {
  externalId: ["External ID", "外部编号", "外部ID", "学号", "工号", "Student ID"],
  name: ["Person Name", "人物姓名", "人物名称", "姓名"],
  personTypeName: ["Identity / Role", "身份/角色", "身份类型", "人物分组", "分组"],
  tagPaths: ["Linked Tags", "关联标签", "标签路径"],
  imageUrls: [
    "Face Photos",
    "参考照片",
    "Face Photo Download URL",
    "Image Download URL",
    "图片下载 URL",
    "人脸照片",
  ],
  enabled: ["Enabled Status", "启用状态", "状态"],
  notes: ["Notes", "备注", "备注信息"],
};

export const PERSON_BATCH_ENABLED_VALUES = {
  enabled: "Enabled",
  disabled: "Disabled",
} as const;

const PERSON_BATCH_COLUMN_ORDER: PersonBatchColumnKey[] = [
  "externalId",
  "name",
  "personTypeName",
  "tagPaths",
  "imageUrls",
  "enabled",
  "notes",
];

const REQUIRED_PERSON_BATCH_COLUMNS: PersonBatchColumnKey[] = [
  "name",
  "personTypeName",
  "tagPaths",
];

export function getPersonBatchColumns() {
  return PERSON_BATCH_COLUMN_ORDER.map((key) => ({
    key,
    header: PERSON_BATCH_ENGLISH_HEADERS[key],
    aliases: Array.from(new Set([PERSON_BATCH_ENGLISH_HEADERS[key], ...EXTRA_COLUMN_ALIASES[key]])),
  })) satisfies BatchColumnDefinition<PersonBatchColumnKey>[];
}

export async function getLocalizedPersonBatchColumns() {
  const localized = await getLocalizedBatchColumns({
    namespace: "PersonLibrary",
    columnKeys: PERSON_BATCH_COLUMN_ORDER,
    fallbackHeaders: PERSON_BATCH_ENGLISH_HEADERS,
  });

  return localized.map((column) => ({
    ...column,
    aliases: Array.from(new Set([...column.aliases, ...EXTRA_COLUMN_ALIASES[column.key]])),
  }));
}

export function buildPersonBatchExportRows({
  persons,
  columns,
}: {
  persons: PersonItem[];
  columns: BatchColumnDefinition<PersonBatchColumnKey>[];
}) {
  return [
    getBatchHeaders(columns),
    ...persons.map((person) => [
      person.externalId ?? "",
      person.name,
      person.personTypeName,
      person.tags.map((tag) => tag.tagPath.join(" > ")).join("; "),
      person.images.map((image) => resolvePersonImageUrl(image.objectKey)).join("; "),
      person.enabled ? PERSON_BATCH_ENABLED_VALUES.enabled : PERSON_BATCH_ENABLED_VALUES.disabled,
      person.notes,
    ]),
  ];
}

export function buildPersonBatchTemplateRows(
  columns: BatchColumnDefinition<PersonBatchColumnKey>[],
) {
  return buildBatchTemplateRows(columns);
}

export function parsePersonBatchRows({
  rows,
  columns,
  fileErrors,
  listSeparator,
  formatMissingRequiredColumns,
}: {
  rows: string[][];
  columns: BatchColumnDefinition<PersonBatchColumnKey>[];
  fileErrors: BatchFileErrorMessages;
  listSeparator: string;
  formatMissingRequiredColumns: (columnNames: string) => string;
}): {
  records: ParsedPersonBatchRow[];
  errors: { rowNumber: number; message: string }[];
} {
  return parseBatchRows({
    rows,
    columns,
    fileErrors,
    listSeparator,
    requiredColumns: REQUIRED_PERSON_BATCH_COLUMNS,
    formatMissingRequiredColumns,
  });
}
