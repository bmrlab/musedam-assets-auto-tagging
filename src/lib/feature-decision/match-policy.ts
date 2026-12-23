import { hasFeatureRecognitionFailure } from "./completion";
import { matchProductsByAssetName } from "@/lib/product/product-name-match";
import type { FeatureDecisionCandidate, FeatureDecisionDiagnostics, FeatureDecisionResponse } from "./types";
import { meetsFeatureConfidenceThreshold } from "@/lib/tagging/feature-confidence";
import type {
  TaggingBrandBestMatch,
  TaggingBrandRecommendation,
  TaggingIpBestMatch,
  TaggingIpRecommendation,
} from "@/prisma/client";

/** Explicit arrays contain final decisions; an empty array must never revive retrieval results. */
export function getBrandMatches(
  recommendation: TaggingBrandRecommendation | null | undefined,
): TaggingBrandBestMatch[] {
  if (!recommendation) return [];
  const normalizeHistoricalMatch = (match: TaggingBrandBestMatch): TaggingBrandBestMatch => ({
    ...match,
    referenceMatchStrategy: match.referenceMatchStrategy === "average" ? "average" : "highest",
    matchedReferenceImageId: match.matchedReferenceImageId ?? null,
  });
  if (Array.isArray(recommendation.matches))
    return recommendation.matches.map(normalizeHistoricalMatch);
  if (!recommendation.bestMatch) return [];
  return [
    normalizeHistoricalMatch({
      ...recommendation.bestMatch,
      recommendedTags: [
        ...new Map(
          [
            ...(recommendation.bestMatch.recommendedTags ?? []),
            ...(recommendation.recommendedTags ?? []),
          ].map((tag) => [tag.assetTagId, tag] as const),
        ).values(),
      ],
    }),
  ];
}

export function getIpMatches(
  recommendation: TaggingIpRecommendation | null | undefined,
): TaggingIpBestMatch[] {
  if (!recommendation) return [];
  if (Array.isArray(recommendation.matches)) return recommendation.matches;
  if (!recommendation.bestMatch) return [];
  return [
    {
      ...recommendation.bestMatch,
      recommendedTags: [
        ...new Map(
          [
            ...(recommendation.bestMatch.recommendedTags ?? []),
            ...(recommendation.recommendedTags ?? []),
          ].map((tag) => [tag.assetTagId, tag] as const),
        ).values(),
      ],
    },
  ];
}

function strongestDistinct<T extends { confidence: number; similarity: number }>(
  matches: T[],
  getId: (match: T) => string,
): T[] {
  const byId = new Map<string, T>();
  for (const match of matches) {
    const id = getId(match);
    const current = byId.get(id);
    if (
      !current ||
      match.confidence > current.confidence ||
      (match.confidence === current.confidence && match.similarity > current.similarity)
    ) {
      byId.set(id, match);
    }
  }
  return [...byId.values()].sort(
    (left, right) =>
      right.confidence - left.confidence ||
      right.similarity - left.similarity ||
      String(getId(left)).localeCompare(String(getId(right))),
  );
}

export function getAcceptedBrandMatches(
  recommendation: TaggingBrandRecommendation | null | undefined,
): TaggingBrandBestMatch[] {
  return strongestDistinct(
    getBrandMatches(recommendation).filter((match) =>
      meetsFeatureConfidenceThreshold("brand", match.confidence, recommendation?.confidenceThreshold),
    ),
    (match) => match.assetLogoId,
  );
}

export function getAcceptedIpMatches(
  recommendation: TaggingIpRecommendation | null | undefined,
): TaggingIpBestMatch[] {
  return strongestDistinct(
    getIpMatches(recommendation).filter((match) =>
      meetsFeatureConfidenceThreshold("ip", match.confidence, recommendation?.confidenceThreshold),
    ),
    (match) => match.assetIpId,
  );
}


/**
 * Conflict and specificity notes explain a score; they are not extra acceptance gates.
 * A logo backed by path evidence alone requires the logo's configured folder inclusion rule.
 */
export function getScoredFeaturePredictions(diagnostics: FeatureDecisionDiagnostics | undefined) {
  if (diagnostics?.decision.status !== "completed" || hasFeatureRecognitionFailure(diagnostics)) return [];
  const folderMatched = new Set(diagnostics.folderMatchedLogoIds ?? []);
  return (diagnostics.decision.result?.matches ?? []).filter(match =>
    Number.isFinite(match.confidence) && match.confidence >= 0 && match.confidence <= 100 &&
    !(match.candidateId.startsWith("logo:") && Array.isArray(match.evidence) && match.evidence.length > 0 &&
      match.evidence.every(evidence => evidence === "path") && !folderMatched.has(match.candidateId.slice(5))),
  );
}

/** A video similarity hit proposes an identity; it is not evidence of a visible product or mark. */
export function filterVideoIdentityMatches(
  result: FeatureDecisionResponse,
  candidates: FeatureDecisionCandidate[],
  input: {
    frameTimestamps: number[];
    imageMode: boolean;
    ocr: string[];
    fileName?: string;
    evidenceRechecks?: ReadonlyMap<number, ReadonlyMap<string, { localized: boolean }>>;
  },
): FeatureDecisionResponse {
  const byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  const products = candidates.filter(candidate => candidate.featureType === "product")
    .map(candidate => ({ id: candidate.candidateId, name: candidate.name }));
  const namedInOcr = new Set(matchProductsByAssetName(input.ocr.join(" "), products).map(product => product.id));
  const namedInFile = new Set(matchProductsByAssetName(input.fileName ?? "", products).map(product => product.id));
  const matches = result.matches.filter(match => {
    const candidate = byId.get(match.candidateId);
    if (!candidate) return false;
    if (candidate.featureType === "ip") return true;
    const evidence = new Set(match.evidence);
    const timestamp = match.visualFrameIndex == null ? undefined
      : input.frameTimestamps[match.visualFrameIndex - 1];
    const recheck = timestamp === undefined ? undefined : input.evidenceRechecks?.get(timestamp);
    const confirmed = recheck?.get(match.candidateId);
    const frameSupportsCandidate = timestamp !== undefined &&
      (recheck ? Boolean(confirmed) : !candidate.sampleTimes?.length || candidate.sampleTimes.includes(timestamp));
    const visual = input.imageMode && Boolean(candidate.referenceImage) &&
      evidence.has("visual") && frameSupportsCandidate;
    if (candidate.featureType === "logo") {
      return visual ||
        (evidence.has("ocr") && Boolean(candidate.ocrMatch)) ||
        (evidence.has("path") && Boolean(candidate.folderMatch));
    }
    const localized = recheck ? confirmed?.localized : candidate.regionEvidence?.some(region => !region.wholeAssetFallback);
    return (visual && (localized || Boolean(candidate.metadataMatches?.length) ||
        namedInOcr.has(candidate.candidateId))) ||
      (evidence.has("ocr") && namedInOcr.has(candidate.candidateId)) ||
      (evidence.has("filename") && namedInFile.has(candidate.candidateId));
  });
  return { outcome: matches.length ? "matched" : "no_match", matches };
}
