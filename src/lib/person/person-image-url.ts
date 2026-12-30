import "server-only";

import {
  getCachedBrowserS3ObjectUrl,
  getCachedSignedS3ObjectUrl,
  getS3PublicObjectUrl,
} from "@/lib/s3";

const DEFAULT_PRIVATE_READ_TTL_SECONDS = 60 * 60;

export function isPersonPrivateS3ReadEnabled(): boolean {
  return process.env.PERSON_S3_PRIVATE_READ === "true";
}

export function resolvePersonImageUrl(
  objectKey: string,
  options?: {
    expiresInSeconds?: number;
    forBrowser?: boolean;
  },
): string {
  if (isPersonPrivateS3ReadEnabled()) {
    const expiresInSeconds = options?.expiresInSeconds ?? DEFAULT_PRIVATE_READ_TTL_SECONDS;
    if (options?.forBrowser) {
      return getCachedBrowserS3ObjectUrl({ objectKey, expiresInSeconds }).signedUrl;
    }
    return getCachedSignedS3ObjectUrl({ objectKey, expiresInSeconds }).signedUrl;
  }

  if (options?.forBrowser) {
    return getCachedBrowserS3ObjectUrl({
      objectKey,
      expiresInSeconds: options.expiresInSeconds,
    }).signedUrl;
  }

  return getS3PublicObjectUrl(objectKey);
}

export function resolvePersonImageUrlWithExpiry(
  objectKey: string,
  options?: {
    expiresInSeconds?: number;
    forBrowser?: boolean;
  },
): {
  url: string;
  signedUrl: string;
  signedUrlExpiresAt: number;
} {
  const expiresInSeconds =
    options?.expiresInSeconds ??
    (isPersonPrivateS3ReadEnabled() ? DEFAULT_PRIVATE_READ_TTL_SECONDS : 60 * 30);

  if (options?.forBrowser) {
    const { signedUrl, signedUrlExpiresAt } = getCachedBrowserS3ObjectUrl({
      objectKey,
      expiresInSeconds,
    });
    return {
      url: signedUrl,
      signedUrl,
      signedUrlExpiresAt,
    };
  }

  if (isPersonPrivateS3ReadEnabled()) {
    const { signedUrl, signedUrlExpiresAt } = getCachedSignedS3ObjectUrl({
      objectKey,
      expiresInSeconds,
    });
    return {
      url: signedUrl,
      signedUrl,
      signedUrlExpiresAt,
    };
  }

  const publicUrl = getS3PublicObjectUrl(objectKey);
  return {
    url: publicUrl,
    signedUrl: publicUrl,
    signedUrlExpiresAt: Date.now() + expiresInSeconds * 1000,
  };
}
