# NexusCode 更新日志

NexusCode 自己的版本记录（1.x）。同目录下的 `CHANGELOG.md` 是上游 Sourcebot 的更新日志（4.x），合并上游时保持原样。

每个版本的 Docker 镜像包、校验文件和 `docker-compose.prod.yml` 见 [GitHub Releases](https://github.com/Tobuv/sourcebot/releases)。1.3.0 之前的版本说明也在那里。

- [从 1.2.2、1.4.0 或 1.5.0 升级到 1.6.0](#从-122140-或-150-升级到-160)
- [1.6.0 - 2026-12-18](#160---2026-12-18)
- [1.5.0 - 2026-12-16](#150---2026-12-16)
- [1.4.0 - 2026-12-12](#140---2026-12-12)
- [1.3.0 - 2026-12-11](#130---2026-12-11)

## 从 1.2.2、1.4.0 或 1.5.0 升级到 1.6.0

1.6.0 没有数据库迁移：从 1.5.0 升级只需换镜像，回退时换回 1.5.0 的镜像即可。

也可以从 1.2.2 或 1.4.0 直接升级到 1.6.0，不需要先装中间的版本，1.3.0 到 1.5.0 的数据库迁移会在首次启动时依次自动执行。下面标着“从 1.2.2 或 1.4.0 升级时”“从 1.2.2 升级时”的内容，从 1.5.0 升级可以跳过。

### 升级前要知道的
- **不需要改 `.env` 和 config.json**：新增的环境变量都是可选的，都有默认值；1.6.0 没有新增配置项。
- 不配置也能搜其他分支：没建索引的分支、标签和提交，深度搜索和 MCP 会用 git 实时检索。常用的发布分支和版本标签建议在 config.json 的连接里用 `revisions` 建索引，搜索更快，也不受实时检索的限制（见下文 1.6.0 的“配置要建索引的分支和标签”）。
- 实时检索在 NexusCode 容器里运行 `git grep`，每次搜索最多同时检索 4 个仓库，每个仓库最多 20 秒。
- HTTPS 部署包（Caddy）与 1.2.2 相同，不用改；深度搜索的实时进度（SSE）可以直接通过它转发。
- 从 1.2.2 或 1.4.0 升级时还要注意：
  - **数据库有结构迁移**（从 1.2.2 升级共 7 个，从 1.4.0 升级 1 个），执行后不能直接退回旧版本，要回退只能恢复升级前的备份（见下文“回退”）。
  - **深度模式默认只有所有者能用**。要让成员也能用，在 设置 → 深度搜索 → 常规 里打开“成员 深度模式”，或在“成员”标签里给个别成员打开。
  - 深度模式的子任务会同时调用模型，每个实例默认最多 8 个并发（`DEEPSEARCH_FANOUT_CONCURRENCY`）。模型服务商限流比较严时，可以调小。
- 从 1.2.2 升级时还要注意：
  - **原来的问答（Ask）被深度搜索取代**。历史对话会在首次启动后自动迁移，不需要手动操作，但有这些变化：
    - 问答的附件和图片不再支持，迁移时只保留问题文字；点赞点踩已移除。
    - 原来公开的对话会转为分享链接，但**链接分享默认关闭**，要在 设置 → 深度搜索 里打开后才能用。
    - `/chat/...` 旧链接会自动跳转到迁移后的会话。
  - **MCP 的 `ask_codebase` 和 `list_language_models` 工具已移除**。用这两个工具的 MCP 客户端要改用 `deepsearch` 等新工具（见 1.3.0）。
  - MCP 的 `glob` 和 `list_tree` 默认返回条数调小为 50 条、200 条，需要更多结果时请显式传入条数。

### 升级步骤
在放 `docker-compose.prod.yml` 的目录里执行：

```bash
# 1. 备份数据库和 config.json（从 1.2.2 或 1.4.0 升级时必做，从 1.5.0 升级也建议做）
docker compose -f docker-compose.prod.yml exec postgres pg_dumpall -U postgres > nexuscode-backup-$(date +%Y%m%d).sql
ls -lh nexuscode-backup-*.sql   # 确认备份文件不是空的
cp config.json config.json.bak-$(date +%Y%m%d)   # 回退时要换回这份配置

# 2. 校验并载入新镜像
sha256sum -c nexuscode-1.6.0.tar.gz.sha256
docker load < nexuscode-1.6.0.tar.gz

# 3. 把 docker-compose.prod.yml 里的 image 改为 nexuscode:1.6.0
#    （1.6.0 附带的文件与 1.4.0、1.5.0 相同，只有 image 行不同，比 1.2.2 只多了几行注释掉的 Slack 设置；自己改过的 compose 文件只改 image 这一行即可）
sed -i -E 's/image: nexuscode:1\.(2\.2|4\.0|5\.0)/image: nexuscode:1.6.0/' docker-compose.prod.yml
grep "image: nexuscode" docker-compose.prod.yml   # 确认已改为 1.6.0

# 4. 启动
docker compose -f docker-compose.prod.yml up -d
```

如果你在旧镜像基础上加过公司根证书（例如 `FROM nexuscode:1.5.0`），先把 `FROM` 改为 `nexuscode:1.6.0` 重新构建，再在第 3 步使用你构建出的镜像名。

### 升级后检查
```bash
# 迁移是否执行成功，深度搜索的两个后台任务是否启动，问答对话是否迁移完
docker compose -f docker-compose.prod.yml logs sourcebot 2>&1 | grep -E "Applying migration|All migrations|No pending migrations|Deep Search worker started|Fan-out worker started|Ask chat"
```
应能看到：
- 迁移：从 1.5.0 升级没有要执行的迁移（`No pending migrations to apply.`）；从 1.4.0 升级是 `20261216120000_deep_search_deep_mode` 这 1 个；从 1.2.2 升级是 `20261209120000_add_deep_search` 到 `20261216120000_deep_search_deep_mode` 共 7 个；
- `Deep Search worker started` 和 `Fan-out worker started`；
- 从 1.2.2 升级时还有 `Migrated N Ask chat(s) to Deep Search`（没有历史对话时可能没有这一行）。

然后在页面上确认：
1. 导航栏有“深度搜索”，打开后能看到历史会话（从 1.2.2 升级时是迁移过来的问答对话）；
2. 问一个简单问题，能看到实时进度并得到回答；
3. 问一个指定分支的问题，例如“<仓库> 的 <分支> 分支上 X 是怎么实现的”：步骤里显示分支名（没建索引的分支还标着“未建索引，实时检索”），回答里的引用打开的是这个分支上的文件；
4. 用所有者账号登录时，输入框里有“深度模式”按钮；设置 → 技能 里有“内置”一组；
5. 从 1.2.2 升级时：打开一个旧的 `/chat/...` 链接，会跳转到对应会话。

### 升级后建议设置
- **分支和标签**：把常用的发布分支和版本标签加到 config.json 连接的 `revisions` 里（见下文 1.6.0），改完等下一次同步和索引即可，不用重启。
- **设置 → 深度搜索**：
  - 常规：确认各角色的权限（默认所有者和成员都能提问，深度模式只有所有者能用，访客都不能用）；以前有公开的问答对话，就打开“链接分享”。
  - 配额：按需限制每人每小时/天/周/月能问几次（默认不限）。深度模式的子任务每条按 0.05 次计入。
  - 指引：可以填一个仓库，从里面的 `AGENTS.md` 和 `skills/` 加载团队约定和技能（例如指标的标准口径）。
- **模型**：
  - 在 config.json 里给一个便宜的模型加 `"deepSearchRole": "fast"`，代码定位、子任务和标题生成会用它。
  - 给模型填上价格（设置 → 模型 → 编辑 → 价格，或 config.json 的 `pricing`），用量页和子任务的确认卡片就能显示估算费用。
- **限额**：每个问题默认最多 150 步、60 万 token、15 分钟（`DEEPSEARCH_MAX_STEP_COUNT`、`DEEPSEARCH_MAX_TOKENS`、`DEEPSEARCH_MAX_DURATION_MS`）；深度模式默认 400 步、300 万 token、1 小时（`DEEPSEARCH_DEEP_*`）；子任务的限制见 `DEEPSEARCH_FANOUT_*`。
- **Slack（可选）**：设置 `DEEPSEARCH_SLACK_BOT_TOKEN` 和 `DEEPSEARCH_SLACK_SIGNING_SECRET` 并取消 compose 文件里那两行的注释，详见文档 `features/deep-search/slack`。

### 回退
**从 1.5.0 升级的**：1.6.0 没有改数据库，也没有新增配置项，换回 1.5.0 的镜像即可，数据都保留，`.env` 和 config.json 不用换：

```bash
sed -i 's/image: nexuscode:1.6.0/image: nexuscode:1.5.0/' docker-compose.prod.yml
grep "image: nexuscode" docker-compose.prod.yml   # 确认已改为 1.5.0
docker compose -f docker-compose.prod.yml up -d
```
在 1.6.0 里产生的会话，回退后在 1.5.0 里也能打开，只是 `list_branches` 这一步不显示，带分支的引用不能跳转。

**从 1.2.2 或 1.4.0 升级的**：迁移后的数据库旧版本不能直接使用，只能恢复升级前的备份。备份之后产生的数据（新的深度搜索会话等）会丢失。config.json 也要换回升级前的那份：旧版本不认识新增的配置项（例如 `deepSearch`、`deepSearchRole`、`pricing`），会报 `Config file ... is invalid` 并不断重启。

```bash
docker compose -f docker-compose.prod.yml down
docker volume ls | grep postgres_data            # 找到数据库卷名，通常是 <目录名>_postgres_data
docker volume rm <上一步找到的卷名>
sed -i 's/image: nexuscode:1.6.0/image: nexuscode:1.2.2/' docker-compose.prod.yml   # 换成升级前的版本，1.2.2 或 1.4.0
cp config.json.bak-YYYYMMDD config.json            # 换回升级前备份的配置
docker compose -f docker-compose.prod.yml up -d postgres
# 新数据库要初始化几秒，等出现 accepting connections 再恢复，否则会因为连不上数据库而恢复失败
until docker compose -f docker-compose.prod.yml exec -T postgres pg_isready -h 127.0.0.1 -U postgres; do sleep 2; done
docker compose -f docker-compose.prod.yml exec -T postgres psql -U postgres < nexuscode-backup-YYYYMMDD.sql
# 确认已恢复：应输出大于 0 的数字。如果报 relation "User" does not exist，说明没有恢复成功，不要启动，从第一条命令重新做
docker compose -f docker-compose.prod.yml exec -T postgres psql -U postgres -Atc 'select count(*) from "User"'
docker compose -f docker-compose.prod.yml up -d
```
恢复时出现 `role "postgres" already exists` 属正常，可以忽略。

## 1.6.0 - 2026-12-18

本版本主要是**深度搜索能搜任意分支、标签和提交**，并修复了比较差别很大的两个版本时服务内存耗尽的问题。**没有数据库结构变更**，从 1.5.0 升级只需换镜像。

### 深度搜索：搜索任意分支、标签和提交
在问题里写明分支、版本或提交即可，例如“release/2.3 分支上重试是怎么实现的”“v2.12.0 到 v2.13.0 之间 X 改了什么”“这个修复合进了哪些版本”。不写时和以前一样，搜默认分支。

- **任何版本都能搜**：
  - 建了索引的分支和标签走索引，分支名精确匹配：`release/2.3` 不会再命中 `release/2.3-hotfix`。
  - 没建索引的分支、标签和提交，自动用 git 实时检索，结果里会注明。
  - 不再出现“分支没建索引，所以显示没有匹配”的情况。
  - 仓库里没有这个版本时，会明确说明，并列出是哪些仓库。
- **新工具 `list_branches`**：
  - 列出仓库的分支和标签，可以按名称（支持 `release/*` 这类通配）、只看分支或只看标签、`containsCommit`（包含某个提交）过滤。
  - 返回每个分支或标签的最新提交、时间、是否默认分支、是否建了索引。
  - 深度搜索和 MCP（`/api/mcp`）都能用。
- **提交搜索支持 `rev:*`**：搜所有分支和标签的提交历史。配合 `list_branches` 的 `containsCommit`，可以回答“这个修复合进了哪些分支和版本”。
- **符号查找支持分支**：`find_symbol_definitions` / `find_symbol_references` 新增 `ref` 参数，不再只能查默认分支。没建索引时：
  - 引用：按整词匹配，所以也会匹配注释和字符串。
  - 定义：在包含该词的文件里（最多 200 个）用 universal-ctags 提取，镜像里已经带了 universal-ctags。
- **回答里的引用带分支**：
  - 格式是 `@file:{仓库@分支::路径:行}`，链接打开对应分支上的文件。
  - 同一个文件在两个分支上都读过时，不会再指错分支。
  - 来源面板显示分支名；工具卡片显示分支，实时检索的标“未建索引，实时检索”。
- **子任务按分支工作**：
  - `code_finder` 的 `revision` 对子任务的所有工具生效。
  - `fan_out` 新增批次级 `ref`，每个条目也可以用自己的 `ref` 覆盖，用来对比不同分支。
- **分析沙箱**：
  - `sb.search` / `sb.searchAll` 新增 `ref` 选项，查询里直接写 `rev:` 也可以。
  - 新增 `sb.listBranches`。
  - 修正了说明里不存在的 `case:yes` 过滤器；区分大小写用 `caseSensitive` 选项。
- **普通搜索页**：查询带 `rev:` 并用 `repo:`、`reposet:` 或 `context:` 限定了仓库时，如果有仓库没为这个分支建索引，结果上方会列出这些仓库（最多检查 50 个），并提示怎么处理。

### 修复
- **很大的差异不再撑爆服务内存**：
  - 以前比较差别很大的两个版本时，服务会把整个差异读进内存。例如某个分支删掉了整个 vendor 目录，差异有约 300 万行，网页服务会因内存耗尽被系统杀掉。涉及 `get_diff` 工具、`/api/diff` 接口和浏览页的提交差异。
  - 现在边读边限量：只返回按路径排序的前面若干个完整文件，并给出整个差异的文件数和增删行数。
  - 提交页会提示“差异太大，只显示了前 N 个文件”；`get_diff` 的输出也会说明，并提示用 `path` 查看某个目录或文件。
  - 接口响应新增 `isTruncated` 和 `stats` 两个字段。
- `get_diff` 遇到不存在的版本时，错误信息改为“无法解析”，不再误报“引用不能以 - 开头”。
- **深度搜索里工具调用失败时，页面不再整页报错**。比如仓库名写错，现在这一步显示为一行红色的失败说明，智能体会接着纠正。
- **回答引用的文件更准确**：引用根目录的 `go.mod` 时，不会再指到读过的另一个 `pkg/x/go.mod`；只有找不到同路径的文件时，才按路径结尾匹配。
- 文档：提交搜索其实能搜任何分支、标签和提交（包括没建索引的分支），以前的文档写成了只能搜建了索引的分支。MCP 文档补上了 `search_commits` 和 `list_branches`，并改正了 `glob`、`list_tree` 的默认条数。

### 配置要建索引的分支和标签
在 config.json 的连接里加 `revisions`，支持通配。默认分支总会建索引；每个仓库最多 64 个分支和标签，超出的部分不建索引。

```json
{
  "connections": {
    "github": {
      "type": "github",
      "repos": ["kubenetworks/kubevpn"],
      "revisions": {
        "branches": ["release/*", "develop"],
        "tags": ["v2.*"]
      }
    }
  }
}
```

改完后等下一次同步和索引即可，不用重启。常用的发布分支和版本标签建议配置上：搜索更快，也不受下面实时检索的限制。

### 没建索引的分支怎么搜，有哪些限制
- 速度比索引慢。
- 一次调用最多实时检索 20 个仓库，超出的会列在结果里，可以指定 `repo` 缩小范围，或用 `fan_out` 分批处理。
- 单个仓库检索超时为 20 秒，超时的结果会标为不完整。
- 在全部仓库范围内搜（没有选定仓库，也没有用 `repo:` 限定）时，只搜建了这个分支索引的仓库，结果里会说明。
- 分析沙箱里实时检索只支持这些查询写法：内容关键词（多个词要在同一个文件里出现）、`-content:`、`file:`、`-file:`、`lang:`、`repo:`。`sym:`、`or` 等写法会报错并说明原因。

### 新增环境变量
都是可选的，有默认值。

| 变量 | 默认值 | 含义 |
|---|---|---|
| `UNINDEXED_SEARCH_MAX_REPOS` | 20 | 一次调用最多实时检索的仓库数 |
| `UNINDEXED_SEARCH_REPO_TIMEOUT_MS` | 20000 | 每个仓库实时检索的超时（毫秒） |
| `UNINDEXED_SEARCH_CONCURRENCY` | 4 | 同时实时检索的仓库数 |

### 测试结果
在开发环境用 kubevpn 仓库（约 1.2 万个文件，3 个分支、146 个标签）实测，默认分支 master，另有一个分支建了索引，其余分支、标签和单个提交都没建索引：

- `grep`、`glob`、符号查找、`list_branches`、`search_commits` 在这几种版本上的结果都与直接运行 git 一致；分支名只写了一部分或写错时，会明确报“不是这个仓库的分支、标签或提交”。
- 没建索引的分支，实时检索一次约 0.5 秒，查符号定义（ctags）约 1.5 秒。
- 深度搜索端到端（deepseek-flash 模型）：
  - “superpowers/syncthing-build-cleanup 分支上 gen-syncthing-assets 是怎么实现的，和 master 有什么区别”：28 次工具调用、约 70 秒，搜索和读文件都带了分支；回答里 10 处引用（6 处在这个分支、4 处在 master）都打开了正确的分支和文件。
  - “提交 8384eca1 在哪些分支和版本里”：用 `list_branches` 的 `containsCommit` 查了全部 149 个分支和标签，回答正确（只在一个功能分支上，master 和各个版本都不包含）。

### 需要注意
- 没建索引的版本走实时检索，比索引慢，每次搜索最多实时检索 20 个仓库；在全部仓库范围内搜时，只搜建了这个分支索引的仓库。常用的发布分支和版本标签建议配置 `revisions` 建索引。
- 实时检索在 NexusCode 容器里运行 git，会占用 CPU 和磁盘读取（每次搜索最多同时 4 个仓库，单个仓库 20 秒超时）。
- 普通搜索页不会实时检索没建索引的分支，只列出不包含在结果里的仓库并给出提示；要搜这些分支，请用深度搜索或 MCP。

### 数据库迁移
没有。

## 1.5.0 - 2026-12-16

本版本主要是**大范围跨仓库排查**：面向“上百个仓库里同一逻辑是否实现一致”这类需要逐个仓库判断的问题，例如报表仓库里同名指标的计算口径。**有数据库结构变更**，升级前请先备份。

### 大范围跨仓库排查
- **深度模式**：提问时点输入框里的 **深度模式** 按钮（REST API 和 MCP 的 `deepsearch` 工具传 `mode: "deep"`）。预算大得多：默认 400 步、300 万 token、1 小时研究时间，等待子任务和确认的时间不计入。默认只有所有者能用，可在 设置 → 深度搜索 按角色或成员开放。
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

### 测试结果
用 11 个埋了 5 处 GMV 口径差异的报表仓库测试（deepseek-flash 模型，深度模式）：

| 跑法 | 找出差异 | 误报 | 判定正确 | 遵守指引 |
|---|---|---|---|---|
| 智能体自动加载技能（仓库较小，直接逐个读实现） | 5/5 | 0 | 11/11 | 是 |
| 用 `/report-metric-check` 调用技能，逐仓库跑子任务（试跑 5 条 → 确认 → 跑完 11 条） | 5/5 | 0 | 11/11 | 是 |

测试仓库都很小，每条子任务平均约 2.4 万 token；真实仓库更大，以确认卡片里根据试跑结果给出的预估为准。测试工具见 `scripts/deepSearchEval/`：生成测试仓库，并给核查结果打分（找全率、误报、指引是否生效）。

### 改进和修复
- **缓存命中的 token 打折计入单个问题的 token 上限**：按十分之一计（价格也大约是十分之一）。1.4.0 里缓存命中按全额计入，60 万的上限对长任务偏紧，复杂问题可能过早被要求作答。
- **引用其他会话时保留最新的几轮**：被引用的会话很长时，1.4.0 会截掉末尾，也就是最新的几轮问答。现在改为省略最早的几轮（只列出这几轮的问题），保留最新的几轮。
- **用量页能算出成员个人模型的费用**：1.4.0 只能查到查看者自己能看到的模型，其他成员在 设置 → 模型 里加的个人模型即使设了价格，也会算作“未设置价格”。
- **失败或取消的问题也显示 token 用量和估算费用**（问题详情里，鼠标移到 token 数上）。

### 需要注意
- 深度模式默认只有所有者能用，要开放给成员请在 设置 → 深度搜索 里打开。
- 子任务会同时调用模型（每个实例默认 8 个并发）；模型服务商限流较严时，调小 `DEEPSEARCH_FANOUT_CONCURRENCY`。
- 等待确认的问题不占同时运行的名额（`DEEPSEARCH_MAX_CONCURRENT_RUNS_PER_USER`），确认继续时才检查。

### 数据库迁移
- `20261216120000_deep_search_deep_mode`：新增子任务批次和条目两张表；问题新增模式（标准/深度）、两个暂停状态（等待子任务、等待确认）和续跑次数；指引新增仓库来源；成员权限覆盖新增深度模式。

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
