import { queueSleep } from "@/lib/tagging/queue-execution";
// @vitest-environment node
import { classifyAssetFeatures } from "@/lib/feature-decision/classify";
import type { FeatureDecisionCandidate } from "@/lib/feature-decision/types";
import { getFeatureThresholds } from "@/lib/tagging/feature-threshold-settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const mocks = vi.hoisted(() => ({
  detectLogo: vi.fn(),
  logo: vi.fn(),
  ip: vi.fn(),
  product: vi.fn(),
  decision: vi.fn(),
  ocr: vi.fn(),
  logos: vi.fn(),
  products: vi.fn(),
  ips: vi.fn(),
  fetchImage: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/tagging/feature-threshold-settings", () => ({ getFeatureThresholds: async () => ({ brand: 75, product: 80, ip: 80, person: 60 }) }));
vi.mock("@/lib/brand/logo-classification", () => ({
  classifyBrandImageCrops: mocks.logo,
  detectBrandLogoBoxes: mocks.detectLogo,
}));
vi.mock("@/lib/brand/logo-detection-prompt", () => ({ fetchLogoDetectionLabelText: vi.fn() }));
vi.mock("@/lib/ip/ip-classification", () => ({
  classifyIpImageCrops: mocks.ip,
  detectIpFigureBoxes: vi.fn(),
}));
vi.mock("@/lib/product/product-classification", () => ({
  classifyProductImageRegions: mocks.product,
  detectProductFigureBoxes: vi.fn(),
}));
vi.mock("@/lib/feature-decision/service", () => ({ runFeatureDecision: mocks.decision, recognizeFeatureOcr: mocks.ocr }));
vi.mock("@/prisma/prisma", () => ({
  default: {
    assetLogo: { findMany: mocks.logos },
    assetProduct: { findMany: mocks.products },
    assetIp: { findMany: mocks.ips },
  },
}));
vi.mock("@/lib/s3", () => ({
  getCachedSignedS3ObjectUrl: ({ objectKey }: { objectKey: string }) => ({ signedUrl: objectKey }),
}));
vi.mock("@/lib/tagging/classification-image", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tagging/classification-image")>()),
  cropImageToDataUrl: vi.fn().mockResolvedValue("internal-crop"),
  fetchRemoteImageInput: mocks.fetchImage,
}));

