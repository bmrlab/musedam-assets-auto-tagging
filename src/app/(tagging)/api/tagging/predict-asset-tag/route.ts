import { isTeamTaggingSuspended } from "@/lib/tagging/team-suspension";
import { hasEnabledTaggingOutput } from "@/musedam/metadata";
import {
  buildAllowedFolderIdSet,
  buildSelectedFolderIdSet,
  isAssetInApplicationScope,
} from "@/app/(tagging)/application-scope";
import { enqueueTaggingTask } from "@/app/(tagging)/queue";
import { CANCELLED_TASK_ERROR_CODE } from "@/app/(tagging)/queue-config";
import { getTaggingSettings } from "@/app/(tagging)/tagging/settings/lib";
import { toFeatureClassificationFlags } from "@/lib/feature-library";
import { getFeatureLibraryFeaturesFromRequest } from "@/lib/feature-library-server";
import { idToSlug } from "@/lib/slug";
import { getAssetFeatureImageMode, getTaggingCreditCost } from "@/lib/tagging-credit";
import {
  apiFeatureToggleRequestSchema,
  apiRecognitionAccuracySchema,
  getExplicitFeatureValuesFromApiRequest,
} from "@/lib/tagging-api-options";
import { assertTeamTaggingAuthorization } from "@/musedam/apiKey";
import { syncSingleAssetFromMuseDAM } from "@/musedam/assets";
import { MuseDAMID } from "@/musedam/types";
import { AssetObject, TaggingQueueItemExtra, TaggingQueueItemResult } from "@/prisma/client";
import prisma from "@/prisma/prisma";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const requestSchema = apiFeatureToggleRequestSchema.extend({
  teamId: z.coerce.bigint().positive(),
  assetId: z.coerce.bigint().positive(),
  matchingSources: z
    .object({
      basicInfo: z.boolean(),
      materializedPath: z.boolean(),
      contentAnalysis: z.boolean(),
      tagKeywords: z.boolean(),
    })
    .optional()
    .default({
      basicInfo: true,
      materializedPath: true,
      contentAnalysis: true,
      tagKeywords: true,
    }),
  triggerType: z.enum(["default", "manual", "scheduled"]).optional().default("default"),
  recognitionAccuracy: apiRecognitionAccuracySchema.optional().default("balanced"),
  // 移动前所在的全部文件夹及其祖先；空数组表示移动前不在任何文件夹。不传时行为不变。
  previousFolderIds: z.array(z.coerce.bigint().nonnegative()).optional(),
});

