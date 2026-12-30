import "server-only";

import { inflateRawSync } from "node:zlib";

export type ZipEntryHeader = {
  fileName: string;
  normalizedPath: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
};

export type ZipArchiveHandle = {
  entries: ZipEntryHeader[];
  readEntry: (entry: ZipEntryHeader) => Promise<Buffer>;
};

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const TAIL_PROBE_BYTES = 65_557;
const MAX_FULL_BUFFER_FALLBACK_BYTES = 512 * 1024 * 1024;

export function normalizeZipEntryPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
}

function isIgnoredZipEntry(normalizedPath: string): boolean {
  if (!normalizedPath) return true;
  if (normalizedPath.startsWith("__MACOSX/") || normalizedPath === "__MACOSX") return true;
  const segments = normalizedPath.split("/");
  const baseName = segments.at(-1) ?? "";
  if (baseName === ".DS_Store" || baseName.startsWith("._")) return true;
  return false;
}

function parseZip64ExtraField(
  extra: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean,
  needLocalOffset: boolean,
) {
  let offset = 0;
  while (offset + 4 <= extra.byteLength) {
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    offset += 4;
    if (headerId === 0x0001 && offset + dataSize <= extra.byteLength) {
      let cursor = offset;
      let uncompressedSize: number | undefined;
      let compressedSize: number | undefined;
      let localHeaderOffset: number | undefined;
      if (needUncompressed && cursor + 8 <= offset + dataSize) {
        uncompressedSize = Number(extra.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (needCompressed && cursor + 8 <= offset + dataSize) {
        compressedSize = Number(extra.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (needLocalOffset && cursor + 8 <= offset + dataSize) {
        localHeaderOffset = Number(extra.readBigUInt64LE(cursor));
      }
      return { uncompressedSize, compressedSize, localHeaderOffset };
    }
    offset += dataSize;
  }
  return {};
}

function parseCentralDirectoryBuffer(buffer: Buffer, expectedEntries?: number): ZipEntryHeader[] {
  const entries: ZipEntryHeader[] = [];
  let offset = 0;

  while (offset + 46 <= buffer.byteLength) {
    if (buffer.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      break;
    }

    const compressionMethod = buffer.readUInt16LE(offset + 10);
    let compressedSize = buffer.readUInt32LE(offset + 20);
    let uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    let localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLength;
    const extraEnd = nameEnd + extraLength;
    if (extraEnd > buffer.byteLength) {
      throw new Error("Corrupted ZIP central directory");
    }

    const fileName = buffer.subarray(nameStart, nameEnd).toString("utf8");
    const extra = buffer.subarray(nameEnd, extraEnd);

    const needUncompressed = uncompressedSize === 0xffffffff;
    const needCompressed = compressedSize === 0xffffffff;
    const needLocalOffset = localHeaderOffset === 0xffffffff;
    if (needUncompressed || needCompressed || needLocalOffset) {
      const z64 = parseZip64ExtraField(extra, needUncompressed, needCompressed, needLocalOffset);
      if (z64.uncompressedSize !== undefined) uncompressedSize = z64.uncompressedSize;
      if (z64.compressedSize !== undefined) compressedSize = z64.compressedSize;
      if (z64.localHeaderOffset !== undefined) localHeaderOffset = z64.localHeaderOffset;
    }

    const normalizedPath = normalizeZipEntryPath(fileName);
    const isDirectory = normalizedPath.endsWith("/");
    if (!isIgnoredZipEntry(normalizedPath) && !isDirectory) {
      entries.push({
        fileName,
        normalizedPath,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        isDirectory: false,
      });
    }

    offset = extraEnd + commentLength;
    if (expectedEntries !== undefined && entries.length >= expectedEntries && offset >= buffer.byteLength) {
      break;
    }
  }

  return entries;
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.byteLength - TAIL_PROBE_BYTES);
  for (let offset = buffer.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error("Invalid ZIP archive: missing end of central directory");
}

function decompressEntrySlice(slice: Buffer, entry: ZipEntryHeader): Buffer {
  if (slice.byteLength < 30 || slice.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error(`Invalid ZIP local header for ${entry.normalizedPath}`);
  }
  const localFileNameLength = slice.readUInt16LE(26);
  const localExtraLength = slice.readUInt16LE(28);
  const dataStart = 30 + localFileNameLength + localExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > slice.byteLength) {
    throw new Error(`Truncated ZIP entry data for ${entry.normalizedPath}`);
  }
  const compressed = slice.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return Buffer.from(compressed);
  }
  if (entry.compressionMethod === 8) {
    return inflateRawSync(compressed);
  }
  throw new Error(
    `Unsupported ZIP compression method (${entry.compressionMethod}) for ${entry.normalizedPath}`,
  );
}

export function openZipArchiveFromBuffer(buffer: Buffer): ZipArchiveHandle {
  const eocdOffset = findEocdOffset(buffer);
  let entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  let centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    entryCount === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset >= 0 && buffer.readUInt32LE(locatorOffset) === ZIP64_EOCD_LOCATOR_SIGNATURE) {
      const z64Offset = Number(buffer.readBigUInt64LE(locatorOffset + 8));
      if (z64Offset >= 0 && z64Offset + 56 <= buffer.byteLength && buffer.readUInt32LE(z64Offset) === ZIP64_EOCD_SIGNATURE) {
        entryCount = Number(buffer.readBigUInt64LE(z64Offset + 32));
        centralDirSize = Number(buffer.readBigUInt64LE(z64Offset + 40));
        centralDirOffset = Number(buffer.readBigUInt64LE(z64Offset + 48));
      }
    }
  }

  const centralDirBuffer = buffer.subarray(centralDirOffset, centralDirOffset + centralDirSize);
  const entries = parseCentralDirectoryBuffer(centralDirBuffer, entryCount);

  return {
    entries,
    readEntry: async (entry) => {
      const slice = buffer.subarray(entry.localHeaderOffset);
      return decompressEntrySlice(slice, entry);
    },
  };
}

