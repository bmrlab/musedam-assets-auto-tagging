## 镜像构建入口

两个环境使用同一套文件，构建方显式选择入口，避免在 test / origin 同步时反复覆盖 Dockerfile：

| 环境                   | 文件                   | 选择方式                                                                                 |
| ---------------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| 统一测试平台           | `Dockerfile`           | 平台默认构建入口；沿用测试侧内部基础镜像、Apollo 启动和 8080 端口                        |
| SaaS 生产 / 私有化 Web | `Dockerfile.prod`      | GitHub Actions 的 build-app 或手动构建通过 `-f Dockerfile.prod` 指定；启动时先迁移，再启动 Next.js |
| 数据库迁移             | `Dockerfile.job`       | 继续显式指定该文件                                                                       |
| 独立调度器             | `Dockerfile.scheduler` | 继续显式指定该文件                                                                       |

生产手动构建命令为 `docker build -f Dockerfile.prod -t <image>:<version> .`；构建参数仍按部署指南提供。文件名区分大小写，根目录构建上下文仍为 `.`。两份 Web Dockerfile 都应随代码同步至两个远端，不按远端名称切换或覆盖文件。GitHub Actions 仍只在 `v*` tag 推送时执行原有发布链路。

## 上线自动迁移与验收

`Dockerfile.prod` 与统一测试平台的 `Dockerfile`（经 `load-apollo.sh`）共用 `scripts/deploy/docker-entrypoint.sh`：先运行 `prisma migrate deploy --schema prisma/schema.prisma`，成功后才执行启动命令，失败则退出。CLI 从应用锁文件中单独打包到 `/opt/prisma`，无需启动时下载，也不需要把全部构建依赖放入生产镜像。须注入目标环境的 `DATABASE_URL`，账号具有迁移所需 DDL 权限，数据库支持现有 pgvector 迁移。已应用迁移不会重复执行；迁移锁竞争失败交由容器重启后重试，长迁移须为 startup probe 留足时间。

推送 `v*` tag 后，GitHub Actions 在国内、海外依次检查入口未被 Deployment `command` 覆盖、更新镜像、等待最多 10 分钟完成 rollout、确认新镜像全部副本就绪，再在容器内运行 `scripts/deploy/verify-migrations.mjs`。该脚本在只读事务内检查镜像包含的所有迁移已完成且没有未处理的失败迁移。任一步失败则发布失败，国内失败时停止海外发布；成功结果写入 Actions Summary，迁移详情见步骤日志，不输出连接凭据或环境变量。发布凭据 `KUBE_CONFIG_MUSE_CLUSTER` 须具备原有 Deployment 更新权限，以及读取／观察 Deployment、列出／读取 Pod、调用 `pods/exec` 的权限。

