# MuseDAM 自动打标：本地启动与开发

本文件用于进入本地开发。命令默认在本文件所在目录执行；核对日期：2026-11-05。已对照目标主分支源码、配置和脚本静态核对，未实际启动服务。

## 环境与配置

- Node.js >=22，pnpm 9.12.3（engines 明确要求 <10），具体版本以 package.json/锁文件为准。
- PostgreSQL：README 基线 15；先创建本项目独立开发库与 shadow 库。自动打标还需按当前 schema/迁移核对 pgvector。
- 根 .env.example 是配置模板。准备 DATABASE_URL、SHADOW_DATABASE_URL、AUTH_SECRET 和当前功能依赖。
- 翻译使用 `TRANSLATION_SERVICE_MODEL`，直接调用 `OPENAI_BASE_URL/chat/completions` 并使用 `OPENAI_API_KEY`。
- 商品、Logo、IP 分类开发页和检测调试页默认使用异步检测；仅当 `DETECTION_DEBUG_SYNC=true` 时使用同步检测。
- 自动打标需要模型/embedding 配置、对象存储及 MuseDAM 凭据。需要独立队列消费者时另开终端执行 `pnpm queue-processor`；同时核对 EMBEDDED_QUEUE_SCHEDULER 和 README，避免重复启动调度器。
- 商品、Logo、IP 默认使用新增 LLM 决策：配置 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`FEATURE_DECISION_MODEL` 和 `OCR_MODEL`（未设置 OCR 模型时禁用 OCR）。二者直接调用同一网关，不经过 `LLM_PROVIDER` 路由；决策模式、5 分钟调用超时和输出 token 上限统一在 `src/lib/feature-decision/config.ts` 定义；修改模式常量为 `"legacy"` 可切回旧算法。目前记录 token 用量，费用保留为 `null`。开发分类页的「图像模式」默认关闭，关闭时仍运行 OCR/LLM 决策，仅决策请求改为纯文本；页面支持两种输入模式的结果与 token 对比。真实打标队列（含 `tagging/review` 与 `tagging/test` 产生的任务）按团队 `TeamConfig` 的 `featureImageMode` 设置发送图像证据，默认关闭；设置页可按团队开启，不再使用 `DECISION_LLM_IMAGE_USE` 控制真实队列。决策应返回合理的低置信度预测或多个可能选项，不再输出 `ambiguous`；只有全部候选明显无关时使用 `no_match`，预测展示与自动应用阈值独立。完整 LLM 决策仅按团队置信度门槛筛选，conflicts/specificityLimit 作为诊断说明，不生成只读候选；唯一例外是证据只有 path 的 Logo，必须命中该 Logo 配置的文件夹包含规则（`folderMatchedLogoIds`）；待审核特征统一支持排除/恢复；商品额外按来源区域只保留最高分身份，其他商品候选从最终结果移除，不转为只读候选。

视频商品、Logo 和 IP 识别通过媒体处理服务采样原视频。队列优先复用开放接口 OCR，缺失时使用采样帧做模型 OCR。采样失败时可回退缩略图，兜底 OCR 需要 PATH 中的 `ffmpeg`（Docker runner 已安装）。资源上限及诊断约定见 README 的 LLM 决策与 OCR 章节。

视频特征采样请求使用 `min_frame_interval_seconds: 0.25`，最多 12 帧采样、8 帧检测、4 帧 OCR；需同步升级媒体服务，旧 worker 仍沿用 2 秒默认间隔。近重复优先保留清晰帧，排除空白画面，拼图按画幅排布并控制像素预算。混合抽帧见文末说明。离线费用对照：`NODE_OPTIONS=--conditions=react-server pnpm exec tsx development/video-feature-cost.ts`，假设和限制见 [docs/video-feature-cost.md](docs/video-feature-cost.md)。无需 migration。

## 安装与首次数据库准备

```sh
test -f .env || cp .env.example .env
```

编辑 .env，确认两个连接均为本地开发库，再执行：

```sh
pnpm install
pnpm exec prisma generate
pnpm exec prisma migrate dev
```

已有数据库不要 reset；发现漂移时先核对 migration 和实际结构。