const imageInput = {
  width: 1000,
  height: 1000,
  mimeType: "image/jpeg",
  byteLength: 1,
  buffer: Buffer.from([0]),
  dataUrl: "whole-source",
  sourceImage: { url: "https://example.test/source.jpg", width: 1000, height: 1000 },
};
const box = (index: number) => ({
  xMin: index * 100,
  yMin: 0,
  xMax: index * 100 + 80,
  yMax: 80,
  score: 0.9,
  label: "object",
});
const logo = (id: string, similarity = 0.99) => ({
  assetLogoId: id,
  logoName: id,
  logoTypeId: null,
  logoTypeName: "Logo",
  similarity,
  confidence: 99,
  detectionIndex: 0,
});
const decisionMatch = (id: string, confidence = 91) => ({
  candidateId: `logo:${id}`,
  confidence,
  reason: "Visible identity matches reference",
  evidence: ["visual"],
  conflicts: [],
  specificityLimit: null,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ocr.mockResolvedValue({ status: "empty", segments: [] });
  vi.stubEnv("DECISION_LLM_IMAGE_USE", "true");
  mocks.logo.mockResolvedValue({
    topMatches: [logo("first"), logo("lower", 0.6)],
    bestMatch: logo("first"),
    noConfidentMatch: true,
    winningDetectionIndex: 0,
  });
  mocks.logos.mockResolvedValue(
    ["first", "lower"].map((id) => ({ id, notes: "", images: [{ objectKey: `reference-${id}` }] })),
  );
  mocks.products.mockResolvedValue([]);
  mocks.ips.mockResolvedValue([]);
  mocks.fetchImage.mockImplementation(async (url: string) => ({ dataUrl: `prepared-${url}` }));
  mocks.decision.mockResolvedValue({
    ocr: { status: "completed", segments: ["OCR identity"] },
    decision: {
      status: "completed",
      result: { outcome: "matched", matches: [decisionMatch("lower")] },
    },
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("whole-asset feature decision orchestration", () => {
  it("sends both a logo wordmark and its uploaded graphical variant in highest mode", async () => {
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: "black" } }).png().toBuffer();
    mocks.fetchImage.mockResolvedValue({ dataUrl: `data:image/png;base64,${png.toString("base64")}` });
    mocks.logo.mockResolvedValue({ topMatches: [{ ...logo("first"), referenceMatchStrategy: "highest" }],
      bestMatch: logo("first"), noConfidentMatch: false, winningDetectionIndex: 0 });
    mocks.logos.mockResolvedValue([{
      id: "first", name: "HERA", notes: "素材中包含HERA文字的都需要识别到该特征", images: [
        { id: "wordmark", objectKey: "orchestration-wordmark" },
        { id: "monogram", objectKey: "orchestration-monogram" },
      ],
    }]);
    mocks.decision.mockResolvedValue({ ocr: { status: "empty", segments: [] }, decision: {
      status: "completed", result: { outcome: "matched", matches: [decisionMatch("first", 95)] },
    } });
    await classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["logo"], imageMode: true, boxes: { logo: [box(0)] } });
    const candidate = mocks.decision.mock.calls[0][0].candidates.find((c: FeatureDecisionCandidate) => c.candidateId === "logo:first");
    expect(candidate).toMatchObject({ referenceMatchStrategy: "highest", referenceImageCount: 2, referenceImageIds: ["wordmark", "monogram"] });
    expect(candidate.referenceImage).toMatch(/^data:image\/jpeg;base64,/);
    expect(mocks.fetchImage.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
      "orchestration-wordmark", "orchestration-monogram",
    ]));
  });

  it("keeps only the highest-scoring product per region and recalls filename identity", async () => {
    const matches = ["first", "lower"].map((id, index) => ({
      assetProductId: id, productName: id, productTypeId: null, productTypeName: "Products",
      description: "", generalCategory: "bottle", confidence: 95 - index,
      similarity: 0.95 - index * 0.01, imageSimilarity: 0.95 - index * 0.01,
      descriptionSimilarity: 0, detectionIndex: 0, detectionIndices: [0], recommendedTags: [
        { assetTagId: 100 + index, tagPath: ["Products", id] },
      ],
    }));
    mocks.product.mockResolvedValue({ matches: [matches[0]], topMatches: matches,
      bestMatch: matches[0], noConfidentMatch: false, winningDetectionIndex: 0,
      rawDetections: [box(0)], detections: [{ detectionIndex: 0, sourceDetectionIndices: [0],
        box: box(0), topMatches: matches, bestMatch: matches[0], noConfidentMatch: false }],
    });
    mocks.products.mockResolvedValue([
      ...matches.map(match => ({ id: match.assetProductId, name: match.productName, notes: "", images: [], tags: [] })),
      { id: "415", name: "赫妍魅感裸透镜彩唇釉 415", productTypeId: null, productTypeName: "主推产品",
        description: "", generalCategory: "lip gloss", notes: "", images: [], tags: [] },
    ]);
    mocks.decision.mockResolvedValue({
      ocr: { status: "empty", segments: [] },
      decision: { status: "completed", result: { outcome: "matched", matches: matches.map((match, index) => ({
        ...decisionMatch(match.assetProductId, 95 - index), candidateId: `product:${match.assetProductId}`, evidence: ["retrieval"],
      })) } },
    });
    const result = await classifyAssetFeatures({ teamId: 1, imageInput,
      enabledTypes: ["product"], boxes: { product: [box(0)] }, imageMode: false,
      fileName: "赫妍魅感裸透镜彩唇釉415_试色图",
    });
    expect(result.product?.matches.map(match => match.assetProductId)).toEqual(["415", "first"]);
    expect(result.unacceptedIdentityTagIds).toEqual([101]);
    expect(mocks.decision.mock.calls[0][0].candidates.find((candidate: FeatureDecisionCandidate) => candidate.candidateId === "product:first").regionEvidence)
      .toEqual([{ regionId: "product:0", wholeAssetFallback: false, similarity: 0.95, imageSimilarity: 0.95, descriptionSimilarity: 0 }]);
    expect(result.product?.matches[0]).toMatchObject({ matchingSource: "assetName", detectionIndex: -1, detectionIndices: [] });
    expect(result.product?.topMatches.map(match => match.assetProductId)).toEqual(["first"]);
    expect(result.diagnostics.decision.result?.matches.map(match => match.candidateId)).toEqual(["product:first"]);
  });
  it.each([false, true])(
    "merges video candidates with a queue deadline set to %s",
    async (queued) => {
      const decisionSignal = queued ? new AbortController().signal : undefined;
      mocks.detectLogo.mockResolvedValue({ detections: [box(0)] });
      const first = [
        logo("shared", 0.8),
        ...Array.from({ length: 10 }, (_, i) => logo(`first-${i}`, 0.7)),
      ];
      const second = [
        logo("shared", 0.9),
        logo("later", 0.95),
        ...Array.from({ length: 10 }, (_, i) => logo(`second-${i}`, 0.7)),
      ];
      mocks.logo
        .mockResolvedValueOnce({ topMatches: first, bestMatch: first[0], noConfidentMatch: true })
        .mockResolvedValueOnce({
          topMatches: second,
          bestMatch: second[1],
          noConfidentMatch: true,
        });
      mocks.ocr.mockResolvedValue({ status: "completed", segments: ["later"] });
      mocks.logos.mockResolvedValue([{ id: "later", name: "later", notes: "", images: [] }]);
      mocks.decision.mockResolvedValue({
        ocr: { status: "disabled", segments: [] },
        decision: {
          status: "completed",
          result: {
            outcome: "matched",
            matches: [
              { ...decisionMatch("later"), evidence: ["ocr"] },
              { ...decisionMatch("shared"), evidence: ["retrieval"] },
            ],
          },
        },
      });
      const result = await classifyAssetFeatures({
        teamId: 1,
        enabledTypes: ["logo"],
        imageMode: false,
        video: {
          frames: [
            { imageInput, timestamp: 0 },
            { imageInput, timestamp: 8 },
          ],
          sourceImage: "",
          sheetColumns: 2,
          frameLoadFailures: 0,
          signal: new AbortController().signal,
          decisionSignal,
        },
      });
      expect(mocks.decision).toHaveBeenCalledOnce();
      expect(mocks.decision.mock.calls[0][0].signal).toBe(decisionSignal);
      const candidates: FeatureDecisionCandidate[] = mocks.decision.mock.calls[0][0].candidates;
      expect(candidates).toHaveLength(15);
      expect(candidates.filter(({ candidateId }) => candidateId === "logo:shared")).toEqual([
        expect.objectContaining({ similarity: 0.9, sampleTimes: [0, 8] }),
      ]);
      expect(candidates[0]).toMatchObject({ candidateId: "logo:later", sampleTimes: [8] });
      expect(result.brand?.matches?.map(({ assetLogoId }) => assetLogoId)).toEqual(["later"]);
    },
  );

  it.each([
    ["logo", true, 43],
    ["logo", false, 43],
    ["product", true, 43],
    ["product", false, 43],
    ["ip", true, 43],
    ["ip", false, 43],
    ["product", false, 86],
  ] as const)(
    "retains %s predictions in imageMode=%s and applies the threshold to score %d",
    async (type, imageMode, confidence) => {
      const common = {
        productTypeId: null,
        productTypeName: "Products",
        ipTypeId: null,
        ipTypeName: "IP",
        description: "",
        generalCategory: "",
        recommendedTags: [],
        imageSimilarity: 0.99,
        descriptionSimilarity: 0,
      };
      const retrievalMatches = ["first", "lower"].map((id) => ({
        ...logo(id),
        ...common,
        assetProductId: id,
        productName: id,
        assetIpId: id,
        ipName: id,
        detectionIndices: [0],
      }));
      const retrieval = {
        topMatches: retrievalMatches,
        bestMatch: retrievalMatches[0],
        matches: retrievalMatches,
        noConfidentMatch: false,
        winningDetectionIndex: 0,
        rawDetections: [box(0)],
        detections: [
          {
            detectionIndex: 0,
            sourceDetectionIndices: [0],
            box: box(0),
            topMatches: retrievalMatches,
            bestMatch: retrievalMatches[0],
            noConfidentMatch: false,
          },
        ],
      };
      mocks.logo.mockResolvedValue(retrieval);
      mocks.product.mockResolvedValue(retrieval);
      mocks.ip.mockResolvedValue(retrieval);
      const catalog = ["first", "lower"].map((id) => ({
        id,
        matchPattern: "whole",
        notes: "Catalog nickname",
        images: [{ objectKey: `reference-${id}` }],
      }));
      mocks.products.mockResolvedValue(catalog);
      mocks.ips.mockResolvedValue(catalog);
      const alternatives = ["first", "lower"].map((id, index) => ({
        ...decisionMatch(id, index ? 0 : confidence),
        candidateId: `${type}:${id}`,
        evidence: [imageMode ? "visual" : "retrieval"],
        specificityLimit: "Exact variant unresolved",
        conflicts: ["Filename is ambiguous"],
      }));
      mocks.decision.mockResolvedValue({
        ocr: { status: "completed", segments: ["Series"] },
        decision: { status: "completed", result: { outcome: "matched", matches: alternatives } },
      });
      const result = await classifyAssetFeatures({
        teamId: 1,
        imageInput,
        enabledTypes: [type],
        boxes: { [type]: [box(0)] },
        imageMode,
      });
      const classified =
        type === "logo" ? result.brand : type === "product" ? result.product : result.ip;
      expect(classified?.topMatches.map((entry) => entry.confidence)).toEqual(
        type === "product" ? [confidence] : [confidence, 0],
      );
      expect(classified?.matches?.map((entry) => entry.confidence)).toEqual(
        confidence === 86 ? [86] : [],
      );
      expect(classified?.bestMatch?.confidence).toBe(confidence);
      expect(result.diagnostics.decision.result?.matches).toEqual(
        type === "product" ? alternatives.slice(0, 1) : alternatives,
      );
      expect(mocks.decision).toHaveBeenCalledOnce();
      if (type === "product") expect(mocks.decision.mock.calls[0][0].candidates[0].notes).toBe("Catalog nickname");
    },
  );

  it.each([true, false])(
    "accepts high-confidence predictions despite conflicts and specificity notes in imageMode=%s",
    async (imageMode) => {
      mocks.decision.mockResolvedValue({
        ocr: { status: "empty", segments: [] },
        decision: {
          status: "completed",
          result: {
            outcome: "matched",
            matches: [
              {
                ...decisionMatch("first", 99),
                evidence: [imageMode ? "visual" : "retrieval"],
                conflicts: ["Identity conflict unresolved"],
                specificityLimit: "Only brand association known",
              },
              { ...decisionMatch("lower", 91), evidence: [imageMode ? "visual" : "retrieval"] },
            ],
          },
        },
      });
      const result = await classifyAssetFeatures({
        teamId: 1,
        imageInput,
        enabledTypes: ["logo"],
        boxes: { logo: [box(0)] },
        imageMode,
      });
      expect(result.brand?.topMatches.map((entry) => entry.assetLogoId)).toEqual([
        "first",
        "lower",
      ]);
      expect(result.brand?.matches?.map((entry) => entry.assetLogoId)).toEqual(["first", "lower"]);
      expect(result.brand?.bestMatch).toMatchObject({
        assetLogoId: "first",
        decision: {
          conflicts: ["Identity conflict unresolved"],
          specificityLimit: "Only brand association known",
        },
      });
    },
  );

  it("uses text mode by default and enables image evidence only when the env key is true", async () => {
    const input = {
      teamId: 1,
      imageInput,
      enabledTypes: ["logo" as const],
      boxes: { logo: [box(0)] },
      fileName: "lower.jpg",
      folderPath: "/Brands/lower",
    };
    mocks.decision.mockResolvedValueOnce({
      ocr: { status: "completed", segments: ["lower"] },
      decision: {
        status: "completed",
        result: {
          outcome: "matched",
          matches: [{ ...decisionMatch("lower"), evidence: ["retrieval", "ocr"] }],
        },
      },
    });
    vi.stubEnv("DECISION_LLM_IMAGE_USE", "false");
    const result = await classifyAssetFeatures(input);
    expect(result.brand?.bestMatch?.assetLogoId).toBe("lower");
    expect(result.brand?.bestMatch?.confidence).toBe(91);
    expect(result.diagnostics).toMatchObject({
      mode: "llm",
      decisionInputMode: "text",
      ocr: { status: "completed" },
      decision: { status: "completed" },
    });
    expect(mocks.logo.mock.calls[0][0].retrievalOnly).toBe(true);
    expect(mocks.decision).toHaveBeenCalledOnce();
    expect(mocks.decision.mock.calls[0][0]).toMatchObject({
      imageMode: false,
      fileName: input.fileName,
      folderPath: input.folderPath,
    });
    expect(
      mocks.decision.mock.calls[0][0].candidates.every(
        (candidate: FeatureDecisionCandidate) => candidate.referenceImage === undefined,
      ),
    ).toBe(true);
    expect(mocks.fetchImage).not.toHaveBeenCalled();
    vi.stubEnv("DECISION_LLM_IMAGE_USE", "true");
    const next = await classifyAssetFeatures(input);
    expect(next.diagnostics).toMatchObject({ mode: "llm", decisionInputMode: "image" });
    expect(mocks.decision).toHaveBeenCalledTimes(2);
    expect(mocks.fetchImage).toHaveBeenCalledTimes(2);
  });

  it("retains every product region in text-only mode", async () => {
    const boxes = Array.from({ length: 9 }, (_, index) => box(index));
    mocks.product.mockResolvedValue({
      topMatches: [],
      matches: [],
      bestMatch: null,
      rawDetections: boxes,
      detections: [],
      noConfidentMatch: true,
      winningDetectionIndex: null,
    });
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["product"],
      boxes: { product: boxes },
      imageMode: false,
    });
    expect(mocks.product.mock.calls[0][0].boxes).toHaveLength(9);
    expect(result.diagnostics.retrieval?.regionsSelected).toBe(9);
    expect(result.diagnostics.decisionInputMode).toBe("text");
    expect(mocks.decision).toHaveBeenCalledOnce();
  });

  it("retains text candidates even when their reference images are missing", async () => {
    mocks.logos.mockResolvedValue(
      ["first", "lower"].map((id) => ({ id, notes: "Catalog description", images: [] })),
    );
    await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo"],
      boxes: { logo: [box(0)] },
      imageMode: false,
    });
    expect(mocks.decision.mock.calls[0][0].candidates).toHaveLength(2);
    expect(mocks.fetchImage).not.toHaveBeenCalled();
  });

  it("accepts a lower retrieval rank with LLM confidence and omits crops/boxes from its input", async () => {
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo"],
      boxes: { logo: [box(0)] },
      fileName: "中文名称.jpg",
      folderPath: "/catalog",
    });
    expect(result.brand?.matches?.map((match) => match.assetLogoId)).toEqual(["lower"]);
    expect(result.brand?.bestMatch?.confidence).toBe(91);
    expect(result.brand?.bestMatch?.similarity).toBe(0.6);
    expect(mocks.decision).toHaveBeenCalledOnce();
    const request = mocks.decision.mock.calls[0][0];
    expect(request).toMatchObject({
      sourceImage: "whole-source",
      fileName: "中文名称.jpg",
      folderPath: "/catalog",
    });
    expect(
      request.candidates.map((candidate: FeatureDecisionCandidate) => candidate.referenceImage),
    ).toEqual(["prepared-reference-first", "prepared-reference-lower"]);
    expect(JSON.stringify(request.candidates)).not.toContain("xMin");
    expect(JSON.stringify(request.candidates)).not.toContain("internal-crop");
    expect(mocks.logos.mock.calls.find(call => call[0].select.images)?.[0].select.images.orderBy).toEqual([
      { sort: "asc" },
      { createdAt: "asc" },
      { id: "asc" },
    ]);
  });

  it.each(["failed", "completed"])(
    "does not resurrect retrieval winners after a %s empty decision",
    async (status) => {
      mocks.decision.mockResolvedValue({
        ocr: { status: "empty", segments: [] },
        decision: {
          status,
          result: status === "completed" ? { outcome: "no_match", matches: [] } : undefined,
        },
      });
      const result = await classifyAssetFeatures({
        teamId: 1,
        imageInput,
        enabledTypes: ["logo"],
        boxes: { logo: [box(0)] },
      });
      expect(result.brand).toMatchObject({
        matches: [],
        topMatches: [],
        bestMatch: null,
        noConfidentMatch: true,
      });
    },
  );

  it("keeps incomplete reference retrieval unassessed instead of accepting partial results", async () => {
    mocks.fetchImage.mockRejectedValueOnce(new Error("missing reference"));
    mocks.decision.mockResolvedValue({
      ocr: { status: "empty", segments: [] },
      decision: {
        status: "completed",
        result: {
          outcome: "matched",
          matches: [{ ...decisionMatch("lower"), evidence: ["filename"] }],
        },
      },
    });
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo"],
      boxes: { logo: [box(0)] },
    });
    expect(mocks.decision.mock.calls[0][0].candidates).toHaveLength(1);
    expect(result.diagnostics.retrieval?.unassessedCandidates).toEqual([
      { candidateId: "logo:first", reason: "missing reference" },
    ]);
    expect(result.brand?.matches).toEqual([]);
  });

  it("retrieves every distinct region independently across feature types", async () => {
    mocks.ip.mockResolvedValue({
      topMatches: [],
      bestMatch: null,
      noConfidentMatch: true,
      winningDetectionIndex: null,
    });
    mocks.product.mockResolvedValue({
      topMatches: [],
      matches: [],
      bestMatch: null,
      rawDetections: [],
      detections: [],
      noConfidentMatch: true,
      winningDetectionIndex: null,
    });
    const boxes = Array.from({ length: 8 }, (_, i) => box(i));
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo", "product", "ip"],
      boxes: { logo: boxes, product: boxes, ip: boxes },
    });
    const count =
      mocks.logo.mock.calls[0][0].crops.length +
      mocks.ip.mock.calls[0][0].crops.length +
      mocks.product.mock.calls[0][0].boxes.length;
    expect(count).toBe(24);
    expect(result.diagnostics.retrieval?.regionsOmitted).toBe(0);
    expect(mocks.decision).toHaveBeenCalledOnce();
  });

  it("withholds rejected exact identity tags while preserving generic and accepted shared tags", async () => {
    mocks.logos.mockResolvedValue([
      {
        id: "first",
        notes: "",
        images: [{ objectKey: "reference-first" }],
        tags: [
          { assetTagId: 1, tagPath: ["first"] },
          { assetTagId: 2, tagPath: ["Generic brand"] },
          { assetTagId: 3, tagPath: ["first"] },
        ],
      },
      {
        id: "lower",
        notes: "",
        images: [{ objectKey: "reference-lower" }],
        tags: [{ assetTagId: 3, tagPath: ["first"] }],
      },
    ]);
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo"],
      boxes: { logo: [box(0)] },
    });
    expect(result.unacceptedIdentityTagIds).toEqual([1]);
  });

  it("retains candidate diagnostics and marks missing references unassessed after metadata failure", async () => {
    mocks.logos.mockRejectedValue(new Error("catalog unavailable"));
    mocks.decision.mockResolvedValue({
      ocr: { status: "empty", segments: [] },
      decision: { status: "skipped" },
    });
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo"],
      boxes: { logo: [box(0)] },
    });
    expect(result.diagnostics.retrieval?.errors).toEqual([
      "logo reference metadata: catalog unavailable",
    ]);
    expect(result.diagnostics.retrieval?.unassessedCandidates).toHaveLength(2);
    expect(result.brand).toMatchObject({ matches: [], bestMatch: null });
  });

  it("does not allow general tagging to bypass an LLM confidence threshold", async () => {
    const belowThreshold = (await getFeatureThresholds(1)).brand - 1;
    mocks.logos.mockResolvedValue(
      ["first", "lower"].map((id, index) => ({
        id,
        notes: "",
        images: [{ objectKey: `reference-${id}` }],
        tags: [{ assetTagId: index + 1, tagPath: [id] }],
      })),
    );
    mocks.decision.mockResolvedValue({
      ocr: { status: "empty", segments: [] },
      decision: {
        status: "completed",
        result: { outcome: "matched", matches: [decisionMatch("lower", belowThreshold)] },
      },
    });
    const result = await classifyAssetFeatures({
      teamId: 1,
      imageInput,
      enabledTypes: ["logo"],
      boxes: { logo: [box(0)] },
    });
    expect(result.brand?.topMatches[0].confidence).toBe(belowThreshold);
    expect(result.brand?.matches).toEqual([]);
    expect(result.unacceptedIdentityTagIds).toEqual([1, 2]);
  });
});


