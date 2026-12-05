# Sourcebot 排查模式（Audit Mode）技术方案

> 状态：草案 v0.1 ｜ 日期：2026-12-04
> 目标读者：Sourcebot 开发者、评审人

---

## 1. 背景

### 1.1 要解决的问题

用户需要做跨仓库的共性问题排查，例如：

- 多个项目中同名参数的校验规则（`validate-*.xml`）是否一致
- 某个依赖在各服务中的版本是否统一
- 哪些接口没有做鉴权、哪些日志打印了敏感字段

这类需求的共同点是：**范围大**（几十到几百个仓库）、**数据量大**（规则条数上万）、**要求全量，不能遗漏**。

### 1.2 现有 Ask 做不到的原因

Ask 的工作方式是模型自己调用工具读代码，再根据读到的内容作答。下面这些限制决定了它无法完成全量排查：

| 限制 | 位置 | 说明 |
|---|---|---|
| 一次对话最多 100 次工具调用 | `shared/src/env.server.ts:278` `SOURCEBOT_CHAT_MAX_STEP_COUNT` | 覆盖上万条规则需要几百到上千次调用 |
| `grep` 默认返回 100 条，且不带上下文行 | `web/src/features/tools/grep.ts:13`，`contextLines: 0` | 多行的 XML 规则只能拿到第一行 |
| `read_file` 每次最多 500 行或 5KB | `web/src/features/tools/readFile.ts:11-14` | 读取量远远不够 |
| 上下文窗口有限 | — | 规则原文有几 MB，放不进上下文 |
| 提示词允许"只统计数量、重点审查部分内容" | `web/src/features/chat/agent.ts:368` | 规模一大，模型就会抽样 |
| 完整性由模型自己声明 | — | 没有系统层面的覆盖核对 |

Skill 只是把一段说明放进上下文（`chat/skills/loadSkillTool.ts`），解决不了上面任何一条硬性限制。

## 2. 目标与非目标

**目标**

1. 支持对所选仓库做**确定性、可复现、可核对覆盖**的全量排查。
2. 模型负责理解需求、制定方案、编写抽取脚本、解读汇总结果；读取和比较由程序完成。
3. 覆盖情况由系统统计，报告中明确列出未覆盖的仓库和文件。
4. 排查方案可以保存为模板，以后重跑或定期运行。
5. 遵守现有的仓库权限，用户只能排查自己有权访问的仓库。

**非目标（第一期）**

- 不修改代码，不自动提交 PR。
- 不做需要运行项目本身（编译、启动服务）的动态分析。
- 不替代 CI 中的静态扫描工具，但可以调用这类工具（如 semgrep、ast-grep）。

## 3. 总体架构

```mermaid
flowchart LR
    U[用户] --> UI[Web：排查模式 UI]
    UI --> AG[Audit Agent<br/>复用 streamText]
    AG -- 计划 / 试跑 / 查询 --> T[新增工具<br/>audit_*、run_script]
    T -- 试跑（同步、小样本） --> SB[沙箱 Runner]
    T -- 创建任务 --> DB[(Postgres<br/>AuditJob 等)]
    DB --> Q[BullMQ 队列 auditJobQueue]
    Q --> W[Backend：AuditJobManager]
    W --> SNAP[快照导出<br/>git archive indexedCommitHash]
    SNAP --> SB
    SB --> R[(DuckDB<br/>records / coverage)]
    W --> R
    T -- 只读 SQL --> R
    UI -- 报告 / 导出 --> R
```

各组件放在哪里：

| 组件 | 放置位置 | 说明 |
|---|---|---|
| 排查模式 UI | `packages/web/src/features/audit/`、`app/[domain]/audit/` | 聊天框增加模式切换，并提供独立的任务和报告页 |
| Audit Agent | `packages/web/src/features/chat/agent.ts` 增加分支 | 复用现有的流式输出和模型配置，使用单独的系统提示词和工具集 |
| 新增工具 | `packages/web/src/features/tools/audit*.ts` | 遵循现有的 `ToolDefinition` 接口 |
| 任务调度 | `packages/backend/src/auditJobManager.ts` | 参照 `repoIndexManager.ts`，使用 BullMQ 和 Redis |
| 沙箱 Runner | `packages/backend/src/audit/sandbox/` | 用接口抽象，可以有多种实现 |
| 结果存储 | `DATA_CACHE_DIR/audits/<jobId>/` | 每个任务一个 DuckDB 文件，加上导出文件 |

