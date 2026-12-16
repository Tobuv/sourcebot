# NexusCode 更新日志

NexusCode 自己的版本记录（1.x）。同目录下的 `CHANGELOG.md` 是上游 Sourcebot 的更新日志（4.x），合并上游时保持原样。

每个版本的 Docker 镜像包、校验文件和 `docker-compose.prod.yml` 见 [GitHub Releases](https://github.com/Tobuv/sourcebot/releases)。1.3.0 之前的版本说明也在那里。

- [未发布](#未发布)
- [从 1.2.2 升级到 1.4.0](#从-122-升级到-140)
- [1.4.0 - 2026-12-12](#140---2026-12-12)
- [1.3.0 - 2026-12-11](#130---2026-12-11)

## 未发布

已提交到 `feat/deep-search`，还没有打包发布。**有 1 个数据库结构迁移**（`20261216120000_deep_search_deep_mode`：新增子任务批次和条目两张表，问题新增模式和两个暂停状态，指引新增仓库来源字段，成员权限新增深度模式），首次启动时自动执行，升级前请先备份数据库。新增的环境变量和配置项都可选，都有默认值。

### 大范围跨仓库排查
面向“上百个仓库里同一逻辑是否实现一致”这类需要逐个仓库判断的问题（例如同名指标的计算口径）。

- **深度模式**：提问时打开 **深度模式**（REST API 和 MCP 的 `deepsearch` 工具传 `mode: "deep"`）。预算大得多：默认 400 步、300 万 token、1 小时研究时间，等待子任务和确认的时间不计入。默认只有所有者能用，可在 设置 → 深度搜索 按角色或成员开放。
- **子任务（`fan_out`）**：深度模式下，智能体可以把条目清单（例如每个仓库一条，最多 1000 条）交给一批子智能体并行处理。每个子智能体只能只读访问它那一条的仓库，按统一的任务说明填写指定字段，并给出读过的文件和行号作为证据。结果导出为 CSV 和 JSON，主智能体只拿到统计和文件，不会被几百条结果撑满上下文。默认每个实例并发 8 条，失败自动重试，每条单独限 token。
- **确认检查点**：同一个问题里未经确认的条目累计超过 10 条时，先试跑 5 条，然后暂停，显示计划、试点结果和剩余条目的预估 token、时长、配额和费用。可以选 **继续全部**、**提意见后调整** 或 **取消（不跑了）**，24 小时没有确认按取消处理。拆成多个小批次也会累计，不能绕过确认；5 条以内的小批次超过累计阈值时，不试跑，直接等确认。也可以通过 `POST /api/v1/deepsearch/conversations/{id}/approval` 确认。运行中会显示每一条的进度，停止问题会跳过还没跑完的条目。
- **配额**：子任务每条按 0.05 次计入配额，跳过的条目不计。等待确认的问题不占同时运行的名额，确认继续时才检查。
- **大范围搜索更可靠**：沙箱新增 `sb.searchAll`，按仓库分批取全量结果（最多 5 万条），并报告被截断或搜索失败的仓库；搜索结果会标明是否完整，智能体不再在结果被截断时声称“全部覆盖”。范围很大时提示词里只写仓库数量；`list_repos` 只列出会话范围内的仓库。
- **中断后自动续跑**：问题运行中 Web 服务重启或崩溃，会从最后一步继续，不再直接失败（最多续跑 2 次）。

### 指引和技能
- **从仓库加载指引和技能**：全局（config.json 的 `deepSearch.source`）、工作区、个人三级都可以指定一个仓库（可选目录和分支/标签）。仓库里的 `AGENTS.md` 接在该级指引后面，`skills/<名称>/SKILL.md` 和 `.agents/skills/<名称>/SKILL.md` 作为技能，仓库重新索引后自动生效。看不到这个仓库的成员不会用到它。设置页会显示读取到的提交、`AGENTS.md` 长度、技能列表和问题。
- **内置技能「跨仓库实现一致性核查」**（`cross-repo-consistency-check`）：盘点候选实现 → 用一批子任务逐个仓库提取公式、过滤条件、时间口径、单位精度和数据源 → 横向对比并复核差异 → 按固定结构输出结论。工作区可以“复制并修改”定制。
- **用 `/技能名` 显式调用**：在问题里写 `/名称`，该技能会在开始前直接加载。网页、API、MCP、Slack 都支持。
- 设置 → 技能 新增“来自仓库”和“内置”两组，同名技能按 内置 < 全局仓库 < 工作区仓库 < 工作区 < 个人仓库 < 个人 的顺序替换。

### 改进和修复
- **缓存命中的 token 打折计入单个问题的 token 上限**：按十分之一计（价格也大约是十分之一）。1.4.0 里缓存命中按全额计入，60 万的上限对长任务偏紧，复杂问题可能过早被要求作答。
- **引用其他会话时保留最新的几轮**：被引用的会话很长时，1.4.0 会截掉末尾，也就是最新的几轮问答。现在改为省略最早的几轮（只列出这几轮的问题），保留最新的几轮。
- **用量页能算出成员个人模型的费用**：1.4.0 只能查到查看者自己能看到的模型，其他成员在 设置 → 模型 里加的个人模型即使设了价格，也会算作“未设置价格”。
- **失败或取消的问题也显示 token 用量和估算费用**（问题详情里，鼠标移到 token 数上）。

### 测试工具
- `scripts/deepSearchEval/`：生成 1 个指引仓库和 11 个埋了口径差异的报表仓库，并给深度搜索的核查结果打分（找全率、误报、指引是否生效）。用法见该目录的 README。

## 从 1.2.2 升级到 1.4.0

可以直接从 1.2.2 升级到 1.4.0，不需要先装 1.3.0。两个版本的数据库迁移会在首次启动时依次自动执行。

### 升级前要知道的
- **数据库有 6 个结构迁移，执行后不能直接退回 1.2.2**，要回退只能恢复升级前的备份（见下文“回退”）。
- **原来的问答（Ask）被深度搜索取代**。历史对话会在首次启动后自动迁移，不需要手动操作，但有这些变化：
  - 问答的附件和图片不再支持，迁移时只保留问题文字；点赞点踩已移除。
  - 原来公开的对话会转为分享链接，但**链接分享默认关闭**，要在 设置 → 深度搜索 里打开后才能用。
  - `/chat/...` 旧链接会自动跳转到迁移后的会话。
- **MCP 的 `ask_codebase` 和 `list_language_models` 工具已移除**。用这两个工具的 MCP 客户端要改用 `deepsearch` 等新工具（见 1.3.0）。
- MCP 的 `glob` 和 `list_tree` 默认返回条数调小为 50 条、200 条，需要更多结果时请显式传入条数。
- **不需要改 `.env` 和 config.json**：新增的配置项和环境变量都是可选的，都有默认值。
- HTTPS 部署包（Caddy）与 1.2.2 相同，不用改；深度搜索的实时进度（SSE）可以直接通过它转发。

### 升级步骤
在放 `docker-compose.prod.yml` 的目录里执行：

```bash
# 1. 备份数据库（必做）
docker compose -f docker-compose.prod.yml exec postgres pg_dumpall -U postgres > nexuscode-backup-$(date +%Y%m%d).sql
ls -lh nexuscode-backup-*.sql   # 确认备份文件不是空的

# 2. 校验并载入新镜像
sha256sum -c nexuscode-1.4.0.tar.gz.sha256
docker load < nexuscode-1.4.0.tar.gz

# 3. 把 docker-compose.prod.yml 里的 image 改为 nexuscode:1.4.0
#    （1.4.0 附带的文件只多了几行注释掉的 Slack 设置；自己改过的 compose 文件只改 image 这一行即可）
sed -i 's/image: nexuscode:1.2.2/image: nexuscode:1.4.0/' docker-compose.prod.yml

# 4. 启动
docker compose -f docker-compose.prod.yml up -d
```

如果你在 1.2.2 镜像基础上加过公司根证书（`FROM nexuscode:1.2.2`），先把 `FROM` 改为 `nexuscode:1.4.0` 重新构建，再在第 3 步使用你构建出的镜像名。

### 升级后检查
```bash
# 6 个迁移是否执行成功，深度搜索后台任务是否启动，问答对话是否迁移完
docker compose -f docker-compose.prod.yml logs sourcebot 2>&1 | grep -E "Applying migration|All migrations|Deep Search worker started|Ask chat"
```
应能看到：
- `20261209120000_add_deep_search` 到 `20261212120000_deep_search_token_cost` 共 6 个迁移；
- `Deep Search worker started`；
- `Migrated N Ask chat(s) to Deep Search`（没有历史对话时可能没有这一行）。

然后在页面上确认：
1. 导航栏里“问答”已换成“深度搜索”，打开后能看到迁移过来的历史会话；
2. 问一个简单问题，能看到实时进度并得到回答；
3. 打开一个旧的 `/chat/...` 链接，会跳转到对应会话。

### 升级后建议设置
- **设置 → 深度搜索**：
  - 常规：确认各角色的权限（默认所有者和成员都能用，访客不能用）；以前有公开的问答对话，就打开“链接分享”。
  - 配额：按需限制每人每小时/天/周/月能问几次（默认不限）。
- **模型**：
  - 在 config.json 里给一个便宜的模型加 `"deepSearchRole": "fast"`，代码定位子智能体和标题生成会用它。
  - 给模型填上价格（设置 → 模型 → 编辑 → 价格，或 config.json 的 `pricing`），用量页就能看到估算费用。
- **限额**：每个问题默认最多 150 步、60 万 token、15 分钟，可以用 `DEEPSEARCH_MAX_STEP_COUNT`、`DEEPSEARCH_MAX_TOKENS`、`DEEPSEARCH_MAX_DURATION_MS` 调整。
- **Slack（可选）**：设置 `DEEPSEARCH_SLACK_BOT_TOKEN` 和 `DEEPSEARCH_SLACK_SIGNING_SECRET` 并取消 compose 文件里那两行的注释，详见文档 `features/deep-search/slack`。

### 回退到 1.2.2
迁移后的数据库 1.2.2 不能直接使用，只能恢复升级前的备份。备份之后产生的数据（新的深度搜索会话等）会丢失。

```bash
docker compose -f docker-compose.prod.yml down
docker volume ls | grep postgres_data            # 找到数据库卷名，通常是 <目录名>_postgres_data
docker volume rm <上一步找到的卷名>
sed -i 's/image: nexuscode:1.4.0/image: nexuscode:1.2.2/' docker-compose.prod.yml
docker compose -f docker-compose.prod.yml up -d postgres
docker compose -f docker-compose.prod.yml exec -T postgres psql -U postgres < nexuscode-backup-YYYYMMDD.sql
docker compose -f docker-compose.prod.yml up -d
```
恢复时出现 `role "postgres" already exists` 属正常，可以忽略。

## 1.4.0 - 2026-12-12

本版本主要是降低深度搜索的成本，并能看到每次深度搜索大概花了多少钱。**有数据库结构变更**，升级前请先备份。

### 成本优化
用同样的问题对比（deepseek-flash 模型）：

| 问题 | 1.3.0 | 1.4.0 |
|---|---|---|
| 某个命令如何建立隧道（跨多个文件追调用链） | 30 步 / 127 万 token | 17 步 / 44 万 token |
| 统计所有仓库的 TODO/FIXME 并导出 CSV 和图表 | 16 步 / 51 万 token | 11 步 / 19 万 token |
| 两个仓库分别定位启动入口并对比 | 5 步 / 31 万 token | 9 步 / 30 万 token |
| 搜索 `func main` 列出入口文件 | 10 步 / 13 万 token | 9 步 / 15 万 token |

复杂问题的 token 降了六成多，简单问题变化不大；回答质量没有下降。每个问题只对比了一次，模型每次的路线不同，结果会有波动。

- **更早压缩上下文**：对话超过约 3.2 万 token 后，较早的工具输出换成简短摘要（读过哪个文件第几行、搜索结果的前几行）。可用 `DEEPSEARCH_CONTEXT_COMPACTION_TOKENS` 调整。
- **工具输出更小**：单次输出上限从 6 万字符降到 2 万；重复读取仍在上下文里的同一段代码时，不再重发全文。
- **更少的步数**：智能体把互相独立的查询放在同一步里并行执行，需要多次搜索的定位工作交给代码定位子智能体。
- **单个问题默认 token 上限从 400 万降到 60 万**（`DEEPSEARCH_MAX_TOKENS`），用到 85% 时自动开始作答。

### 估算费用
- 记录模型的**缓存命中 token**（如 DeepSeek、Anthropic 的提示词缓存）。实测长任务有 85%–91% 的输入命中缓存。
- 给模型设置价格后可以看到估算费用：
  - **设置 → 深度搜索 → 用量**：总费用、缓存命中率，按入口、模型、用户分的费用；
  - 每个问题的详情里（鼠标移到 token 数上）。
- 价格按每 100 万 token 填写；缓存命中价格不填时按输入价格算，币种默认 USD。可以在 **设置 → 模型** 里填，也可以在 config.json 的模型配置里加：
  ```json
  "pricing": { "currency": "USD", "input": 0.28, "cachedInput": 0.028, "output": 0.42 }
  ```
  上面的数字只是示例，请按所用模型的实际价格填写。
- 费用按当前设置的价格估算，改价格后历史问题的估算也会变。升级前的问题没有记录缓存命中，估算会偏高。

### 需要注意
- `glob` 和 `list_tree` 工具的默认返回条数调小为 50 条、200 条，MCP 客户端也会受影响。
- 如果你把 `DEEPSEARCH_MAX_TOKENS` 设成了更大的值，升级后仍以你的设置为准。

### 数据库迁移
- `20261212120000_deep_search_token_cost`：深度搜索问题和用量记录新增缓存命中 token、按模型分的用量。

## 1.3.0 - 2026-12-11

**有数据库结构变更**，升级前请先备份。

### 新增：深度搜索（Deep Search），取代原来的问答（Ask）
用自然语言提出复杂问题，智能体会自己规划、跨仓库搜索代码、阅读文件、查看提交历史，最后给出带代码引用的回答。

- **后台运行**：关掉页面也会继续研究，再打开能看到进度；可以随时停止，已有进展会保留。
- **展示过程**：每一步工具调用都能展开查看，回答下方列出执行过的搜索和读过的文件。
- **追问和引用**：可以在同一会话里追问；在问题里粘贴另一个会话的链接，智能体会先读那个会话。
- **代码定位子智能体**：在单个仓库里快速定位相关文件和行号，多个仓库可以同时查。
- **批量分析**：统计、清单类问题在沙箱里批量处理，可以导出 CSV、JSON、SVG 图表等文件，追问时还能读回来。
- **三级指引**：可以给智能体设置常驻要求（类似 AGENTS.md），分全局（config.json 的 `deepSearch.guidance`）、工作区、个人三级。
- **搜索范围**：@ 仓库或文件时，你最近提交过的仓库排在前面；可以设置新会话默认使用哪些仓库。
- **分享**：会话可以生成分享链接（默认关闭，需要在设置中开启），查看者必须有会话涉及的所有仓库的权限。

### 新增：管理和额度（设置 → 深度搜索）
- 开关深度搜索；按角色设置“查看”和“运行”两种权限，也可以单独给某个成员设置。
- 额度：限制每人每小时、每天、每周或每月能问几次，可以重置某个成员的用量。
- 用量统计：次数、token、活跃人数、平均耗时，按入口、模型、成员分布。

### 新增：在其他工具里使用深度搜索
- **REST API**：`/api/v1/deepsearch/*`，可以创建会话、追问、取消，订阅实时进度，下载导出的文件。
- **MCP**：新增 `deepsearch`、`deepsearch_read`、`deepsearch_list`、`code_finder` 四个工具。原有的 `/api/mcp` 提供全部工具；新增的 `/api/mcp/deepsearch` 只提供这四个。config.json 的 `mcp.tools.disabled` 可以禁用任意工具。
- **Slack 机器人（可选）**：在频道里 @ 机器人提问，系统按 Slack 邮箱对应到 NexusCode 账号，以这个人的身份运行，回答发到 thread 里。

### 变化：原来的问答（Ask）
- 升级后首次启动时，原来的问答对话会自动迁移为深度搜索会话；`/chat/...` 旧链接会自动跳转。
- 公开的对话会转为分享链接，需要在 设置 → 深度搜索 开启分享后才能用。
- 问答的附件和图片不再支持，迁移时只保留问题文字；点赞点踩已移除。
- MCP 的 `ask_codebase` 和 `list_language_models` 已移除，改用上面的深度搜索工具。

### 配置
- config.json 的模型可以加 `"deepSearchRole": "main" | "fast"`：`fast` 模型用于代码定位子智能体和标题生成。
- 新增可选环境变量：`DEEPSEARCH_WORKER_ENABLED`、`DEEPSEARCH_WORKER_CONCURRENCY`、`DEEPSEARCH_MAX_CONCURRENT_RUNS_PER_USER`、`DEEPSEARCH_MAX_STEP_COUNT`、`DEEPSEARCH_MAX_DURATION_MS`、`DEEPSEARCH_MAX_TOKENS`、`DEEPSEARCH_ANSWER_PHASE_THRESHOLD`、`DEEPSEARCH_SLACK_BOT_TOKEN`、`DEEPSEARCH_SLACK_SIGNING_SECRET`。

### 数据库迁移
- `20261209120000_add_deep_search`：深度搜索的会话、问题、导出文件、指引、配额、权限等表。
- `20261210120000_add_deep_search_legacy_chat_id`：记录由哪个问答对话迁移而来。
- `20261210130000_deep_search_grant_optional_entitlement`：删除配额后，原来分到这个配额的成员改用默认配额。
- `20261210140000_deep_search_default_scopes`：用户的默认搜索范围。
- `20261210150000_deep_search_usage_events_and_slack`：MCP 调用等非提问的用量记录、Slack thread 与会话的对应关系。

问答的 `Chat`、`ChatAccess` 表在 1.3.0 和 1.4.0 中保留未删（数据已迁移），计划在之后的版本删除。