describe("folder configured logo recall", () => {
  it("adds an exact folder alias missed by the vector top results and accepts path evidence", async () => {
    mocks.logos.mockResolvedValue([{ id: "snow", name: "雪花秀/SULWHASOO LOGO(1)", logoTypeId: null,
      logoType: { name: "主Logo" }, notes: "素材画面和文件夹名称包含SULWHASOO的都需要打出该特征",
      images: [{ objectKey: "snow-ref" }], tags: [] }]);
    mocks.decision.mockResolvedValue({ ocr: { status: "empty", segments: [] }, decision: {
      status: "completed", result: { outcome: "matched", matches: [{ ...decisionMatch("snow", 94), evidence: ["path"] }] },
    } });
    const result = await classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["logo"],
      imageMode: false, folderPath: "amore/雪花秀-琉光系列/成分&质地", boxes: { logo: [box(0)] } });
    const candidate = mocks.decision.mock.calls[0][0].candidates.find((c: FeatureDecisionCandidate) => c.classId === "snow");
    expect(candidate).toMatchObject({ similarity: 0, regionIds: [], folderMatch: { alias: "雪花秀" } });
    expect(result.brand?.matches?.map(m => m.assetLogoId)).toEqual(["snow"]);
    expect(result.diagnostics.folderMatchedLogoIds).toEqual(["snow"]);
  });
  it("does not add metadata-only logos without an explicit folder rule", async () => {
    mocks.logos.mockResolvedValue([{ id: "snow", name: "雪花秀/SULWHASOO LOGO(1)", notes: "可见的主Logo", images: [] }]);
    await classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["logo"], imageMode: false,
      folderPath: "雪花秀", boxes: { logo: [box(0)] } });
    expect(mocks.decision.mock.calls[0][0].candidates.some((c: FeatureDecisionCandidate) => c.classId === "snow")).toBe(false);
  });
});