## 4. 核心流程

### 4.1 任务状态机

```mermaid
stateDiagram-v2
    [*] --> DRAFT: 模型提交方案
    DRAFT --> TRIAL: 用户确认方案
    TRIAL --> DRAFT: 样例不对，修改口径或脚本
    TRIAL --> QUEUED: 用户确认试跑结果
    QUEUED --> RUNNING
    RUNNING --> COMPLETED: 所有文件都有处理状态
    RUNNING --> PARTIAL: 部分仓库或文件失败
    RUNNING --> FAILED
    RUNNING --> CANCELLED: 用户取消
    PARTIAL --> QUEUED: 只重跑失败部分
    COMPLETED --> [*]
```

### 4.2 交互时序

1. **确定范围**：模型用现有的 `grep`（`groupByRepo: true`）和 `glob` 快速摸清哪些仓库、哪些文件相关。
2. **提交方案**：模型调用 `audit_plan_submit`，提交结构化方案（见 5.3）。UI 显示方案卡片，用户可以确认或修改。
3. **试跑**：模型调用 `run_script`，在 2～3 个样例仓库上同步运行脚本，把前 N 条记录和统计信息返回给模型和用户。
4. **全量执行**：用户确认后，模型调用 `audit_start`，后台任务开始运行，对话里显示进度卡片。对话不会被阻塞，也不占用步数。
5. **汇总分析**：任务完成后，模型调用 `audit_query`，用 SQL 查询汇总结果，写出结论。
6. **报告**：报告页提供差异表、覆盖清单和 Excel 导出，每条记录都能跳转到对应提交的代码行。
7. **保存模板**：可以把方案和脚本保存为 `AuditTemplate`。

## 5. 关键设计

### 5.1 数据快照

Sourcebot 的仓库是 **bare clone**（`backend/src/git.ts:97` 使用 `--bare`），磁盘上没有可以直接读取的工作区文件。处理方式：

- 每个仓库按 `Repo.indexedCommitHash` 导出快照：`git --git-dir=<repoPath> archive <commit> -- <pathspec...> | tar -x -C <workspace>/<repoId>`。
- 只导出方案中 `scope.include` 匹配的文件，比如 `**/validate-*.xml`，避免导出整个仓库。
- **固定到提交号**，保证结果可以复现，报告中的跳转链接也是 `/browse/...@<commit>` 这种形式，和 Ask 看到的版本一致。
- 快照**不受** zoekt 2MB 文件大小限制（`shared/src/constants.ts:21`）的影响，所以能覆盖被索引跳过的大文件。报告中会单独标出这类文件。
- 需要排查非默认分支时，方案里可以指定 `ref`。第一期只支持已经被拉取的分支。
- 本地仓库（`file://`，`getRepoPath` 返回 `isReadOnly: true`）直接按路径做只读挂载。

快照目录：`DATA_CACHE_DIR/audits/<jobId>/workspace/<repoId>/`，任务结束后按保留策略清理。

### 5.2 系统核对覆盖情况

这是做到"不遗漏"的关键：**应该处理哪些文件，由系统决定，而不是由脚本或模型决定。**

1. 任务开始时，系统对每个仓库执行 `git ls-tree -r --name-only <commit>`，按 `scope.include/exclude` 过滤，把结果写入 `files_in_scope` 表。
2. 脚本必须为每个文件报告一个状态：`processed` / `skipped(reason)` / `error(message)`。
3. 任务结束时计算 `files_in_scope LEFT JOIN coverage`：

   | 情况 | 处理 |
   |---|---|
   | 所有文件都已处理 | `COMPLETED` |
   | 有文件出错或缺少状态 | `PARTIAL`，报告列出明细，可以只重跑这部分 |
   | 仓库没有 `indexedCommitHash`，或者快照导出失败 | 计入仓库级别的未覆盖清单 |