新增 `20261105090000_add_feature_llm_calls` 迁移用于 OCR/决策调用的用量、费用与诊断记录；文件已准备，未自动应用到数据库。启用新算法前需按上述开发库流程应用迁移并生成客户端，部署环境使用现有 `pnpm db:deploy`。

新增 `20261106090000_tag_soft_delete_queue_poll` 为标签软删除、活动名称唯一约束、事务内缓存版本和队列轮询索引；迁移及旧实例兼容说明见 [docs/tagging-performance.md](docs/tagging-performance.md)。历史开发库有其他分支迁移时，使用独立测试库验证，不 reset 或伪造 migration 状态。

## 启动

```sh
pnpm dev
```

默认 http://localhost:3000；需要并行启动其他项目时 `pnpm dev --port 3001`。登录使用 MuseDAM 嵌入链路或项目已有 login-url 工具，参数参照 README/脚本，不以空白首页判断认证是否正常。

## 开发入口

- src/app：App Router 页面、服务端 actions/route；src/components/ui 与业务组件：组件复用入口。
- src/musedam、src/lib、src/services：集成和服务（以实际存在目录为准）。
- prisma/schema.prisma 和 prisma/migrations：数据库；src/i18n、messages：国际化。

## 验证

`pnpm exec vitest run` 运行现有测试；新增逻辑优先选择相关测试文件。当前没有 typecheck 脚本，必要时按 tsconfig 运行 `pnpm exec tsc --noEmit`。

package 中的 lint 为 next lint，若当前 Next 版本已不支持该子命令，要记录这个已有问题；不能将命令退出误报为检查通过。数据库连接、迁移、认证和 iframe 细节见 [README.md](README.md)。