export async function POST(request: NextRequest) {
  try {
    // 解析请求体
    const body = await request.json();
    // console.log("request body = ", JSON.stringify(body, null, 2));
    const {
      teamId: musedamTeamId,
      assetId: musedamAssetId,
      matchingSources,
      recognitionAccuracy,
      triggerType,
      previousFolderIds,
      featureLibrary,
      featureToggle,
      featureBrand,
      featureProduct,
      featurePerson,
      featureIp,
    } = requestSchema.parse(body);
    const featureLibraryFeatures = getFeatureLibraryFeaturesFromRequest(
      request,
      getExplicitFeatureValuesFromApiRequest({
        featureLibrary,
        featureToggle,
        featureBrand,
        featureProduct,
        featurePerson,
        featureIp,
      }),
    );
    const featureClassify = featureLibraryFeatures.featureLibrary;
    const featureClassifications = toFeatureClassificationFlags(featureLibraryFeatures);

    // 根据 teamId 构造 team slug 并查询 team
    const teamSlug = idToSlug("team", new MuseDAMID(musedamTeamId));
    const team = await prisma.team.findUnique({
      where: { slug: teamSlug },
    });

    // 团队不存在
    if (!team) {
      return NextResponse.json({ success: false, error: "Team not found" }, { status: 404 });
    }

    if (await isTeamTaggingSuspended(team.id)) {
      return NextResponse.json({
        success: true,
        data: {
          message: "Tagging is suspended for this team",
          queueItemId: null,
          status: null,
        },
      });
    }

    try {
      await assertTeamTaggingAuthorization(team);
    } catch (error) {
      console.error("MuseDAM tagging authorization failed:", error);
      return NextResponse.json(
        { success: false, error: "MuseDAM authorization failed; tagging task was not started" },
        { status: 502 },
      );
    }

    const settings = await getTaggingSettings(team.id);

    // The upstream timing-tag endpoint sends individual scheduled callbacks too.
    // Reject callbacks already in flight after scheduled tagging was switched off.
    if (triggerType === "scheduled" && !settings.triggerTiming.scheduledTagging) {
      return NextResponse.json({
        success: true,
        data: {
          message: "Scheduled tagging is not enabled",
          queueItemId: null,
          status: null,
        },
      });
    }

    // 未开启自动打标；且发起的是自动打标任务；不进入队列
    if (!await hasEnabledTaggingOutput(team, settings)) {
      return NextResponse.json({
        success: true,
        data: {
          message: "Auto tagging is not enabled",
          queueItemId: null,
          creditCost: 0,
          status: null,
        },
      });
    }

    if (!settings.triggerTiming.autoRealtimeTagging && triggerType === "default") {
      return NextResponse.json({
        success: true,
        data: {
          message: "Tagging auto realtime is not enabled",
          queueItemId: null,
          creditCost: 0,
          status: null,
        },
      });
    }

    // 1. 从 MuseDAM 同步素材到本地数据库
    let assetObject: AssetObject;
    let musedamAsset: { parentIds: MuseDAMID[] };
    try {
      ({ assetObject, musedamAsset } = await syncSingleAssetFromMuseDAM({
        musedamAssetId: new MuseDAMID(musedamAssetId),
        team,
      }));
    } catch (error) {
      console.error("Failed to sync asset from MuseDAM:", error);
      return NextResponse.json(
        {
          success: false,
          error: `Failed to sync asset ${musedamAssetId}: ${error instanceof Error ? error.message : "Unknown error"}`,
        },
        { status: 400 },
      );
    }

    // 应用范围：选中目录 + 子目录，与批量接口共用同一口径
    const allowedFolderIds = await buildAllowedFolderIdSet({
      team,
      applicationScope: settings.applicationScope,
    });
    if (!isAssetInApplicationScope(musedamAsset.parentIds, allowedFolderIds)) {
      return NextResponse.json(
        {
          success: true,
          data: {
            message: `Asset ${musedamAssetId} is not in the selected folders`,
            queueItemId: null,
            creditCost: 0,
            status: null,
          },
        },
        { status: 202 },
      );
    }

    // 移动前已在范围内的素材不重置、不补打，避免整夹移动/排序清掉已有审核结果。
    if (
      triggerType === "default" &&
      previousFolderIds &&
      isAssetInApplicationScope(
        previousFolderIds.map(String),
        buildSelectedFolderIdSet(settings.applicationScope),
      )
    ) {
      return NextResponse.json(
        {
          success: true,
          data: {
            message: `Asset ${musedamAssetId} was already in the selected folders before moving`,
            queueItemId: null,
            creditCost: 0,
            status: null,
          },
        },
        { status: 202 },
      );
    }

    // 同一素材的 default 任务只入队一次：调用方按 queueItemId 扣点，重复请求返回 null 不扣点。
    // 必须在 enqueue 之前判断，否则刚创建的任务会被当成「已存在」并错误返回 null。
    //
    // 上游可能对同一素材发起两次 default 打标（智能解析完成前一次、完成后一次），我们只应该
    // 扣一次点，但要以“最新一次”的素材数据为准：
    // - 已存在的任务还是 pending：不用管，worker claim 时读的是数据库里的实时快照，不是入队时的快照。
    // - 已存在的任务正在 processing：worker 已经拿着旧快照在跑，标记 rerunRequested 让它跑完后再跑一轮。
    // - 已存在的任务是 completed/failed：说明上一轮已经跑完/跑失败，直接把这条任务重置回
    //   pending 让它用这次最新同步的数据重新跑一次，不新建队列项、不返回新的 queueItemId，
    //   避免重复扣点；同时清掉上一轮生成的审核项，防止同一批标签在审核列表里出现重复行。
    if (triggerType === "default") {
      const existingDefaultQueueItem = await prisma.taggingQueueItem.findFirst({
        where: {
          teamId: team.id,
          assetObjectId: assetObject.id,
          taskType: "default",
        },
        orderBy: { createdAt: "desc" },
      });

      if (existingDefaultQueueItem) {
        // 已取消的任务不能被上游重复回调自动复活；后续如需重跑，应由用户明确操作。
        const existingResult = existingDefaultQueueItem.result as TaggingQueueItemResult | null;
        if (
          existingDefaultQueueItem.status === "failed" &&
          existingResult?.error === CANCELLED_TASK_ERROR_CODE
        ) {
          return NextResponse.json({
            success: true,
            data: {
              message: "Default tagging task was cancelled by user",
              queueItemId: null,
              creditCost: 0,
              status: null,
            },
          });
        }

        if (
          existingDefaultQueueItem.status === "completed" ||
          existingDefaultQueueItem.status === "failed"
        ) {
          await prisma.$transaction([
            prisma.taggingAuditItem.deleteMany({
              where: { queueItemId: existingDefaultQueueItem.id },
            }),
            prisma.taggingQueueItem.update({
              where: { id: existingDefaultQueueItem.id },
              data: {
                status: "pending",
                startsAt: null,
                endsAt: null,
                result: {},
                extra: {
                  featureImageMode: (existingDefaultQueueItem.extra as TaggingQueueItemExtra | null)?.featureImageMode,
                  creditCost: (existingDefaultQueueItem.extra as TaggingQueueItemExtra | null)?.creditCost,
                  creditPricingVersion: (existingDefaultQueueItem.extra as TaggingQueueItemExtra | null)?.creditPricingVersion,
                  creditFrameCount: (existingDefaultQueueItem.extra as TaggingQueueItemExtra | null)?.creditFrameCount,
                  creditDurationMs: (existingDefaultQueueItem.extra as TaggingQueueItemExtra | null)?.creditDurationMs,
                  matchingSources,
                  recognitionAccuracy,
                  featureClassify,
                  featureBrand: featureClassifications.brand,
                  featureProduct: featureClassifications.product,
                  featurePerson: featureClassifications.person,
                  featureIp: featureClassifications.ip,
                } satisfies TaggingQueueItemExtra,
              },
            }),
          ]);

          return NextResponse.json({
            success: true,
            data: {
              message: "Default tagging task re-queued with latest asset data",
              queueItemId: null,
              creditCost: 0,
              status: null,
            },
          });
        }

        // 已存在的任务正在 processing：worker 很可能已经拿着「智能解析完成前」的旧快照在跑，
        // 这次刚同步下来的新内容会被丢掉。打个 rerunRequested 标记，让 worker 跑完后用新数据再跑一轮。
        // pending 的任务不用管：worker claim 时读的是实时快照。
        if (existingDefaultQueueItem.status === "processing") {
          const existingExtra = (existingDefaultQueueItem.extra ?? {}) as TaggingQueueItemExtra;
          await prisma.taggingQueueItem.update({
            where: { id: existingDefaultQueueItem.id },
            data: {
              extra: {
                ...existingExtra,
                rerunRequested: true,
                matchingSources,
                recognitionAccuracy,
                featureClassify,
                featureBrand: featureClassifications.brand,
                featureProduct: featureClassifications.product,
                featurePerson: featureClassifications.person,
                featureIp: featureClassifications.ip,
              } satisfies TaggingQueueItemExtra,
            },
          });

          return NextResponse.json({
            success: true,
            data: {
              message: "Default tagging task is processing; rerun requested with latest asset data",
              queueItemId: null,
              creditCost: 0,
              status: null,
            },
          });
        }

        return NextResponse.json({
          success: true,
          data: {
            message: "Default tagging task already exists for asset",
            queueItemId: null,
            creditCost: 0,
            status: null,
          },
        });
      }
    }

    // 2. 发起 AI 打标任务
    try {
      const featureImageMode = getAssetFeatureImageMode(settings, assetObject);
      const taggingQueueItem = await enqueueTaggingTask({
        assetObject,
        matchingSources,
        recognitionAccuracy,
        featureClassify,
        featureClassifications,
        taskType: triggerType,
        featureImageMode,
      });

      return NextResponse.json({
        success: true,
        data: {
          message: "Asset tagging task enqueued successfully",
          queueItemId: taggingQueueItem.id,
          creditCost: (taggingQueueItem.extra as TaggingQueueItemExtra | null)?.creditCost ?? getTaggingCreditCost(featureImageMode, assetObject),
          status: taggingQueueItem.status,
        },
      });
    } catch (error) {
      console.error("Failed to enqueue tagging task:", error);
      return NextResponse.json(
        {
          success: false,
          error: `Failed to start tagging task: ${error instanceof Error ? error.message : "Unknown error"}`,
        },
        { status: 500 },
      );
    }
  } catch (error) {
    console.error("API request failed:", error);

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid request format",
          details: error.issues,
        },
        { status: 400 },
      );
    }

    return NextResponse.json(
      {
        success: false,
        error: "Internal server error",
      },
      { status: 500 },
    );
  }
}