4. 模型在报告中引用的覆盖数字必须来自 `audit_coverage` 视图，提示词里禁止模型自行声明"已全部覆盖"。

### 5.3 排查方案的结构（AuditPlan）

```jsonc
{
  "title": "跨项目参数校验规则一致性检查",
  "question": "用户原始问题……",
  "scope": {
    "repos": ["<由 selectedRepos 解析得到>"],
    "include": ["**/validate-*.xml", "**/validate-template-*.xml"],
    "exclude": ["**/test/**"],
    "ref": "HEAD"
  },
  "recordSchema": {               // 每条抽取记录的字段，Runner 会做校验
    "param": "string",
    "rules": "json",              // 已展开模板、统一写法后的规则
    "rulesHash": "string",
    "templateRef": "string?",
    "file": "string",
    "line": "int"
  },
  "normalization": [              // 统一写法的规则（自然语言 + 脚本实现），给用户确认
    "展开 template 引用；模板先在本仓库查找，找不到再到 common-config 仓库查找",
    "属性名统一为小写，数值统一为整数",
    "validator 按 type 排序后再比较"
  ],
  "comparison": "按 param 分组，rulesHash 种类大于 1 即为不一致",
  "script": { "language": "python", "entry": "main.py", "source": "..." },
  "crossRepo": false              // 为 true 时，脚本能同时看到所有仓库，用于跨仓库的模板引用
}
```

`normalization` 和 `comparison` 是**给用户确认的口径**，相当于把"什么算不一致"讲清楚，这是排查结果可信的前提。

### 5.4 脚本运行协议

沙箱镜像预装：Python 3.12、`lxml`、`pyyaml`、`tomli`、`duckdb`、`tree-sitter`（常用语言包）、`ast-grep`、`semgrep`（可选）、`jq`、`ripgrep`。

提供一个轻量的 Python 辅助库 `sbaudit`，让模型写的脚本更短、更不容易出错：

```python
import sbaudit as sa

for f in sa.files():                     # 只遍历 files_in_scope 里的文件
    try:
        tree = sa.parse_xml(f)           # 解析出错会抛出异常，带行号
        for rec in extract(tree, f):
            sa.emit(rec)                 # 写入 /out/records.jsonl，按 recordSchema 校验
        sa.mark(f, "processed")
    except Exception as e:
        sa.mark(f, "error", str(e))      # 写入 /out/coverage.jsonl
```

运行时的目录布局：

| 路径 | 权限 | 内容 |
|---|---|---|
| `/repos/<repoName>/...` | 只读 | 快照（单仓库模式只挂载当前仓库） |
| `/scope/files.jsonl` | 只读 | 需要处理的文件清单 |
| `/plan.json` | 只读 | 方案 |
| `/out/` | 读写，有配额 | `records.jsonl`、`coverage.jsonl`、`stderr.log` |

执行粒度：
- 默认**按仓库并行**，每个仓库一个沙箱进程，失败可以只重跑这个仓库。
- 设置 `crossRepo: true` 时，所有仓库在一个进程里运行，用于跨仓库解析模板等场景，代价是失败时要整体重跑。

### 5.5 沙箱选型

Sourcebot 默认是**单容器部署**（`supervisord.conf` 在同一个容器里运行 zoekt、web 和 backend），所以 Runner 抽象成接口：

```ts
interface SandboxRunner {
    run(spec: {
        image?: string;
        mounts: { host: string; target: string; readOnly: boolean }[];
        command: string[];
        limits: { cpu: number; memoryMb: number; timeoutSec: number; outputMb: number };
    }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
}
```