只覆盖 args／CMD 仍会执行迁移；覆盖 command／ENTRYPOINT 会绕过迁移，SaaS 发布流程对此拒绝放行。独立的 `Dockerfile.job` 保留用于首次安装、维护窗口及手工恢复。首次私有化或长期未升级的环境，继续按 [私有化部署指南](docs/private-deployment.md#3-迁移) 备份、演练；历史向量迁移不能仅凭启动成功判断数据重建影响。两份 Web Dockerfile 与任务工作流一致：GitHub CI 用 `Dockerfile.prod`，GitLab／统一测试平台默认用 `Dockerfile`（Apollo + 8080），迁移门禁相同，同步远端时不要互相覆盖。

工程验证可使用新建的本地 PostgreSQL 实例（不读取业务数据库连接）：

```bash
migration_test_runtime=$(mktemp -d)
node scripts/prepare-migration-runtime.mjs "$migration_test_runtime"
pnpm --dir "$migration_test_runtime" install --offline --frozen-lockfile
MIGRATION_TEST_PG_BIN=/path/to/postgresql/bin MIGRATION_TEST_PRISMA_RUNTIME="$migration_test_runtime" \
  pnpm exec vitest run __test__/deployment-entrypoint.test.ts __test__/deployment-verification.test.ts __test__/deployment-migration.postgres.test.ts --maxWorkers=1
```

上述数据库用例使用小型测试迁移验证真实 CLI、数据保留、重复执行、失败阻断及只读验收，不替代全部 pgvector 历史迁移在生产数据副本上的演练。未提供两个测试变量时只跳过数据库用例。

## 图像模式与普通标签

开启图片或视频图像模式后，普通标签预测也直接接收素材画面（需启用「智能解析」信息源），不再仅依赖主站已有的画面描述；没有特征库、未开启商品/Logo/IP 匹配时同样生效。图片复用处理后的 JPEG，GIF 使用解码首帧；视频与特征匹配共享一次采样、去重及最多 8 帧的拼图，采样失败尝试缩略图。大标签树的语义候选召回及既有必打分类补选也使用画面证据。元数据自动填写仍沿用现有文字输入。

图片准备失败或普通标签图像请求失败时，在同一任务内使用文字输入继续，不额外扣点；普通标签图像请求单次最多 90 秒，仍受整任务取消约束。有效的空预测不会因空结果切换文字模式；普通标签仍按现有次数重试，最终先合并确定性画幅标签和特征标签，再判定是否无有效标签，避免仅因模型结果为空而漏掉有效的 9:16 等画幅结果。`extra.tagImageEvidence` 与 `Tag prediction image evidence` 日志记录实际图像使用及回退原因，不保存图像 base64。字面型标签仍要求具体文字证据，画面证据只能归入 contentAnalysis，关闭该信息源时不向普通标签发送图片。

图像模式及积分沿用入队快照；当前图片/视频收费规则、重试价格和免费特征补跑范围不变，无新增 migration。部署时同步升级 web/worker。验证命令：`pnpm exec vitest run __test__/predict-image-evidence.test.ts __test__/queue-product-source-image.test.ts`。这些回归使用受控模型替身，不代表真实素材模型准确率或生产 iframe 验收；历史失败任务不会自动重跑。

## 本地开发

1. 安装依赖

```bash
pnpm install
```

2. 配置环境变量

```bash
cp .env.example .env
```

设置 `AUTH_SECRET`, read more: https://cli.authjs.dev

```bash
npx auth secret
```

3. 初始化数据库

安装 PostgreSQL 15

```bash
brew install postgresql@15
brew services start postgresql@15
```

新建本地数据库

```bash
psql -d postgres
CREATE USER musedam WITH LOGIN PASSWORD 'musedam' SUPERUSER;
CREATE DATABASE musedam_assets_auto_tagging OWNER musedam;
CREATE DATABASE musedam_assets_auto_tagging_shadow OWNER musedam;
\q
```

向 .env 文件写入数据库配置：

```env
DATABASE_URL=postgresql://musedam:musedam@localhost:5432/musedam_assets_auto_tagging
SHADOW_DATABASE_URL=postgresql://musedam:musedam@localhost:5432/musedam_assets_auto_tagging_shadow
```

执行 migrations

```bash
npx prisma generate  # 生成必要的类型定义
npx prisma migrate dev  # 执行数据库迁移
```

4. 启动开发服务器

```bash
pnpm dev
```

5. 启动打标处理服务（可选）

如果需要处理自动打标任务，需要启动队列处理器。首先在 `.env` 文件中配置内部 API 密钥：

```env
INTERNAL_API_KEY=your_secret_key_here
```

然后在新的终端窗口中运行：

```bash
pnpm queue-processor
```

队列处理器会自动：

- 每 10 秒自动调用一次 `/api/tagging/process-queue` 接口
- 每次处理最多 10 个待处理的打标任务
- **每天凌晨 0 点自动执行定时标签任务**，遍历所有启用了 `settings.triggerTiming.scheduledTagging` 的团队
- 显示处理进度和状态信息

### 6. 定时标签功能

定时标签功能已经**集成在队列处理器中**，无需额外配置。每天凌晨 0 点会自动：

- 查询所有 `settings.triggerTiming.scheduledTagging` 为 `true` 的团队
- 为每个团队调用 `requestMuseDAMAPI("/timing-tag", { method: "POST", body: { folderIds: settings.applicationScope.selectedFolders, isAll: settings.applicationScope.scopeType === 'all' }})`
- 记录详细的执行日志和结果

#### 手动执行定时标签任务

如果需要立即运行一次定时标签任务（用于测试）：

```bash
pnpm scheduled-tagger
```

**注意：** 队列处理器需要在 `.env` 文件中配置 `INTERNAL_API_KEY` 来访问内部 API。

#### 按团队紧急暂停打标

管理员可通过 `POST /api/tagging/admin/team-suspension` 暂停指定团队，使用管理员登录的 `x-auth-token`：

```sh
curl --request POST 'https://你的打标服务域名/api/tagging/admin/team-suspension' \
  --header 'Content-Type: application/json' \
  --header 'x-auth-token: 管理员登录TOKEN' \
  --data '{"musedamTeamId":"158057","suspended":true}'
```

该操作在同一事务内保存 `TeamConfig.taggingSuspended=true`，并将该团队 pending/processing 的资产打标任务（含测试任务）标为 CANCELLED。新请求返回成功但不创建任务、不返回可扣点的 queueItemId；定时发起器跳过该团队，入队和执行前也会检查暂停状态。入队与暂停共用团队行锁，避免批量入队与暂停并发漏取消。现有 worker 的执行权检查及心跳会停止后续业务写入；已经发出的模型请求无法撤回。恢复时提交 `suspended:false`，不会恢复已取消任务。无需 migration，所有 web/worker 实例须升级后才能保证完整拦截。

当前主仓 `exchange-api-key` 检查团队存在和应用安装，不能作为订阅未到期的证明。团队暂停独立于用户可编辑的打标设置。暂停时 `/api/team/settings` 返回 `manualTriggerTagging=false`，只读询价返回 HTTP 409 / `TEAM_TAGGING_SUSPENDED`，避免主站将暂停误显示为免费任务。若仅关闭定时打标，发起器和单素材 scheduled 回调入口均检查 `triggerTiming.scheduledTagging`；已排队任务仍需取消。主仓全素材定时扫描当前会遍历已有素材，不保证跳过已完成打标的素材，因此开启定时打标可能重复生成审核记录。

## 商品、Logo、IP 的 LLM 决策与 OCR

视频特征采样请求 `video_sprite` 时携带 `min_frame_interval_seconds: 0.25`，仍最多采样 12 帧、检测 8 帧、模型 OCR 4 帧。媒体服务对密集采样取区间中点并对齐帧率，短片不再强制间隔 2 秒；打标端只去掉重复时间戳。有正常画面时排除纯黑/纯白帧，近重复帧保留清晰者，内容不同的柔和画面仍保留。全部样本为空白时保留可解码样本。拼图按宽高比排布，相同样本数下每格及整张画布不超过旧像素预算。混合抽帧见下文；不含按候选裁剪证据。需同时升级媒体服务；旧 worker 会忽略新参数并沿用旧采样规则。费用对照与验证见 [docs/video-feature-cost.md](docs/video-feature-cost.md)。

商品、Logo、IP 的开发分类页面提供默认关闭的「图像模式」开关。两种模式均执行 OCR 和 LLM 决策：开启时向决策模型发送源图和候选参考图；关闭时仅发送相似度、候选名称/类型/描述、文件名/路径及 OCR 等文字信息，且不下载候选参考图。OCR 在两种模式下仍单独读取源图。页面保留同一文件与元数据下最近一次图像/纯文本结果，可对比特征、置信度、决策 token 与 OCR token，并展开各次请求与响应；更换文件或元数据会清空对比。

默认使用 LLM 决策（`src/lib/feature-decision/config.ts` 中的 `FEATURE_DECISION_MODE = "llm"`）：检测框与 embedding 负责召回候选，最终由 LLM 结合候选信息、文件名、文件夹路径和 OCR 原文判断身份。真实打标队列默认使用纯文本决策；只有团队在 AI 识别设置中开启对应素材类型的「图像模式」时，才额外向决策模型发送整张源图和候选参考图。商品、Logo、IP 分别保留有效去重后的所有召回区域，每个区域最多 3 个不同类别；图像模式下，商品/IP 按 `sort`、`createdAt`、`id` 的稳定顺序使用第一张参考图；Logo 将该标识全部已上传参考图按稳定顺序合成一张对照图，包含文字、图形和局部版本，不截断为首张或单张命中图。候选每 5 个分一批、最多并行 2 批；图像模式下一条决策请求最多包含 6 张图片（1 张源图 + 5 张候选参考图，Logo 的多样本对照图占一张），不发送检测裁剪图或检测框坐标。遗漏区域、缺失参考图和召回错误保留在诊断信息中。`/tagging/review` 展示的默认任务和 `/tagging/test` 创建的测试任务都经过这一队列配置。

商品候选除图像向量召回外，还会比较文件名、路径与当前团队已启用且处理完成的商品名称、备注别名和有效关联标签，按文字相关性最多补充 12 个候选。系列名同时命中时优先于仅命中品牌；若命中词完全被另一个商品更具体的命中短语覆盖，不再额外召回这个弱候选（原向量候选保留）。例如“滋盈”“光乳”不应把明确的“滋盈琉光乳”扩展为其他品牌；“系列”等通用后缀和文件扩展名不作为商品证据。文字召回不生成匹配置信度，也不伪造向量分数或文字所在区域；`metadataMatches` 记录来源和字面命中词，最终身份和分数仍由同一 LLM 决策产生。商品参考图仍使用稳定排序的首张；分批保持每批最多 5 个参考、最多 2 批并发，商品单独成批，避免商品竞争身份被 Logo/IP 拆散或借用其他类型的 ID；Logo/IP 小块能合并时仍合并。小型混合输入可能比原来多一条调用，但弱候选筛选会减少无关商品及其分批。跨批次上下文仅保留当前批次所评估的特征类型。每张参考图旁同时标注商品名称与候选 ID，决策不得把其他候选的名称或证据套到当前 ID。路径中的系列、文件名和商品形态应共同参与消歧；单瓶或套装中的单个组件不能仅凭品牌、颜色相近就被识别为整套水乳，存在未解决的单品/套装或系列冲突时模型应给出低于 50 的分数。

回归测试：`pnpm exec vitest run __test__/product-metadata-candidates.test.ts __test__/feature-decision-classify.test.ts`。针对 `Essential Revitalizing Emulsion EX_model 05` 的真实网关验证需显式设置 `RUN_PRODUCT_METADATA_LIVE=1` 后运行 `__test__/product-metadata-live.integration.test.ts`；配置目录可由 `PRODUCT_RECALL_ENV_DIR` 指定。该检查读取测试库任务 1754、1764、1765 的源图、OCR 和商品检测框（Logo 使用整图兜底），重新执行 embedding 与 LLM，记录新的调用用量，不重置任务、不写入审核项。默认结果摘要保存到 `/tmp/musedam-product-recall-validation/result-<taskId>.json`。

在已有 `.env` 中设置网关和模型，不要覆盖现有配置：

```env
OPENAI_BASE_URL=https://your-gateway.example/unified/v1
OPENAI_API_KEY=your_gateway_key
FEATURE_DECISION_MODEL=your_multimodal_decision_model
OCR_MODEL=your_ocr_model
```

真实打标队列优先复用开放接口的 `ocrContent`、`imageContentAnalysis.aiOcr` 和已同步内容中的显式 OCR 字段，不将 AI 描述当作 OCR。接口有文字时不再重复调用 OCR 模型；没有文字时保留模型 OCR 兜底。视频通过媒体处理服务的 `video_sprite` 接口从原视频抽取样本，去重后选取最多 8 帧检索商品、Logo 和 IP。模型 OCR 最多读取 4 个样本，图像模式使用样本对照图，候选按现有决策批次处理。人物识别在队列中继续使用缩略图。

视频采样失败且仍有处理时间时，队列可以使用缩略图识别特征，并尝试用 ffmpeg 从原视频取帧用于 OCR。已知时长时取第 1 秒（短于 2 秒时取中间帧），未知时长取首帧，长边不超过 2048；下载和抽帧总超时 60 秒，下载上限 128 MiB，全局串行执行，任务取消时终止并清理临时文件。原视频不可下载、超限或解码失败时继续使用缩略图。Docker 运行镜像安装 ffmpeg，本地运行也需在 PATH 中提供 ffmpeg。OCR 中的完整品牌别名可补充召回同团队启用的 Logo，允许以真实 OCR 为依据通过匹配，无需伪造向量命中；是否自动接受仍受最终模型置信度、冲突和阈值控制。

OCR 和决策均直接调用 `OPENAI_BASE_URL/chat/completions`，模型 ID 原样传递，不受 `LLM_PROVIDER` 的云服务路由影响。接口 OCR 缺失时一次素材处理至多调用模型 OCR 一次，再为启用的商品、Logo、IP 候选分批调用决策模型。未设置 `OCR_MODEL` 时 OCR 标记为禁用；没有可用源图时跳过调用，图像模式没有可用候选参考图或纯文本模式没有候选时跳过决策。OCR 失败仍可使用其余证据决策。单次调用有超时和输出 token 上限，不自动重试或调用模型修复响应；决策超时、输出格式错误或模型未配置时，特征结果保持未解决，不自动回退为 embedding 已确认结果。需要明确恢复旧算法时修改代码常量 `FEATURE_DECISION_MODE` 为 `"legacy"`；结果会标记为 legacy，并跳过新增 OCR/决策调用。

模型使用每批的短引用（如 `C1` 和 `C2`）选择候选。使用 `qwen3.8-flash` 时，请求的严格 JSON Schema 将可返回的引用限制在本批候选。应用精确校验引用及重复项，然后映射到真实特征 ID。调用诊断保留引用与真实 ID 的对应关系。

模型应尽量返回一个或多个合理的候选特征预测，即使所有置信度都较低；相似变体无法区分时返回多个可能选项，并在限制/冲突字段解释不确定性。响应仅支持 `matched` 和 `no_match`，不再支持 `ambiguous`；只有全部候选明显无关时才允许 `no_match` 与空数组。置信度为模型输出的 0–100 分，与召回相似度分别保存，并非校准概率。页面展示保留的预测（商品仅展示区域最高分身份）；已完整完成的 LLM 决策仅按团队置信度门槛判断可接受性；conflicts 和 specificityLimit 仅用于诊断说明，不再额外拦截。Logo、商品和 IP 不再有「不确定候选只读」分支；达到门槛的待审核结果统一支持 × 排除和恢复，每个商品区域仅保留最高分商品；同分时按该区域的检索相似度稳定排序，其余商品候选从最终结果及候选展示移除，不生成只读候选。同一商品出现在多个区域时仍按商品 ID 去重。低于门槛的预测保留在诊断中，失败或未完整完成的模型调用不进入可应用结果。标签应用、审核和特征绑定使用同一套接受结果。

新增迁移 `prisma/migrations/20261105090000_add_feature_llm_calls/migration.sql` 创建 `FeatureLlmCall`，保存每次调用的模型、输入/输出/总 token、缓存/推理/图片 token、耗时、状态、请求和响应，以及费用和价格快照。迁移文件已准备，本改动未执行数据库迁移；启用前，本地在确认开发库后执行 `pnpm exec prisma migrate dev`，部署环境通过现有 `pnpm db:deploy` 应用迁移，并执行 `pnpm exec prisma generate` 更新客户端。

请求设置集中在 `src/lib/feature-decision/config.ts`。超时为 `FEATURE_LLM_TIMEOUT_MS = 300_000`（5 分钟），输出上限为 `FEATURE_LLM_MAX_OUTPUT_TOKENS = 8192`。决策请求使用 `enable_thinking: false` 关闭推理。Qwen 网关在同时传入 `reasoning_effort` 时会拒绝请求。OCR 使用模型默认设置。这些设置和决策模式不从环境变量读取；图像证据通过团队 `TeamConfig.featureImageMode` 布尔配置启用，默认关闭，队列不再读取旧环境变量 `DECISION_LLM_IMAGE_USE`。目前只记录 token 用量，费用和单价字段保留为 `null`。

开启现有 `DEBUG_PAGE=true` 后，`/tagging/product/classify`、`/tagging/brand/classify` 和 `/tagging/ip/classify` 可输入源文件名和路径，并查看 OCR 原文、最终置信度、每次调用的 token/费用/耗时、发送的文本与图片，以及模型原始响应和失败原因。

## Scripts

### login-url

用于生成认证 URL，可以直接通过此 URL 登录系统。

```bash
pnpm login-url <userId> <userName> <teamId> <teamName> [callbackUrl]
```

参数说明：

- `userId`: 用户 ID
- `userName`: 用户名
- `teamId`: 团队 ID
- `teamName`: 团队名称
- `callbackUrl`: 登录后重定向的 URL（可选，默认为 "/"）

示例：

```bash
# 使用默认测试数据
pnpm login-url

# 使用自定义数据
pnpm login-url "123" "John Doe" "456" "My Team" "/tagging"
```

### scheduled-tagger

手动触发定时标签任务的脚本（用于测试）：

```bash
pnpm scheduled-tagger
```

该脚本会立即执行一次定时标签任务：

- 查询所有启用了 `settings.triggerTiming.scheduledTagging` 的团队
- 为每个团队调用 `requestMuseDAMAPI("/timing-tag", { method: "POST", body: { folderIds: settings.applicationScope.selectedFolders, isAll: settings.applicationScope.scopeType === 'all' }})`
- 输出详细的执行报告

**注意：** 定时标签任务也会**自动通过 `pnpm queue-processor` 在每天凌晨 0 点运行**，无需手动执行。

## 外网访问配置

项目支持通过 frp 内网穿透实现外网访问。

### 1. 下载 frp 客户端

```bash
# 进入 devserver 目录
cd devserver

# 运行安装脚本（自动检测系统架构）
./setup-frpc.sh
```

### 2. 配置文件

frp 配置文件 `devserver/frpc.toml`：

```toml
serverAddr = "114.55.30.112"
serverPort = 7000

[[proxies]]
name = "musedam-auto-tagging"
type = "tcp"
localIP = "127.0.0.1"
localPort = 3000
remotePort = 7093
```

### 3. 启动外网代理

```bash
# 确保在 devserver 目录下
cd devserver

# 启动 frp 客户端
./frpc -c ./frpc.toml
```

启动成功后，可通过以下地址访问：

🌐 **外网地址：** https://tagging.dev.musedam.cc

## 国际化配置

项目使用 next-intl 实现国际化支持，支持中文（zh-CN）和英文（en-US）。

### 消息文件结构

国际化文本消息文件采用分层管理：

1. **全局消息文件**：`messages/[locale].json`
   - 存放全局通用的翻译文本
   - 例如：`messages/zh-CN.json`、`messages/en-US.json`

2. **模块消息文件**：`src/app/[module]/messages/[locale].json`
   - 存放特定模块的翻译文本，避免全局消息文件过于庞大
   - **重要**：模块消息文件必须有根键名，用于区分不同模块
   - 例如：`src/app/(tagging)/messages/zh-CN.json` 包含 `"Tagging": {}` 根键

### 消息合并机制

所有消息文件会在运行时自动合并：

- **配置文件**：
  - `src/i18n/request.ts`：处理消息文件的动态加载和合并
  - `src/i18n/global.ts`：TypeScript 类型定义，确保类型安全

- **合并顺序**：全局消息 + 模块消息，后者会覆盖前者的同名键

### 使用方式

```tsx
import { useTranslations } from "next-intl";

function MyComponent() {
  const t = useTranslations("Homepage"); // 对应消息文件中的 Homepage 键
  return <h1>{t("title")}</h1>;
}
```

## URL 参数覆盖配置

项目支持通过 URL 参数动态设置主题和语言，实现即时生效且持久化存储。

### 支持的参数

#### 主题参数 (theme)

- `?theme=dark` - 深色主题
- `?theme=light` - 浅色主题

#### 语言参数 (locale)

- `?locale=zh-CN` - 中文
- `?locale=en-US` - 英文

### 参数优先级

1. **URL 参数**：优先级最高，立即生效
2. **Cookie 存储**：持久化用户设置
3. **系统默认**：深色主题 + 中文

### 实现机制

#### 主题 (theme) 参数处理

- **实现位置**：`src/components/ThemeProvider.tsx`
- **检测方式**：客户端组件在渲染时读取 URL 参数 `?theme=`，直接写入 localStorage 持久化
- **生效机制**：客户端渲染后，页面跳转会保留 theme 设置，如果在服务端重定向页面，theme 参数会丢失

#### 语言 (locale) 参数处理

- **实现位置**：`src/middleware.ts`
- **检测方式**：服务端中间件优先读取 URL 参数 `?locale=`，如果 cookie 值不存在或者不一致，则更新 cookie
- **生效机制**：会失踪保留此次 locale 设置，服务端直接重定向也会保留，直到下一次主动设置 locale

#### 认证页面额外处理 (`/auth/[token]`)

- **文件位置**：`src/app/(auth)/auth/[token]/page.tsx` 和 `TokenAuthPageClient.tsx`
- **特殊功能**：除了正常的参数处理外，还会在客户端渲染 auth 页面时**主动持久化**这两个参数
- **实现原因**：确保通过认证 URL 传入的主题和语言设置能够持续生效，避免页面跳转后丢失
- **持久化方式**：
  - `theme`：调用 `setTheme()` 强制更新 localStorage
  - `locale`：调用 `setLocale()` 强制更新 cookie

### 使用示例

```bash
# 设置深色主题 + 英文界面
https://yourdomain.com/auth/token?theme=dark&locale=en-US

# 设置浅色主题 + 中文界面
https://yourdomain.com/?theme=light&locale=zh-CN

# 只设置语言
https://yourdomain.com/tagging?locale=en-US
```

### 集成场景

特别适用于 iframe 嵌入场景，外部应用可通过 URL 参数控制嵌入页面的主题和语言，确保界面风格与外部应用保持一致。详见 [自动登录集成文档](./docs/auto-login-integration.md)。

### 普通标签的路径与关键词证据

素材属于多个文件夹时，完整路径以 ` | ` 合并送入普通标签预测。目录是归档线索，不保证代表画面中的商品或视频类型：内容型标签（`resolveEvidencePolicy` 为 `content`，含未配置策略且不属于旧渠道兜底的标签）的路径命中只为模型已有预测补充命中词，不新增预测、不把低置信度提高到 90%。互斥选择中，这类路径/关键词来源不再享受字面命中的硬优先级，按模型评分参与竞争；文件名/描述的明确匹配仍保留原优先级。

字面型标签（`literal`，如明确按文字归属配置的 SKU、活动、渠道）的标签名路径匹配仍可确定性补标。配置关键词单独出现在目录中时只补充已有预测的命中词，不独立补标或抬分，避免公共素材池目录中的“短剧”等词成为高分内容结论；字面型标签的关键词在文件名/描述中命中时仍可补标。不符合确定性补标条件的模型路径/关键词预测保留原始置信度，继续按团队权重计分；未取消这些信息源，也未修改团队配置。目录中的具体别名因此可能减少自动补标，需用真实素材对比验收。

本规则不改变商品/Logo/IP 特征库的抽帧、召回或决策链路，无新增迁移；web/worker 需同步升级，历史结果需重新打标才会更新。

### 标签编辑一致性与权限

标签按钮和前端操作入口统一复用现有 `get-tag-management-permission` 父子窗口通信，直接使用主站 `canManageTags()` 结果。不再携带应用 token 向父窗口申请第二份授权，不交换主站登录凭据，不签发短效 proof，也不新增主站网关环境变量。旧版只返回布尔权限的主站可以直接兼容。

服务端沿用现有自动打标管理权限：通过既有应用登录校验和 `checkUserPermission` 核对当前团队身份，允许 admin/content 或既有访问配置中授予 admin 的用户；只有审核权限的用户不能写入。不会把浏览器传入的 `canManageTags` 当作服务端授权。这里保留的是既有应用管理角色边界，不再逐次复制主站细粒度标签权限。嵌套保存仅沿用本次请求检查，后续请求重新校验；后台导入沿用提交时已确认、绑定任务的授权上下文。

同一团队的本应用写入复用跨进程导入锁，远端失败不再被当成本地保存成功。排序由服务端一次处理，只提交当前同级节点及祖先路径，使用数据库中的名称，不再由前端先写本地再发第二个同步请求。显式保存名称时，即使名称与本地相同，也会同步主站，便于重新保存历史未同步的改名。

排序保存使用固定 `POST /api/tags/sort` JSON 接口，只传当前同级标签的 ID/排序值，不依赖 Server Action ID，也不提交整棵树。服务端返回确认落库的排序值，前端直接更新对应同级列表，保留子树、选中状态和本地草稿，不再追加一次 Server Action 刷新。缺少登录、权限拒绝、无效输入和写入失败均返回 JSON；网关 HTML、404/413/502/504 或网络中断属于结果未知，不自动重试，保留弹窗并提示刷新核对。响应带 `x-request-id`，日志关键词 `Tag sort request` / `Tag sort response` / `Tag sort request failed`，包含请求号、团队本地 ID、主站 slug 和耗时，不记录凭据或完整标签树。截图中的 `An unexpected response was received from the server` 本身只表明旧 Server Action 未收到 RSC 响应，须结合实际日志判断。

2026-11-20 生产排序故障已通过观测云 `default` 索引核实：团队 `155340` 在北京时间 11:33:47 和 11:34:07 向 `auto-tagging.apps.musedam.cc/tags` 发起 POST，Nginx 两次记录 `client intended to send too large body: 1541167 bytes`，访问日志均返回 HTTP 413；日志采集显示时间分别为 11:33:49.114、11:34:10.250。确认直接原因是请求体超过网关限制，不是这两次失败请求进入应用后的权限拒绝。相邻请求还有 HTTP 200，不能把它视作整次保存成功，也不能仅凭访问日志断定本地数据库是否已更新。修复通过仅提交同级 ID/排序值、取消前端整树二次同步避免该大请求；部署后仍需以真实排序操作核对主站和本地结果。排查记录不保存 URL 中的认证参数或客户端地址。

大标签树增删改共用的主站同步入口会在每一层裁剪无操作分支，删除父标签时不发送后代操作，仍由主站级联。同步预加载只取本地 ID/主站 slug，删除预检只取身份与层级字段，不读取整队 AI 配置；主站回执按同级 ID/名称建立索引，避免逐节点反复扫描同级数组。排序在原事务中用参数化 `unnest` 批量 UPDATE 一次写入，并校验更新数量；归属或软删除状态变化会使事务失败并走现有恢复。前端排序保留未受影响分支的对象引用。相关验证包含 2 万同级更新（按每批最多 1000 节点含祖先分成 21 次主站请求）、2 万后代的单次父节点删除，以及独立临时 PostgreSQL 上 2 万排序的批量写入、团队隔离、软删除排除和事务回滚。合成验证不代表生产响应时间或真实主站联调。

完整树查询仍用于新增重放去重、异常恢复和保存后的界面刷新，不能为减少请求而移除。手动录入和 AI 生成的「合并标签」在输入不超过 100 个节点（含祖先）时复用增量 `merge-tags` 保存：只查询本次输入路径并提交新增节点及必要祖先，全部已存在时不发主站写请求，不创建导入回执。更大树保留批量导入。删除预检仅查询目标子树和祖先，不加载无关标签。超过 512 KiB 引导使用文件导入。文件导入（上限 5 MiB）先直传现有对象存储，预览与确认只提交上传回执；确认后由持久队列执行，可关闭并重新打开查询原任务，不再通过业务网关反复上传原文件。发布须先升级所有 worker 再升级 web/API，并核对临时文件的私有访问、CORS 和生命周期；见 [大标签树导入任务与长关键词导出](docs/tag-import-jobs.md)。无需新增 migration 或 user 服务发布。

合并导入和手动合并会在团队待恢复标记内记录 `preserveMissing`。中断恢复时仅对齐主站返回的数据，未返回的分支保留原 ID 和配置，不因缺失而软删除或按同名改绑已有主站 ID。显式覆盖与删除仍按原流程对齐。主站 material 的整树读取和导入索引需要使用 ID 游标分页，避免 MyCAT 默认行数上限截断。无需迁移，web 与 worker 同步升级。

跨系统没有共同的数据库事务，采用主站为权威源的可恢复流程：远端请求前在现有 `TeamConfig` 写入 `tag-mutation-pending`；成功写入两边后清理标记。出现超时、部分失败或本地落库失败时，使用已有主站标签同步器对齐身份、名称和排序，保留本地 ID、AI 配置及关联，并返回失败供用户核对/重试。恢复失败或进程中断时保留标记，后续读取标签树或写入前先恢复，不能把旧树当作已同步结果返回。外部主站编辑不参与本应用团队锁；各写实例须同时升级，旧实例应停写。

**不需要新增环境变量、主站授权交换或 user 服务发布，也无需 SQL / migration。** 自动打标更新后刷新页面即可使用现有主站布尔权限通信；主前端删除旧交换代码只是清理，不是本次自动打标修复的发布依赖。

隔离回归：`pnpm exec vitest run __test__/tag-management-auth.test.ts __test__/tag-auth-transport.test.ts __test__/tag-save-consistency.test.ts`。主前端用现有聚焦 Jest 配置验证 `components-app/OuterTagSetting/__tests__/permission-bridge.test.tsx`，覆盖与按钮相同的布尔结果、无凭据交换、既有管理角色及审核角色拒绝。真实操作仍需按管理/审核角色分别验证。

### 同步标签树导入与恢复

导入文件中的关键词、必打、互斥等配置由人工维护，导入后的显式节点及其祖先通过 `extra.configurationSource=import` 标记，后台不会为这些节点生成证据策略或自动降级策略。表格未提供的字段保留原值；缺少独立证据策略时仍沿用已有的确定性解析规则。配置导入在短事务中先锁行再合并最新 JSON，避免覆盖并发初始化或人工编辑的其他字段。

文件批量合并、覆盖导入及手动覆盖统一调用主仓 `import-tag-tree` 同步事务接口，不再通过环境变量切换，不回退旧的分批 `merge-tags` 导入链路。部署前需确认主仓接口、`mini-dam-script/src/main/resources/sql/000119.sql` 及企业开放网关转发已就绪。覆盖通过 `mode=overwrite` 在主仓同一事务复用同路径标签、创建缺失节点、删除文件中未包含的旧标签并写入回执；本地同步在主仓成功后以单一事务复用已有 ID 和配置，仅删除未包含的旧节点。新接口是同步请求，不新增后台导入任务。

启用后，一次最多 20000 个节点（包含父级），主仓在同一事务提交。本地补存按层级、每批最多 500 行进行；已有本地 ID 和未提供的配置保留，主仓 ID 以字符串映射到 slug。应用 HTTP 等待上限 75 秒；主仓事务上限 60 秒，需用真实数据库及网关验证最大规模耗时，不能把模拟测试视为容量承诺。

主仓请求号、原始节点载荷及成功结果保存在本项目 `TeamConfig` 的 `tag-tree-import:<载荷哈希>` 中。主仓提交后本地失败时保留 `remoteCommitted` 状态；重新导入同样的树，会补存本地，不再向主仓重复创建。请求超时且结果未知时保留 `pending`，再次提交相同请求号取得主仓幂等结果。`localSaved` 仅表示标签结构已补存，表格配置失败仍通过原导入失败行重试。成功后再次发起相同内容的独立导入会登记新请求号，以免误用已经被后续编辑或删除的历史结果。不要手动清理未完成回执。

标签导入与详情配置编辑的事务会递增 `TeamConfig.tagging-config-version`。队列下一批加载标签时核对版本，跨进程刷新标签树与候选索引；已在执行的预测继续使用其当前快照。旧写入入口仍有 30 秒 TTL 兜底。上述回执和版本复用现有 TeamConfig 表，无新增本地数据库迁移。

同一团队的整次表格标签导入（合并及覆盖）使用 `TeamConfig.tag-tree-import-owner` 互斥；预检可并行，正式导入从校验到配置回写完成只允许一个执行者。另一成员确认时立即提示“成员 xxxx 正在执行批量导入，请稍后刷新页面重试。”，保留预览及所选文件，不进入失败行列表。姓名取自已认证用户的本地成员记录，缺少姓名时使用成员标识。不同团队互不阻塞。

整次锁使用数据库时间、2 分钟租约和每 20 秒续租，并记录 startedAt/deadlineAt；单次导入最多执行 10 分钟，续租不能超过数据库记录的硬截止时间。升级前创建的旧锁缺少 deadlineAt 时按锁记录的 createdAt 加 10 分钟判定最大年龄，过期后可在重试时原子接管并换 token，不依赖旧进程停止续租。导入上下文中的上游请求（包括凭证交换与旧 merge-tags 接口）默认最多等待 75 秒，显式超时仍按调用方设置。达到整次时限后取消上游等待、停止续租，并拦截后续写入和逐行降级重试；租约清理最多等待 5 秒，失败交由租约过期恢复。正常结束或失败时只释放自己的锁。进程中断后租约到期可重新执行。各本地写入事务检查锁所有者并锁定租约行，失去租约的旧执行者不能恢复写入或释放新执行者的锁。此机制无新增数据库迁移，须所有应用写实例升级后才能提供完整保护；不覆盖直接 SQL 或其他未接入此入口的旁路写入。

回归测试 `__test__/tag-import-postgres.integration.test.ts` 可通过 `TAG_IMPORT_TEST_DATABASE_URL` 指定独立本地测试库运行；只接受 localhost/127.0.0.1 且数据库名以 `tag_import_test_` 开头的连接，测试会清空该测试库中的相关测试表，不能使用开发业务库或生产库。未指定时此组集成测试跳过。锁 SQL 的 advisory-lock 返回值显式转为 text，确保 Prisma 能解码；覆盖回执须明确返回 `mode=overwrite`，旧主仓未确认模式时客户端不会删除本地旧树。

标签树导入流程为“上传 → 文件预检及预览 → 选择合并/覆盖 → 确认执行”。预检只读取文件本身，校验层级、名称和配置，合并重复标签路径及匹配/排除关键词，并展示不阻塞导入的合并提示。其余问题行可在预览后确认跳过；只要仍有有效树节点，两种模式均允许继续导入。预检不查询现有标签树，切换模式不重新预检。CSV/XLSX 的「MuseDAM 标签 ID」导出 MuseDAM 的纯数字标签 ID，不导出本地数据库 ID、slug 或 `g/` 前缀；没有有效 MuseDAM ID 映射的本地活动标签会在导出时清理。导入时有 ID 的行按当前团队的 MuseDAM ID 定位已有标签（找不到时报错，不回退成本地 ID 或同名路径），无 ID 的行按完整路径新增或复用；合并保留其他旧标签，覆盖仅删除未出现在文件树中的旧标签。确认执行后仍会重新校验文件、核对当前数据及权限，并在团队互斥锁内写入。

## 标签性能与软删除

标签的历史审核、任务和特征库关联通过 `AssetTag.deletedAt` 保留，正常标签查询仅返回未删除记录。同名重建使用新 ID。启用前先应用 `20261106090000_tag_soft_delete_queue_poll` 并重新生成 Prisma Client；不能混用不识别软删除的旧应用实例。

队列现在会在单个任务结束后补领空槽，不等待同批最慢任务完成，并按活动任务数保留现有车道并发限制。

排查依据、批量写入与队列索引、实际本地测量、迁移兼容和未完成的环境 9 端到端验证见 [标签处理性能与软删除](docs/tagging-performance.md)。

### 特征推荐置信度门槛

品牌标识、商品、人物、IP 特征库页头的“推荐门槛”按当前团队保存，范围为 0–100 的整数。默认值分别为 75、80、60、80。保存后新任务使用新门槛；刷新历史待审核页时，复用保存的最终决策重新筛选特征，确认添加前再次校验。已审核记录保留审核快照。未保存最终决策的旧任务不能仅凭检索相似度恢复，需要重新打标。详见 [性能与兼容说明](docs/tagging-performance.md)。

### 商品 / IP 多图匹配策略

商品和 IP 的新增、编辑弹窗支持“平均值 / 最高值”，按条目保存到 `referenceMatchStrategy`，新建和历史条目均默认最高值。最高值取最匹配的参考图；平均值计算该条目全部有效图片向量的相似度，适合外观一致的样本。不同视角、造型、画风或局部参考图可能拉低平均分，通常应保持最高值。文字描述独立检索并取最高值，不参与图片平均；人物识别保持现有逻辑。

商品和 IP 图片、文字检索均先按身份及来源聚合，再应用分数门槛和候选数量限制，避免参考图多的条目挤占候选名额。平均值不会先过滤低分参考图；返回的参考图 ID 和 IP 局部特征信息仍来自最匹配的样本。策略影响后续候选召回，不修改 LLM 最终决策与团队推荐门槛，也不重新计算已保存的历史决策。

启用前应用 `20261116090000_product_ip_reference_match_strategy` 并生成 Prisma Client，web/worker 同步升级。迁移仅新增枚举和带默认值的字段，无需重建已有向量。独立本地 PostgreSQL 回归使用 `REFERENCE_MATCH_TEST_DATABASE_URL`，只允许 `localhost/127.0.0.1` 且库名以 `reference_match_test_` 开头；测试库需预装 pgvector，测试会创建最小表结构、执行本次迁移并清空自建数据，不能指向业务库，重跑应使用新建的测试库。

### 历史特征任务恢复（2026-11-07）

商品 `notes`（包含人工维护的昵称）与名称一起传入决策，分批时保留其他批次候选的名称、备注和区域作为消歧上下文。每批最多 5 个候选，并关闭决策模型思考模式。备注始终作为数据，不作为模型指令。

任一决策批次失败或存在未评估候选时，队列标记为 `FEATURE_RECOGNITION_FAILED`，保存诊断并停止应用本轮标签。历史部分失败结果在审核页显示“特征识别未完整完成”，不再静默当作未命中。每次处理前重新获取开放接口的素材、OCR 和路径；本地测试素材沿用本地输入。

`pnpm exec tsx scripts/resume-feature-rerun.ts` 默认只读预检原暂停批次。部署后先从测试页面重跑“绿茶牛奶水15ml_正面”，再添加 `--apply` 恢复。脚本要求最近 30 分钟内由工作进程生成的验证任务使用当前提示词、无部分失败、正确商品通过且错误“绿茶水”低于门槛；保留已审核、已删除、已有活动任务及较新成功结果的素材。新任务与原任务通过 `resumedQueueId` 关联，重复执行不会重复入队。原暂停记录不删除。

标签树导出会在当前团队的互斥锁和数据库事务内，删除没有有效 MuseDAM ID 映射的本地标签（包括当前展示层级之外的无映射节点），分批软删除并取消未完成的旧导入回执，在同一事务内更新配置缓存版本。成功导出的文件只含有 MuseDAM ID 的标签；编码或删除失败则整次回滚。无映射父节点下若有已映射子节点，导出会报错并保留所有标签，需先修复层级。清理仅依据本地 ID 映射，不向 MuseDAM 发起删除，也不实时核验远端标签是否仍存在；导出成功后页面刷新标签树并提示清理数量。

CSV/XLSX 导出中的匹配/排除关键词超过 30,000 字符时，按完整关键词拆为续行，避免表格软件的单元格长度限制。续行保留相同的 MuseDAM ID 和完整标签路径，并在「关键词续行」列标记为 `1`；其他配置只在首行输出。导入时校验续行与前一标签的 ID、路径一致后合并关键词，不把它当作重复标签；普通重复 ID 仍报错。请保留续行标记及行顺序，不要单独排序或删除续行。

AI 打标设置的「AI 识别设置」下提供图片、视频独立的「图像模式」开关，默认均关闭。图片继续使用现有 `TeamConfig.featureImageMode`；视频使用独立的 `featureVideoImageMode` JSON 布尔值，旧团队视频默认关闭，不继承旧图片开关。按团队隔离，无需新增字段或 migration。旧客户端保存其他设置时不覆盖未提供的视频配置。两项使用独立 Switch，始终完整展示开启/关闭的决策方式、积分及视频抽帧和计费规则。匹配测试页在右侧提供独立的「图像模式」开关，默认关闭，分别控制本次图片/视频测试，不读取或改写团队图像模式；选择仅在当前标签页会话中保存。新入队的正式打标任务将团队图像模式及对应积分保存到队列 extra 快照，测试任务则保存测试页明确选择的图像模式（未传时关闭）及对应积分，执行和重试沿用该快照；修改设置不影响已有快照的任务。无快照的历史任务仍在执行时读取团队当前设置；开启时特征决策模型接收源图和候选参考图，关闭时只使用文字证据，OCR 和向量检索仍会读取图像。开发分类页仍可用临时开关单次对比，不修改团队设置。

图片关闭图像模式每个素材 1 点、开启 2 点。视频关闭图像模式每个素材固定 1 点，与时长无关，计费帧数记为 1；开启时按提交时的时长每 2 秒计 1 个计费帧，向上取整、最少 1 帧、最多 8 帧，每帧 2 点，最多 16 点；时长未知或无效按 1 帧。计费帧是固定报价单位，不是实际采样/去重帧数；空白去重、缩略图回退和重试不重新定价。任务 extra 保存 `creditPricingVersion`、`creditFrameCount`、`creditDurationMs`、`creditCost`；已有任务沿用原快照和重复请求不扣点规则，不追溯补扣。

只读 `POST /api/tagging/credit-quote` 支持 `{ teamId, assetIds?: [...] }`，每次最多 100 个 ID。提供素材时读取 MuseDAM 元数据、不写素材或入队，返回去重后的总 `creditCost`、图片基础单价 `unitCreditCost`、视频基础单价 `videoUnitCreditCost`（关闭时每素材 1 点，开启时每帧 2 点；标签和元数据两类输出均未启用时为 0，管理员暂停返回 HTTP 409）及 `creditPricingVersion: "video-duration-v2"`；不提供素材时 `creditCost` 仍是图片基础单价。仅开启元数据自动填写也复用入队的启用条件与计费规则，不再返回零价；元数据能力查询失败返回 502。素材缺失或元数据查询失败返回 502，不按图片价猜测报价；素材存在但时长缺失按 1 帧。应用范围外仍可能计入预估，实际不入队时返回 0。主仓 material 批量询价分批传素材 ID 并汇总总价，扣点接受单任务 0–16 点。**先发布兼容新规则的主仓 material，再发布自动打标服务和 worker**，避免旧主仓拒绝高于 2 点的价格；无需 SQL、Prisma migration 或 api/common 私服发布。

历史待审核特征使用保存的模型分数按当前团队门槛重新筛选，无需重新调用模型；已审核记录继续保留原快照。

多品识别将 OCR 明确标记为整图无坐标文本，不把文字自动归属到某个商品；向模型补充跨批次的同区域竞争商品及逐区域检索分数，避免将最强一次检索支持复制到所有区域。评分要求区分同一品牌下的产品形态和明确命名的变体，不把 Shampoo 同时用于证明护发乳，不跨品牌借用 OCR。OCR 提示要求跳过无法辨认的文字。未新增 OCR 调用或数据库迁移；新评分需重新识别，旧待审核记录可直接按已保存分数收敛为区域最高分结果。

Logo 的正向包含说明（例如“素材中包含 HERA 文字的都需要识别到该特征”）不会自动变成文字必要条件；只有明确的排他配置才限制匹配范围。图形 Logo 应与上传的图形样本比较，不因 OCR 未读出品牌文字而被排除，也不能仅凭商品品牌或通用字母形状自动命中。Logo 参考对照图使用有容量上限的短时缓存，样本增删替换后重新生成；任一样本读取失败时保留未完整评估状态，不静默丢弃该样本。无需新增数据库迁移。

Logo 成本控制：纯 Logo 决策批次仅保留 Logo 的候选与跨批次上下文，使用精简的 Logo 提示词，不附带商品规格和多品竞争规则；混合/商品批次保留原有商品决策规则。上传样本的对照图最长边限制为 768 像素，保留全部样本并按样本数调整布局；不向模型发送无助于判断的内部参考图片 UUID，不增加复核模型调用或 OCR 调用。

## AI 自动填写元数据字段

支持单选、多选、级联和复选框，与标签使用同一次队列任务及现有识别/匹配设置。字段开关独立且默认关闭；只处理已入库素材，只填空字段，保留既有人工、AI 与联动值。匹配测试及审核均包含字段结果。主站确认写入或明确跳过后，建议进入「已采纳」；跳过时保留原建议并标记「未应用」，悬停可查看主站回执中的字段原因。写入失败、没有明确回执时仍可在待处理列表重试。字段状态通过现有开放接口按页读取，明确停用与删除或不可见分别标识。

启用前须部署主站元数据 AI 开放接口、来源列和方法登记，并执行本项目新增 Prisma 迁移；确认所有元数据写实例均已升级，再开启字段引擎。回滚前先关闭字段引擎，保留字段值；恢复时保守处理旧 writer 期间编辑过的来源，避免误将人工值识别为 AI 值。

代码位置、SQL 顺序、实际验证、测试命令及尚未执行的真实环境验收见 [元数据自动填写交付记录](docs/metadata-ai-delivery.md)。

### 本地连接指定测试环境

`MUSEDAM_API_ENV_TAG=version-env-09` 为所有服务端 MuseDAM API 调用附加 `x-asm-prefer-tag`，未配置时不附加。主站须使用相同环境标记，并将本地打标嵌入地址设为 `http://localhost:3001`。数据库使用独立本地开发库；不要直接对现有远端库执行迁移。2026-11-06 已在本地 3001 启动、独立开发库完成全量迁移且内嵌队列运行；主站本地 3000 到达测试登录页，登录后的真实团队链路尚待验证。


队列图像模式使用同任务纯文本兜底：共享抽帧、OCR、检测与检索，候选就绪后并行进行文本决策和图像决策；图像分支（含参考图准备）限时 90 秒，文本分支限时 60 秒。图像分支失败/超时使用文本结果，完整的 `no_match` 不回退。开启图像模式时图片/视频特征总预算分别为 240/360 秒，关闭时仍为 150/240 秒，均受整任务剩余时间及 30 秒收尾余量约束。诊断保存实际采用模式、回退原因和阶段耗时，模型调用分支独立计量；不新建任务、不增加团队扣点。详细约定及历史任务观测见 [性能说明](docs/tagging-performance.md#2026-11-16图像决策与同任务纯文本兜底)。


视频特征队列从总预算中为候选准备与决策预留时间。逐帧检索超时后使用已完成帧继续判断；没有可用帧时尝试缩略图。覆盖不完整仍可在审核页补跑，已有普通标签继续保留。视频商品和 Logo 的图像判定需标出支持帧，纯文本判定需核对实际名称或 Logo 目录规则。向量相似度只用于召回。总预算、扣点规则不变。

视频混合抽帧（无需媒体服务发布或新增环境变量）：本仓先探测 PATH 中的 ffmpeg/ffprobe；缺失或本地解码槽忙时直接使用原媒体服务接口。不修改 Dockerfile.prod 的依赖，实际镜像无工具时维持均匀采样。工具可用时串行下载最多 128 MiB，整体本地尝试限时 45 秒，下载限时 15 秒；视频超过 10 分钟或元数据不合法则回退。低分辨率 8 fps 扫描转场，扫描限时 10 秒，失败用本地均匀采样。镜头中点与均匀采样合并，间隔至少 0.25 秒，最多 12 帧；最终仍最多 8 帧检测、4 帧模型 OCR，计费规则及快照不变。诊断 video.sampling 记录实际策略、耗时与回退原因；此改动不保证无 FFmpeg 的环境获得转场采样提升。开发对照运行 `pnpm exec vitest run __test__/hybrid-video-frames.test.ts`，仅本地合成视频，不调用付费模型；覆盖率指目标镜头进入检测帧，不能代替商品识别准确率验收。

标签恢复遇到主站返回本地已软删除的 ID 时，管理页展示带提示的本地只读树，保留恢复标记。应用管理员可用当前团队登录态（必须有 x-auth-token）访问 `GET /api/tags/conflicts`，核对主站与本地 ID、冲突路径、删除时间、同 ID 活动记录及待恢复时间。该接口不接受切换团队参数，不执行同步。诊断期间两端可能仍有变化，修复前需重新核对。

主站按团队层级裁剪标签树。未返回四级且原三级父节点身份未变时，同步保留其本地四级子节点。主站明确因已有同父同名标签拒绝原子导入时，返回原失败信息并结束本次操作，不启动全树对齐；超时等未知结果仍走原恢复流程。

仅当已通过主站日志核实原子导入在写入前被拒绝，且已核对四级标签被隐藏后误删时，兼具应用管理员和当前团队标签管理权限的操作员可用 `POST /api/tags/conflicts` 修复。传入 GET 返回的 teamId、teamSlug、pendingSince、冲突记录共同的 deletedAt、完整本地 ids 数组和日志中的 rejectedRequestId。服务端重新拉取主站树，核对团队、全部冲突、四级路径和祖先身份，事务内取消对应待处理回执、恢复原行、清理对应待恢复标记并刷新缓存版本。409 时重新核对，禁止盲重试。不得用于提交结果未知的请求或普通删除。不会编辑主站或清除本地其他标签。