describe("OCR logo recall", () => {
  it("recalls a missing logo from literal OCR without claiming a vector hit", async () => {
    mocks.ocr.mockResolvedValue({ status: "completed", source: "musedam", segments: ["Sulwhasoo"] });
    mocks.logos.mockResolvedValue([{ id: "snow", name: "雪花秀/SULWHASOO LOGO(1)", notes: "", logoTypeId: null, logoTypeName: "Logo", images: [{ objectKey: "snow-ref" }] }]);
    mocks.decision.mockResolvedValue({ ocr: { status: "completed", segments: ["Sulwhasoo"] }, decision: { status: "completed", result: { outcome: "matched", matches: [{ ...decisionMatch("snow", 94), evidence: ["ocr"] }] } } });
    const result = await classifyAssetFeatures({ teamId: 1, imageInput, imageMode: false, enabledTypes: ["logo"], boxes: { logo: [box(0)] }, ocrSegments: ["Sulwhasoo"] });
    expect(result.brand?.matches?.map(m => m.assetLogoId)).toEqual(["snow"]);
    expect(result.diagnostics.ocrMatchedLogoIds).toEqual(["snow"]);
    expect(mocks.decision.mock.calls[0][0]).toMatchObject({ ocr: { segments: ["Sulwhasoo"] } });
    expect(mocks.decision.mock.calls[0][0].candidates.find((c: FeatureDecisionCandidate) => c.classId === "snow")).toMatchObject({ similarity: 0, regionIds: [], ocrMatch: { alias: "SULWHASOO" } });
    expect(mocks.ocr).toHaveBeenCalledOnce();
  });
});