| 实现 | 适用场景 | 隔离强度 | 备注 |
|---|---|---|---|
| **nsjail / bubblewrap**（默认） | 单容器部署 | 中：命名空间、seccomp、断网、只读挂载、cgroup 限制 | 不需要 Docker socket；镜像里打包 Python 环境 |
| Docker / Podman + gVisor（runsc） | 有独立宿主机 | 高 | 需要 Docker socket，部署复杂度更高 |
| Kubernetes Job | Helm 部署 | 高 | 快照放在 PVC 上，或者由 initContainer 导出 |

所有实现共同的强制约束：**断网**、非 root、根文件系统只读、CPU/内存/时间/输出量都有上限、禁止访问 `DATA_CACHE_DIR` 中除本任务快照以外的内容（尤其是其他仓库、索引和密钥）。

### 5.6 结果存储与查询

- 每个任务一个 DuckDB 文件：`DATA_CACHE_DIR/audits/<jobId>/results.duckdb`。
- 表：`records`（加载 records.jsonl，附带 `repo`、`commit` 字段）、`files_in_scope`、`coverage`；视图：`audit_coverage`、`audit_repo_summary`。
- 选 DuckDB 而不是 Postgres，是因为数据量大、只是临时用，又以聚合分析为主，按任务隔离也方便清理。Postgres 只保存任务元数据。
- `audit_query` 工具：
  - 只读连接，只允许执行单条 `SELECT` / `WITH` 语句（用 DuckDB 解析器校验），超时 10 秒。
  - 返回给模型的内容最多 200 行，同时附上总行数；完整结果通过报告页或导出查看。
  - 这样模型看到的始终是汇总结果，不会被原始数据撑满上下文。

以参数校验为例，模型会写出这样的查询：

```sql
SELECT param,
       COUNT(DISTINCT rulesHash) AS variants,
       COUNT(DISTINCT repo)      AS repos
FROM records
GROUP BY param
HAVING COUNT(DISTINCT rulesHash) > 1
ORDER BY repos DESC;
```

### 5.7 新增工具

| 工具 | 同步/异步 | 作用 |
|---|---|---|
| `audit_plan_submit` | 同步 | 提交或修改方案，创建 `AuditJob(DRAFT)`，UI 显示方案卡片并等待用户确认 |
| `run_script` | 同步，限时 120 秒 | 在样例仓库上试跑，返回样例记录、统计信息和出错文件 |
| `audit_start` | 异步 | 用户确认后入队，立即返回 `jobId` |
| `audit_status` | 同步 | 返回进度和各仓库状态 |
| `audit_query` | 同步 | 对结果执行只读 SQL |
| `audit_export` | 同步 | 生成 xlsx/csv，返回下载链接 |

接入方式：

- `ToolContext`（`features/tools/types.ts`）增加 `userId`、`orgId`、`chatId` 和 `auditJobId?` 字段。
- `chat/tools.ts` 新增 `createAuditTools(context)`，**只在排查模式下**和现有工具合并注册。
- `agent.ts` 增加 `<audit_mode>` 系统提示词，规定流程顺序，并禁止跳过"方案确认"和"试跑确认"这两步。用户确认通过 UI 按钮回传消息实现，工具在服务端检查任务状态，没有确认就拒绝执行 `audit_start`。
- 100 步的上限仍然有效，但繁重的工作都在后台任务里完成，对话只需要十几到几十步。

### 5.8 后台任务调度

- `AuditJobManager` 参照 `RepoIndexManager` 实现：BullMQ 队列 `auditJobQueue`，以仓库为子任务单位（`AuditJobRepo`）。
- 并发：全局并发数 `SOURCEBOT_AUDIT_MAX_CONCURRENCY`（默认为 CPU 核数的一半），同一个任务内的仓库并行处理。
- 每完成一个仓库就写一次进度；Web 端通过轮询或 SSE 获取进度。
- 断点续跑：已经成功的仓库会跳过；`PARTIAL` 状态的任务可以只重跑失败的部分。
- 任务完成后通知对应的对话，模型可以接着调用 `audit_query`。

### 5.9 子任务拆分（第二期）