async function fetchByteRange(
  url: string,
  rangeHeader: string,
  signal?: AbortSignal,
): Promise<{ status: number; buffer: Buffer; start: number | null; totalSize: number | null }> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Range: rangeHeader,
    },
    cache: "no-store",
    signal: signal ?? AbortSignal.timeout(30_000),
  });

  if (!response.ok && response.status !== 206) {
    return {
      status: response.status,
      buffer: Buffer.alloc(0),
      start: null,
      totalSize: null,
    };
  }

  let start: number | null = null;
  let totalSize: number | null = null;
  const contentRange = response.headers.get("content-range");
  if (contentRange) {
    const match = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
    if (match) {
      start = Number(match[1]);
      totalSize = Number(match[3]);
    }
  }

  const arrayBuffer = await response.arrayBuffer();
  return {
    status: response.status,
    buffer: Buffer.from(arrayBuffer),
    start,
    totalSize,
  };
}

export async function openZipArchiveFromUrl(
  url: string,
  options?: { signal?: AbortSignal },
): Promise<ZipArchiveHandle> {
  const tailResult = await fetchByteRange(url, `bytes=-${TAIL_PROBE_BYTES}`, options?.signal);

  if (tailResult.status === 200) {
    return openZipArchiveFromBuffer(tailResult.buffer);
  }

  if (
    tailResult.status === 206 &&
    tailResult.start !== null &&
    tailResult.totalSize !== null &&
    tailResult.totalSize > 22
  ) {
    if (tailResult.start === 0 && tailResult.buffer.byteLength === tailResult.totalSize) {
      return openZipArchiveFromBuffer(tailResult.buffer);
    }

    const tailStart = tailResult.start;
    const totalSize = tailResult.totalSize;
    const tailBuffer = tailResult.buffer;
    const eocdOffsetInTail = findEocdOffset(tailBuffer);
    let entryCount = tailBuffer.readUInt16LE(eocdOffsetInTail + 10);
    let centralDirSize = tailBuffer.readUInt32LE(eocdOffsetInTail + 12);
    let centralDirOffset = tailBuffer.readUInt32LE(eocdOffsetInTail + 16);

    if (
      entryCount === 0xffff ||
      centralDirSize === 0xffffffff ||
      centralDirOffset === 0xffffffff
    ) {
      const locatorOffset = eocdOffsetInTail - 20;
      if (
        locatorOffset >= 0 &&
        tailBuffer.readUInt32LE(locatorOffset) === ZIP64_EOCD_LOCATOR_SIGNATURE
      ) {
        const z64Offset = Number(tailBuffer.readBigUInt64LE(locatorOffset + 8));
        const z64Slice = await fetchByteRange(
          url,
          `bytes=${z64Offset}-${z64Offset + 55}`,
          options?.signal,
        );
        if (
          (z64Slice.status === 206 || z64Slice.status === 200) &&
          z64Slice.buffer.byteLength >= 56 &&
          z64Slice.buffer.readUInt32LE(0) === ZIP64_EOCD_SIGNATURE
        ) {
          entryCount = Number(z64Slice.buffer.readBigUInt64LE(32));
          centralDirSize = Number(z64Slice.buffer.readBigUInt64LE(40));
          centralDirOffset = Number(z64Slice.buffer.readBigUInt64LE(48));
        }
      }
    }

    const centralDirEnd = centralDirOffset + centralDirSize - 1;
    let centralDirBuffer: Buffer;
    if (centralDirOffset >= tailStart && centralDirEnd < totalSize) {
      centralDirBuffer = tailBuffer.subarray(
        centralDirOffset - tailStart,
        centralDirOffset - tailStart + centralDirSize,
      );
    } else {
      const cdResult = await fetchByteRange(
        url,
        `bytes=${centralDirOffset}-${centralDirEnd}`,
        options?.signal,
      );
      if (cdResult.status !== 206 && cdResult.status !== 200) {
        throw new Error(`Failed to fetch ZIP central directory (${cdResult.status})`);
      }
      centralDirBuffer = cdResult.buffer;
    }

    const entries = parseCentralDirectoryBuffer(centralDirBuffer, entryCount);

    return {
      entries,
      readEntry: async (entry) => {
        const headerResult = await fetchByteRange(
          url,
          `bytes=${entry.localHeaderOffset}-${Math.min(totalSize - 1, entry.localHeaderOffset + 29)}`,
          options?.signal,
        );
        if (
          (headerResult.status !== 206 && headerResult.status !== 200) ||
          headerResult.buffer.byteLength < 30 ||
          headerResult.buffer.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE
        ) {
          throw new Error(`Invalid ZIP local header for ${entry.normalizedPath}`);
        }
        const localNameLen = headerResult.buffer.readUInt16LE(26);
        const localExtraLen = headerResult.buffer.readUInt16LE(28);
        const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + entry.compressedSize - 1;

        if (entry.compressedSize === 0) {
          return Buffer.alloc(0);
        }

        const dataResult = await fetchByteRange(
          url,
          `bytes=${dataStart}-${dataEnd}`,
          options?.signal,
        );
        if (dataResult.status !== 206 && dataResult.status !== 200) {
          throw new Error(`Failed to read ZIP entry ${entry.normalizedPath} (${dataResult.status})`);
        }
        if (entry.compressionMethod === 0) {
          return dataResult.buffer;
        }
        if (entry.compressionMethod === 8) {
          return inflateRawSync(dataResult.buffer);
        }
        throw new Error(
          `Unsupported ZIP compression method (${entry.compressionMethod}) for ${entry.normalizedPath}`,
        );
      },
    };
  }

  const fullResponse = await fetch(url, {
    method: "GET",
    cache: "no-store",
    signal: options?.signal ?? AbortSignal.timeout(120_000),
  });
  if (!fullResponse.ok) {
    throw new Error(`Failed to download ZIP archive (${fullResponse.status})`);
  }
  const declaredSize = Number(fullResponse.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > MAX_FULL_BUFFER_FALLBACK_BYTES) {
    throw new Error("ZIP archive exceeds maximum supported size");
  }
  const buffer = Buffer.from(await fullResponse.arrayBuffer());
  return openZipArchiveFromBuffer(buffer);
}