it.each([false, true])("adds a metadata-only emulsion to decision competition (image mode %s) without accepting it from recall", async imageMode => {
  const old = { assetProductId: "set", productName: "雪花秀人参水乳套装", productTypeId: null,
    productTypeName: "商品", description: "多瓶组合", generalCategory: "cosmetics",
    confidence: 90, similarity: 0.9, imageSimilarity: 0.9, descriptionSimilarity: 0,
    detectionIndex: 0, detectionIndices: [0], recommendedTags: [] };
  mocks.product.mockResolvedValue({ topMatches: [old], matches: [old], bestMatch: old,
    rawDetections: [box(0)], detections: [{ detectionIndex: 0, sourceDetectionIndices: [0],
      box: box(0), topMatches: [old], bestMatch: old, noConfidentMatch: false }],
    noConfidentMatch: false, winningDetectionIndex: 0 });
  const emulsion = { id: "emulsion", name: "雪花秀滋盈琉光润颜乳(1)", notes: "琉光乳",
    productTypeId: null, productTypeName: "商品", description: "", generalCategory: "cosmetics", tags: [],
    images: [{ objectKey: "emulsion-reference" }] };
  mocks.products.mockImplementation(async query => query.where.id
    ? [emulsion, { ...emulsion, id: "set", name: old.productName, images: [{ objectKey: "set-reference" }] }]
    : [emulsion]);
  mocks.decision.mockResolvedValue({ ocr: { status: "completed", segments: ["Whasoo"] },
    decision: { status: "completed", result: { outcome: "matched", matches: [{
      candidateId: "product:emulsion", confidence: 95, reason: "琉光系列乳液与参考匹配",
      evidence: ["path", "visual"], conflicts: [], specificityLimit: null,
    }] } } });
  const result = await classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["product"],
    boxes: { product: [box(0)] }, imageMode,
    fileName: "Essential Revitalizing Emulsion EX_model 05", folderPath: "雪花秀-琉光系列/美图" });
  const candidate = mocks.decision.mock.calls[0][0].candidates.find((c: FeatureDecisionCandidate) => c.classId === "emulsion");
  expect(candidate).toMatchObject({ similarity: 0, regionIds: [], regionEvidence: [], retrievedRegions: 0,
    metadataMatches: [{ source: "path", terms: ["雪花秀", "琉光"] }] });
  expect(candidate.referenceImage).toBe(imageMode ? "prepared-emulsion-reference" : undefined);
  expect(result.product?.matches.map(m => m.assetProductId)).toEqual(["emulsion"]);
  expect(result.product?.matches[0].confidence).toBe(95);
  expect(mocks.products).toHaveBeenCalledWith(expect.objectContaining({
    where: { teamId: 1, enabled: true, status: "completed" },
    select: expect.objectContaining({ tags: expect.objectContaining({ where: { assetTag: { teamId: 1, deletedAt: null } } }) }),
  }));
  mocks.decision.mockResolvedValue({ ocr: { status: "empty", segments: [] }, decision: {
    status: "completed", result: { outcome: "no_match", matches: [] } } });
  const rejected = await classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["product"],
    boxes: { product: [box(0)] }, imageMode, folderPath: "雪花秀-琉光系列/美图" });
  expect(rejected.product?.matches).toEqual([]);
});