适用于写不成脚本、需要理解代码语义的排查，比如"哪些接口没有做鉴权"：

- 方案中设置 `extractor: "llm"`，同时提供提示词模板和 `recordSchema`。
- 后台按文件批次调用模型，用 `generateObject` 按 schema 输出结构化记录，写入同一张 `records` 表。
- 覆盖核对机制完全相同，每个文件都要有状态。
- 成本控制：方案里给出预估的调用次数和 token 数，需要用户确认；按组织设置配额。
- 可以和脚本结合：先用脚本筛出候选文件，再交给模型判断。

### 5.10 权限与安全

- **仓库范围**：用 `userScopedPrismaClientExtension`（`web/src/prisma.ts:31`）解析出用户可访问的仓库，和 `selectedRepos` 取交集。后台任务执行时再校验一次，防止任务排队期间权限被收回。
- **结果可见性**：沿用 Chat 的 `visibility` 和 `ChatAccess` 机制，报告分享时只给有权限的用户看。
- **审计**：创建、确认、执行任务都写入 `Audit` 表，并保存脚本原文，便于追溯。
- **开关**：环境变量 `SOURCEBOT_AUDIT_ENABLED`，默认关闭；管理员可以限制哪些角色能使用。
- **提示注入**：脚本处理的是仓库内容，仓库里的文字可能诱导模型。由于沙箱断网、只读，最坏的结果是排查本身出错，不会造成外泄。另外，汇总结果都是结构化字段，模型不会直接读到大段原文。

## 6. 数据模型（Prisma）

```prisma
enum AuditJobStatus { DRAFT TRIAL QUEUED RUNNING COMPLETED PARTIAL FAILED CANCELLED }

model AuditJob {
  id           String         @id @default(cuid())
  org          Org            @relation(fields: [orgId], references: [id], onDelete: Cascade)
  orgId        Int
  createdBy    User           @relation(fields: [createdById], references: [id], onDelete: Cascade)
  createdById  String
  chatId       String?
  templateId   String?
  status       AuditJobStatus @default(DRAFT)
  plan         Json           // AuditPlan
  planVersion  Int            @default(1)
  confirmedAt  DateTime?
  startedAt    DateTime?
  finishedAt   DateTime?
  stats        Json?          // 文件数、记录数、覆盖率等汇总
  resultPath   String?        // DATA_CACHE_DIR/audits/<id>
  repos        AuditJobRepo[]
  createdAt    DateTime       @default(now())
  updatedAt    DateTime       @updatedAt
  @@index([orgId, createdById])
}

model AuditJobRepo {
  id           String   @id @default(cuid())
  job          AuditJob @relation(fields: [jobId], references: [id], onDelete: Cascade)
  jobId        String
  repoId       Int
  commit       String?
  status       String   // PENDING / RUNNING / DONE / ERROR / SKIPPED
  filesInScope Int      @default(0)
  filesDone    Int      @default(0)
  filesError   Int      @default(0)
  records      Int      @default(0)
  error        String?
  @@unique([jobId, repoId])
}

model AuditTemplate {
  id          String   @id @default(cuid())
  orgId       Int
  name        String
  description String
  plan        Json     // 不含具体仓库，仓库作为运行参数传入
  createdById String
  schedule    String?  // 第三期：cron 表达式
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
  @@unique([orgId, name])
}
```

## 7. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/audit/jobs/:id/confirm` | 确认方案或试跑结果（UI 按钮调用） |
| POST | `/api/audit/jobs/:id/cancel` | 取消任务 |
| POST | `/api/audit/jobs/:id/retry` | 只重跑失败的部分 |
| GET | `/api/audit/jobs/:id` | 任务详情和各仓库进度 |
| GET | `/api/audit/jobs/:id/records?query=&page=` | 分页浏览记录（报告页使用） |
| GET | `/api/audit/jobs/:id/coverage` | 覆盖清单 |
| GET | `/api/audit/jobs/:id/export?format=xlsx` | 导出 |
| GET/POST | `/api/audit/templates` | 模板管理 |

