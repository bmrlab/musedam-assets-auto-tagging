import type { LibraryListPage } from "../components/library-list-query";

export type PersonTypeVisibilityScope = "all" | "restricted";
export type PersonTypePrincipalType = "user" | "department" | "group";
export type PersonTypePermissionRole = "view" | "manage";

export type PersonTypePermissionItem = {
  id?: string;
  principalType: PersonTypePrincipalType;
  principalSlug: string;
  principalName?: string;
  avatarUrl?: string;
  role: PersonTypePermissionRole;
};

export type PersonTypeItem = {
  id: string;
  name: string;
  sort: number;
  visibilityScope: PersonTypeVisibilityScope;
  permissionCount: number;
  canManage: boolean;
};

export type PersonFolderSubGalleryRuleItem = {
  id: string;
  folderId?: string;
  folderSlug?: string;
  folderName: string;
  folderPathPrefix?: string;
  personTypeIds: string[];
  enabled: boolean;
};

export type PersonTagTreeNode = {
  id: number;
  name: string;
  level: number;
  parentId: number | null;
  children: PersonTagTreeNode[];
};

export type PersonTagItem = {
  id: string;
  assetTagId: number | null;
  tagPath: string[];
};

export type PersonImageItem = {
  id: string;
  objectKey: string;
  signedUrl: string;
  signedUrlExpiresAt: number;
  thumbnailUrl?: string;
  thumbnailUrlExpiresAt?: number;
  mimeType: string;
  size: number;
  sort: number;
};

export type PersonItem = {
  id: string;
  slug: string;
  externalId: string | null;
  name: string;
  personTypeId: string | null;
  personTypeName: string;
  status: "pending" | "processing" | "completed" | "failed";
  processingError: string | null;
  processedAt: Date | null;
  enabled: boolean;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
  canManage: boolean;
  images: PersonImageItem[];
  tags: PersonTagItem[];
};

export type PersonLibraryPageData = {
  persons: PersonItem[];
  personTypes: PersonTypeItem[];
  tags: PersonTagTreeNode[];
  isAdmin: boolean;
};

export type PersonLibraryInitialData = {
  list: LibraryListPage<PersonItem>;
  personTypes: PersonTypeItem[];
  tags: PersonTagTreeNode[];
  isAdmin: boolean;
};

export type PersonBatchImportFailure = {
  rowNumber: number;
  name: string | null;
  message: string;
};

export type PersonBatchImportResult = {
  createdPersons: PersonItem[];
  personTypes: PersonTypeItem[];
  tagTree?: PersonTagTreeNode[];
  missingTagPaths?: string[];
  createdCount?: number;
  updatedCount?: number;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  failures: PersonBatchImportFailure[];
};

export type PersonBatchFileResult = {
  filename: string;
  mimeType: string;
  base64: string;
};

export type PersonDetectionBox = {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  score: number;
  label: string;
  embedding?: number[];
  embeddingModel?: string;
};

export type PersonClassificationUploadResult = {
  objectKey: string;
  signedUrl: string;
  signedUrlExpiresAt: number;
  imageWidth: number;
  imageHeight: number;
  detections: PersonDetectionBox[];
  faceCount: number;
  found: boolean;
};

export type PersonClassificationMatch = {
  assetPersonId: string;
  personName: string;
  personTypeId: string | null;
  personTypeName: string;
  rawSimilarity: number;
  similarity: number;
  confidence: number;
  detectionIndex: number;
  supportingReferenceCount: number;
  recommendedTags: PersonTagItem[];
};

export type PersonFaceClassificationResult = {
  detectionIndex: number;
  topMatches: PersonClassificationMatch[];
  bestMatch: PersonClassificationMatch | null;
  noConfidentMatch: boolean;
};

export type PersonClassificationResult = {
  faces: PersonFaceClassificationResult[];
};