it("preserves independently completed OCR when Jina retrieval is unavailable", async () => {
  const onOcr = vi.fn();
  mocks.ocr.mockResolvedValue({ status: "completed", segments: ["Brand name"], source: "musedam" });
  mocks.logo.mockImplementation(async () => {
    // OCR should run even while retrieval is still pending.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(onOcr).toHaveBeenCalledWith(expect.objectContaining({ segments: ["Brand name"] }));
    throw new Error("JINA_UNAVAILABLE: upstream timeout");
  });
  const result = await classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["logo"], boxes: { logo: [box(0)] }, imageMode: false, onOcr });
  expect(result.brand).toBeNull();
  expect(result.diagnostics.ocr.segments).toEqual(["Brand name"]);
  expect(result.diagnostics.decision.status).toBe("failed");
  expect(mocks.decision).not.toHaveBeenCalled();
});
it("cancels slow OCR independently while retaining usable feature candidates", async () => {
  vi.useFakeTimers();
  try {
    mocks.ocr.mockImplementation(() => queueSleep(100_000));
    const task = classifyAssetFeatures({ teamId: 1, imageInput, enabledTypes: ["logo"], boxes: { logo: [box(0)] }, imageMode: false });
    await vi.advanceTimersByTimeAsync(45_001);
    await task;
    expect(mocks.decision).toHaveBeenCalledWith(expect.objectContaining({
      ocr: expect.objectContaining({ status: "failed" }),
      candidates: expect.arrayContaining([expect.objectContaining({ candidateId: "logo:first" })]),
    }));
  } finally { vi.useRealTimers(); }
});