## 8. 界面

1. **模式切换**：聊天输入框旁边增加"问答 / 排查"切换；也可以在提问后由模型建议切换到排查模式。
2. **方案卡片**：显示范围（仓库数、文件匹配规则）、抽取字段、统一写法的规则、比较口径；提供"确认"和"修改"按钮，可以展开查看脚本。
3. **试跑卡片**：样例记录表格、出错文件，以及"确认并全量执行"按钮。
4. **进度卡片**：总进度条、按仓库展开的状态，可以取消。
5. **报告页** `/[domain]/audit/[jobId]`：
   - 概要：仓库数、文件数、记录数、覆盖率、不一致项数量
   - 差异表：参数 → 每种规则对应的仓库列表 → 点击跳转到代码行
   - 覆盖清单：每个仓库的文件数、成功数、失败数，失败原因
   - 导出 Excel；保存为模板；重新运行
6. **模板库**：列出已保存的排查模板，选择仓库后一键运行。

## 9. 示例：参数校验一致性检查

1. 模型用 `grep` 统计各仓库中 `validate-*.xml` 的数量：66 个仓库有，其中 34 个只有 common-config。
2. 读取几个样例文件后，提交方案：
   - `crossRepo: true`，因为模板可能引用 common-config 仓库里的定义
   - 抽取规则：先解析所有 `validate-template-*.xml` 和内联的 `<parameter-template>`，建立模板表；再遍历 `<parameter>`，展开 `template` 引用；把每个 `<validator>` 统一成 `{type, attrs(按名称排序)}`，排序后计算哈希
3. 在 ACP、ASSOCIATION 两个仓库上试跑，用户核对 10 条记录无误。
4. 全量执行。完成后覆盖情况：66/66 个仓库、N 个文件全部处理，2 个文件因 XML 格式错误被列出来。
5. 模型执行 5.6 节的 SQL，得到 K 个不一致的参数，再按"涉及仓库数"排序写出结论，完整清单通过导出提供。
6. 保存为模板"参数校验一致性检查"，以后可以定期运行。

## 10. 分期计划

工作量为粗略估计（人周），要在细化设计后再核实。

| 阶段 | 内容 | 估计 |
|---|---|---|
| **MVP** | 快照导出、nsjail Runner 和镜像、`sbaudit` 辅助库、覆盖核对、DuckDB 存储、`audit_plan_submit` / `run_script` / `audit_start` / `audit_status` / `audit_query`、后台任务、基础报告页和导出 | 6～8 |
| **第二期** | 方案和试跑卡片的交互打磨、断点续跑和只重跑失败部分、模型子任务拆分（5.9）、成本预估和配额 | 5～7 |
| **第三期** | 模板库、定时运行、两次结果对比（新增或消失的不一致）、Docker/K8s Runner | 4～6 |

建议 MVP 的验收标准：用第 9 节的参数校验排查做端到端测试，结果和一份独立编写的脚本**完全一致**，覆盖率为 100%（或者每个缺口都有明确原因）。

## 11. 风险与对策

| 风险 | 对策 |
|---|---|
| 模型写的脚本有缺陷，导致抽取结果错误 | 必须经过试跑确认；把记录 schema 校验、解析错误计数和"每个文件都要有状态"这几条作为硬性检查；报告中可以查看脚本原文 |
| 统一写法的口径和用户理解不一致 | 口径放在方案卡片中，需要用户确认；报告里注明使用的口径 |
| 沙箱被绕过 | 断网、只读、非 root、seccomp；默认关闭功能；评估是否需要 gVisor 级别的隔离 |
| 大规模任务占用资源，影响索引 | 单独的并发上限和 cgroup 配额；可以设置只在指定时段运行 |
| 快照和索引版本不一致 | 统一使用 `indexedCommitHash`，报告中标出每个仓库对应的提交号 |
| 磁盘占用 | 只导出匹配的文件；任务完成后清理工作区，结果按保留天数清理 |