`Dockerfile.prod`（GitHub CI）与 `Dockerfile`（GitLab／统一测试平台，经 Apollo）共用锁定版本 Prisma 的 `migrate deploy` 启动门禁，失败不启动 Web；tag 发布后由 Actions 验证入口、rollout 和数据库迁移历史。两份文件都随代码同步到两个远端，按环境选入口，不互相覆盖。精简 CLI 打包、发布凭据权限和本地隔离 PostgreSQL 工程测试命令见 [上线自动迁移与验收](README.md#上线自动迁移与验收)。隔离用例使用小型迁移，不代替包含 pgvector 的全量历史升级演练；不得连接业务库执行测试。

大标签树请求按实际文本长度校验预算，超限错误为 `TAGGING_INPUT_TOO_LARGE`，不重复发送同一超大请求。图片解码共用进程内槽位，内存诊断、2026-11-11 生产排查及本地合成对照见 [docs/tagging-performance.md](docs/tagging-performance.md) 的“大标签树请求与图片原生内存”。无新增 migration；部署须核对实际镜像含候选筛选/策略分批代码。

元数据自动填写的交付、范围取舍和验证记录见 [docs/metadata-ai-delivery.md](docs/metadata-ai-delivery.md)。可用 `node development/metadata-preview/start.mjs` 启动独立组件样例（默认 `http://127.0.0.1:3019`，以实际输出为准）；它使用模拟审核数据，不连接远端，也不代表真实 iframe/认证验收。`METADATA_TEST_DATABASE_URL` 仅用于明确新建的本地 `metadata_ai_test*` PostgreSQL 测试库；集成测试会清理该测试库的自建数据，不能指向业务库。

## UI 开发约定

MuseDAM 界面按 `muse-development/references/design-system.md`（由工作区 Muse 开发 skill 提供）；新增静态样式使用 Tailwind，先复用本项目组件与图标。两种主题均需适配。跨仓定位见 工作区 `muse-development/SKILL.md`。

图片/视频独立图像模式通过 AI 打标设置保存到 `TeamConfig.featureImageMode`（图片，复用旧设置）和 `featureVideoImageMode`（视频，独立 JSON 布尔值）。两项默认关闭，旧团队视频不继承图片开关，无需 migration；入队时保存图像模式及积分快照，执行和重试沿用快照；无快照的历史任务仍读取团队当前配置。开发分类页的临时图像开关不改写团队设置。图片每个新任务关闭图像模式 1 点、开启 2 点；视频关闭图像模式时每个素材固定 1 点；开启时按入队时长每 2 秒计 1 帧（向上取整，1–8 帧；时长未知按 1 帧），每帧 2 点。计费帧数与真实抽帧/去重独立，入队保存计费版本、时长、帧数和积分，重试不重新定价。`POST /api/tagging/credit-quote` 可接收最多 100 个 `assetIds`，只读获取 MuseDAM 元数据并返回去重后的总积分、图片单价 `unitCreditCost` 和视频基础单价 `videoUnitCreditCost`（关闭时每素材 1 点，开启时每帧 2 点）；不传素材时仍返回基础单价；报价与入队复用同一输出启用判断，仅开启元数据填写也按相同图像模式和时长计费，两类输出均未启用时为 0。元数据能力查询失败返回 502，不返回零价；管理员暂停时返回 HTTP 409 / TEAM_TAGGING_SUSPENDED，不提供零价报价。询价不能调用 `predict-asset-tag`。主仓 material 须先升级到接受 0–16 点并逐素材询价的版本，见 README 的计费说明。

## 普通标签的路径与关键词证据

普通标签的目录命中对内容型标签仅补充模型已评估的命中词，不强制补标/抬分；字面型标签保留标签名路径补标。配置关键词仅在字面型标签且命中文件名/描述时确定性补标，路径关键词交给模型评分。互斥选择中内容型目录/关键词不享受硬优先级。无需 migration，web/worker 同步升级；兼容范围见 README 的“普通标签的路径与关键词证据”。

## 标签导入开发

文件批量合并、覆盖导入及手动覆盖统一使用主仓 `import-tag-tree` 同步接口，不再通过环境变量切换旧接口；部署前核对主仓接口、`000119.sql` 及开放网关已就绪。导入恢复、人工配置标记及缓存版本约定见 README 的“同步标签树导入与恢复”。导入配置不触发 AI 策略初始化。手动录入与 AI 生成的「合并标签」在输入不超过 100 个节点（含祖先）时使用增量 `merge-tags`，仅查询输入路径并保存新增节点及必要祖先；全路径已存在时不发主站写请求。更大树保留批量导入。保留主站完整树的新增重放去重与异常恢复。删除预检仅查询目标子树及祖先，无需 migration。

## 启动完成的判断与维护

移动触发的打标：`predict-asset-tag` 接收可选 `previousFolderIds`（移动前所在全部文件夹及其祖先，`[]` 表示移动前不在文件夹）。仅 default 任务生效：移动前已与选中目录相交则返回 202 不入队、不重置；移动前不在范围且当前在范围才走原有新建/重置。不传时行为不变。素材后端 `move-to-folder`（含 uploader）在移动前按 tree_code 记录快照，同层排序跳过。先发本仓，再发素材后端；无需 migration。

管理员可通过 `POST /api/tagging/admin/team-suspension` 按团队暂停资产打标，配置使用 `TeamConfig.taggingSuspended`，无需 migration；同时取消 pending/processing 资产任务，恢复不复活旧任务。所有 web/worker 实例须升级。定时打标发起器及单素材 scheduled 回调入口均检查团队定时开关；主仓全素材扫描可能重跑已打标素材，`exchange-api-key` 成功不代表订阅未到期。操作说明见 README 的“按团队紧急暂停打标”。

以终端实际输出的监听地址为准，并验证数据库连接、认证和当前开发的主要流程；编译成功不代表外部依赖已可用。配置模板仅用于首次创建文件，不覆盖已有配置，不把凭据写入本文。数据库准备命令仅用于已确认的本地开发库。脚本、环境入口、端口或目录结构变化时，同步维护本文件。

历史特征重跑恢复使用 `scripts/resume-feature-rerun.ts`，默认只读预检；部署后先重跑绿茶牛奶水验证任务，再用 `--apply` 恢复。脚本校验当前提示词和完整决策结果，跳过已审核、已删除、活动任务及较新完整结果；详见 README 的“历史特征任务恢复”。

Logo 图像决策使用全部上传样本合成的参考对照图；“最高值/平均值”继续用于检索聚合。正向包含说明不自动转为必要条件；图形变体可独立提供视觉证据。商品/IP 仍使用单张参考。详见 README 的 LLM 决策章节，无新增 migration。

纯 Logo 批次使用专用精简提示词及 Logo 上下文；参考对照图最长边为 768 像素，保留全部样本，不新增模型调用。混合批次继续保留商品竞争证据。

商品候选召回会额外使用文件名、路径与商品名称、备注和关联标签，最多补充 12 个文字相关候选；弱命中被其他商品更具体的完整命中覆盖时不额外召回，原向量候选保留。同类型商品候选尽量在同批比较；文字证据仅参与候选与 LLM 决策，不自动确认身份。真实素材验证入口及单品/套装规则见 README 的 LLM 决策章节，无新增 migration。

队列 Jina 单请求最多 60 秒（`JINA_TIMEOUT_SECONDS` 更短时沿用配置），最多尝试两次，仍受特征总预算和队列取消约束。重试、进程内熔断和商品/Logo/IP 特征预算及降级规则见 [docs/tagging-performance.md](docs/tagging-performance.md) 的“Jina 有界等待与特征降级”。降级任务保留普通标签结果，但不标记特征完成；无新增 migration，人物识别仍沿用原流程。
审核页支持对特征未完成的已完成批次免费补跑商品/Logo/IP，沿用现有队列，仅合并特征证据；排队、处理中骨架、失败重试与并发保护见审核页 README。web/worker 需同步升级，无新增 migration。

商品/IP 多图匹配支持按条目选择平均值或最高值，默认最高值；图片按身份聚合后再筛分与限量，文字分数独立取最高值。启用前应用 `20261116090000_product_ip_reference_match_strategy` 并生成客户端，web/worker 同步升级，无需重建向量。`REFERENCE_MATCH_TEST_DATABASE_URL` 仅用于新建且已安装 pgvector 的本地 `reference_match_test_*` 独立测试库；测试会创建最小表结构、执行迁移及清空自建数据，不能指向业务库。详见 README 的“商品 / IP 多图匹配策略”。

匹配测试页的「图像模式」默认关闭，分别控制本次图片/视频测试，不继承或修改团队图像模式；提交时明确保存模式及积分快照，执行和重试沿用快照。本页选择在当前标签页会话中保留。设置页展示简洁的开启/关闭点数说明；图片、视频各有 tooltip 说明识别方式、采样与计费规则。测试页复用 AIRecognitionSection，配置不写入团队设置，旧会话的单开关同时恢复到两项。测试页各匹配来源权重默认取团队当前权重，页面修改仅作用于本次测试并在会话中保留；入队写入 `extra.sourceWeights`，worker 仅对 `test` 任务读取该快照（其他任务仍读团队当前权重），无需 migration，web/worker 同步升级。

审核页「全部应用」按当前筛选在浏览器内分批复用批量添加，列表以 `createdBefore` 固定点击时刻的范围；不是后台任务，执行期间需保持页面打开，范围与限制见审核页 README。批量添加依赖主站 `set-assets-tags-items` / `bind-feature-materials`（先发主站与 `000162.sql`，再发本仓 web）。无需本仓 migration。

审核页特征补跑复用原队列任务 ID，以 `extra.featureRetryInPlace` 标记，状态重新进入 pending/processing；不新增控制面板任务。执行和重试仅更新特征，保留普通标签、元数据和审核记录；仍兼容读取升级前的独立补跑任务。无需 migration，web/worker 须同步升级。

已存在较新审核批次时，旧的原任务补跑在下载素材前结束，保留历史并记录接替批次 ID。最新批次的特征未完成且可补跑时，复用该批次的队列记录免费补跑，沿用其入队图像模式和点数。已接替的旧任务退出控制面板失败计数与重试范围，详见审核页 README。

队列开启图像模式时共享抽帧/OCR/检索，并行运行图像决策及纯文本兜底；图像分支含参考图准备限时 90 秒，文本兜底限时 60 秒。失败或超时采用文本结果，不新建任务、不额外扣点；有效 no_match 不触发回退。开启图像模式的图片/视频特征总预算为 240/360 秒，关闭为 150/240 秒，仍受整任务剩余时间减 30 秒约束。实际模式、回退原因、阶段耗时与调用用量保留在诊断；开发分类页的模式对比仍保留单分支。无需 migration，web/worker 同步升级；细节见 docs/tagging-performance.md 的同任务纯文本兜底章节。


视频混合抽帧（无需媒体服务发布或新增环境变量）：本仓先探测 PATH 中的 ffmpeg/ffprobe；缺失或本地解码槽忙时直接使用原媒体服务接口。不修改 Dockerfile.prod 的依赖，实际镜像无工具时维持均匀采样。工具可用时串行下载最多 128 MiB，整体本地尝试限时 45 秒，下载限时 15 秒；视频超过 10 分钟或元数据不合法则回退。低分辨率 8 fps 扫描转场，扫描限时 10 秒，失败用本地均匀采样。镜头中点与均匀采样合并，间隔至少 0.25 秒，最多 12 帧；最终仍最多 8 帧检测、4 帧模型 OCR，计费规则及快照不变。诊断 video.sampling 记录实际策略、耗时与回退原因；此改动不保证无 FFmpeg 的环境获得转场采样提升。开发对照运行 `pnpm exec vitest run __test__/hybrid-video-frames.test.ts`，仅本地合成视频，不调用付费模型；覆盖率指目标镜头进入检测帧，不能代替商品识别准确率验收。

手动发起的团队默认配置、范围感知报价和三仓升级顺序见 [docs/manual-tagging-launch.md](docs/manual-tagging-launch.md)。主前端 `development/manual-tagging-preview` 可运行真实弹窗的模拟组件预览，不连接真实打标队列，不能代替 iframe/认证联调。

标签按钮及前端操作统一使用现有 `get-tag-management-permission` 布尔权限通信，不再签发/交换短效 proof 或引入主站网关环境变量。服务端复用既有 `checkUserPermission`，允许 admin/content 或应用访问配置中的 admin，拒绝只有审核权限的用户；保留登录、团队隔离、原团队锁和 `tag-mutation-pending` 恢复，不信任浏览器权限布尔值。旧主站兼容，无需新增环境变量、SQL 或 user 服务发布。详见 README 的“标签编辑一致性与权限”。

标签树排序保存改用固定 `POST /api/tags/sort`，复用原团队锁、权限及中断恢复；同源 fetch 沿用当前应用登录 token。前端使用服务端确认的排序值直接更新列表，不再走排序后的 Server Action 刷新。遇到非 JSON、网关错误或网络中断时不自动重试，提示结果未知并刷新核对；响应 `x-request-id` 与 `Tag sort request` 日志用于定位。无需 migration；web 页面和 API 必须同版本发布。

大文件标签导入使用 `/api/tags/imports` 签发私有直传 URL、只读预览及持久队列提交。`TaggingQueueItem.extra.jobKind=tag-tree-import` 复用生产槽位，由 worker 在已确认身份/语言上下文中调用原导入 actions；该上下文只能由 server-only worker 建立，不能从 HTTP 参数赋予。中断导入不自动重排，资产控制面板不能重试管理类导入。先升级所有 worker，再升级 web/API；对象存储临时 `tag-imports/` 前缀必须私有并配置清理。长关键词续行校验失败时拒绝整个标签组，避免导入不完整列表。无需新增 migration；协议、验证及上线限制见 [docs/tag-import-jobs.md](docs/tag-import-jobs.md)。

普通标签现已复用入队快照的图像模式：启用「智能解析」信息源时，将图片或共享的视频采样拼图传入现有普通标签预测、语义候选召回和必打补选请求；未配置特征库时也生效。图片准备/图像请求失败时同任务退回文字，无额外扣点。最终无标签判定在合并画幅与特征标签之后执行；`extra.tagImageEvidence` 记录实际模式及回退原因。计费及快照不变，无需 migration，web/worker 同步升级。范围、限制与回归见 README 的“图像模式与普通标签”。