it("falls back from missing image references using the same retrieval, OCR and complete candidate set", async () => {
  mocks.fetchImage.mockRejectedValue(Error("storage unavailable"));
  mocks.decision.mockImplementation(async args => ({
    mode: "llm", decisionInputMode: args.imageMode ? "image" : "text", ocr: args.ocr,
    decision: { status: "completed", result: { outcome: "matched", matches: [decisionMatch("lower", 90)] } },
  }));
  const result = await classifyAssetFeatures({
    teamId: 1, imageInput, enabledTypes: ["logo"], imageMode: true, allowTextFallback: true,
    boxes: { logo: [box(0)] },
  });
  expect(result.diagnostics.imageFallback?.used).toBe(true);
  expect(result.diagnostics.decisionInputMode).toBe("text");
  expect(result.diagnostics.retrieval?.unassessedCandidates).toEqual([]);
  expect(result.brand?.matches?.map(match => match.assetLogoId)).toEqual(["lower"]);
  expect(mocks.logo).toHaveBeenCalledOnce();
  expect(mocks.ocr).toHaveBeenCalledOnce();
  expect(mocks.decision).toHaveBeenCalledOnce();
  expect(mocks.decision.mock.calls[0][0].candidates.map((item: FeatureDecisionCandidate) => item.candidateId)).toEqual(["logo:first", "logo:lower"]);
});

it("keeps a completed frame when a different video frame exhausts the retrieval deadline", async () => {
  mocks.detectLogo.mockResolvedValue({ detections: [box(0)] });
  mocks.logo.mockResolvedValueOnce({ topMatches: [logo("first")], bestMatch: logo("first"), noConfidentMatch: false })
    .mockImplementationOnce(async () => queueSleep(60_000));
  mocks.ocr.mockResolvedValue({ status: "completed", segments: ["first"] });
  mocks.logos.mockResolvedValue([{ id: "first", name: "first", notes: "", images: [] }]);
  mocks.decision.mockResolvedValue({ ocr: { status: "completed", segments: ["first"] },
    decision: { status: "completed", result: { outcome: "matched", matches: [
      { ...decisionMatch("first"), evidence: ["ocr"] },
    ] } } });
  const result = await classifyAssetFeatures({
    teamId: 1,
    enabledTypes: ["logo"],
    imageMode: false,
    video: {
      frames: [{ imageInput, timestamp: 0 }, { imageInput, timestamp: 8 }],
      sourceImage: "", sheetColumns: 0, frameLoadFailures: 0,
      signal: new AbortController().signal,
      retrievalDeadlineAt: Date.now() + 150,
    },
  });
  expect(result.diagnostics.video).toMatchObject({ framesRetrieved: 1, frameTimestamps: [0, 8] });
  expect(result.brand?.matches?.map(({ assetLogoId }) => assetLogoId)).toEqual(["first"]);
});

it.each([
  { scenario: "a supplemental hit", visualFrameIndex: 2, hit: true, timeLeftMs: 60_000, calls: 2, matched: true },
  { scenario: "a supplemental miss", visualFrameIndex: 2, hit: false, timeLeftMs: 60_000, calls: 2, matched: false },
  { scenario: "an already searched frame", visualFrameIndex: 1, hit: true, timeLeftMs: 60_000, calls: 1, matched: true },
  { scenario: "an exhausted budget", visualFrameIndex: 2, hit: true, timeLeftMs: 0, calls: 1, matched: false },
])("validates the image decision with $scenario", async ({ visualFrameIndex, hit, timeLeftMs, calls, matched }) => {
  const firstFrame = { imageInput: { ...imageInput, sourceImage: undefined }, timestamp: 0 };
  const citedFrame = { imageInput: { ...imageInput, sourceImage: undefined }, timestamp: 6.2 };
  const productName = "兰芝致美紧颜焕彩三重凝萃精华水";
  const product = {
    assetProductId: "product-first", productName, productTypeId: null, productTypeName: "Products",
    description: "", generalCategory: "", confidence: 95, similarity: 0.83, imageSimilarity: 0.83,
    descriptionSimilarity: 0, detectionIndex: 0, detectionIndices: [], recommendedTags: [],
  };
  const productResult = (matches: typeof product[]) => ({
    matches, topMatches: matches, bestMatch: matches[0] ?? null, noConfidentMatch: !matches.length,
    winningDetectionIndex: matches.length ? 0 : null, rawDetections: [],
    detections: [{ detectionIndex: 0, sourceDetectionIndices: [],
      box: box(0), topMatches: matches, bestMatch: matches[0] ?? null, noConfidentMatch: !matches.length }],
  });
  mocks.products.mockResolvedValue([{
    id: product.assetProductId, name: productName, notes: "", images: [{ objectKey: "reference-product" }], tags: [],
  }]);
  mocks.product.mockResolvedValueOnce(productResult([product])).mockResolvedValueOnce(productResult(hit ? [product] : []));
  mocks.logo.mockResolvedValueOnce({ topMatches: [logo("first")], bestMatch: logo("first") })
    .mockResolvedValueOnce({ topMatches: [logo(hit ? "first" : "different-identity")] });
  mocks.decision.mockResolvedValue({
    decision: {
      status: "completed", result: { outcome: "matched", matches: [
        { ...decisionMatch("first"), visualFrameIndex },
        { ...decisionMatch("first"), candidateId: "product:product-first", visualFrameIndex },
      ] },
    },
  });
  const result = await classifyAssetFeatures({
    teamId: 1, enabledTypes: ["logo", "product"], imageMode: true, fileName: "官方_致美水乳_心连心",
    video: {
      frames: [firstFrame, citedFrame], retrievalFrames: [firstFrame], sourceImage: "video-sheet",
      sheetColumns: 2, frameLoadFailures: 0, signal: new AbortController().signal,
      featureDeadlineAt: Date.now() + timeLeftMs,
    },
  });
  const identities = ["logo:first", "product:product-first"];
  expect(result.diagnostics.decisionInputMode).toBe("image");
  expect(mocks.decision).toHaveBeenCalledTimes(1);
  expect(mocks.logo).toHaveBeenCalledTimes(calls);
  expect(mocks.product).toHaveBeenCalledTimes(calls);
  expect(result.diagnostics.decision.result?.matches.map(match => match.candidateId)).toEqual(matched ? identities : []);
  expect(result.brand?.matches?.map(match => match.assetLogoId) ?? []).toEqual(matched ? ["first"] : []);
  expect(result.product?.matches.map(match => match.assetProductId) ?? []).toEqual(matched ? ["product-first"] : []);
  expect(result.diagnostics.video?.evidenceRechecks).toEqual(visualFrameIndex === 1 ? undefined : [
    { timestamp: citedFrame.timestamp, confirmedCandidateIds: matched ? identities : [] },
  ]);
});

it("uses a full frame for recall after a slow detector while still requiring decision evidence", async () => {
  vi.useFakeTimers();
  try {
    mocks.detectLogo.mockImplementation(async () => queueSleep(250_000));
    mocks.ocr.mockResolvedValue({ status: "completed", segments: ["first"] });
    mocks.logos.mockResolvedValueOnce([{ id: "first", name: "first", notes: "" }]);
    mocks.decision.mockResolvedValue({
      decision: { status: "completed", result: { outcome: "matched", matches: [
        { ...decisionMatch("first"), evidence: ["ocr"] },
        decisionMatch("lower"),
      ] } },
    });
    const frame = { imageInput, timestamp: 8 };
    const task = classifyAssetFeatures({
      teamId: 1, enabledTypes: ["logo"], imageMode: false,
      video: {
        frames: [{ imageInput, timestamp: 0 }, frame], retrievalFrames: [frame],
        sourceImage: "", sheetColumns: 0, frameLoadFailures: 0,
        signal: new AbortController().signal, retrievalDeadlineAt: Date.now() + 260_000,
      },
    });
    await vi.advanceTimersByTimeAsync(45_001);
    const result = await task;
    expect(result.diagnostics.video).toMatchObject({
      frameTimestamps: [0, 8], retrievalFrameTimestamps: [8], framesRetrieved: 1,
      detectorFallbacks: [{ timestamp: 8, type: "logo", reason: "timeout" }],
      candidatesSentToDecision: expect.arrayContaining(["logo:first", "logo:lower"]),
      rejectedByVideoEvidence: ["logo:lower"],
    });
    expect(result.brand?.matches?.map(({ assetLogoId }) => assetLogoId)).toEqual(["first"]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["local_frame", "detector_error"] as const)("recalls from the whole video frame after %s", async reason => {
  mocks.detectLogo.mockRejectedValue(new Error("Detector unavailable"));
  mocks.ocr.mockResolvedValue({ status: "completed", segments: ["first"] });
  mocks.logos.mockResolvedValue([{ id: "first", name: "first", notes: "", images: [] }]);
  mocks.decision.mockResolvedValue({
    decision: { status: "completed", result: { outcome: "matched", matches: [
      { ...decisionMatch("first"), evidence: ["ocr"] },
    ] } },
  });
  const result = await classifyAssetFeatures({
    teamId: 1, enabledTypes: ["logo"], imageMode: false,
    video: {
      frames: [{ imageInput: { ...imageInput, sourceImage: reason === "local_frame" ? undefined : imageInput.sourceImage }, timestamp: 8 }],
      sourceImage: "", sheetColumns: 0, frameLoadFailures: 0,
      signal: new AbortController().signal, retrievalDeadlineAt: Date.now() + 10_000,
    },
  });
  expect(mocks.detectLogo).toHaveBeenCalledTimes(reason === "local_frame" ? 0 : 1);
  expect(result.diagnostics.video?.detectorFallbacks).toEqual([{ timestamp: 8, type: "logo", reason }]);
  expect(result.diagnostics.retrieval?.errors).toEqual([]);
  expect(result.brand?.matches?.map(({ assetLogoId }) => assetLogoId)).toEqual(["first"]);
});
