# Sourcebot 排查模式（Sweep）技术方案

> 状态：草案 v0.2 ｜ 日期：2026-12-05
> 目标读者：Sourcebot 开发者、评审人
> 前一版：`audit-mode-tech-design.md`（v0.1）。主要改动见文末附录 A。

---

## 1. 背景

### 1.1 要解决的问题

用户需要做跨仓库的共性问题排查，例如：

- 多个项目中同名参数的校验规则（`validate-*.xml`）是否一致
- 某个依赖在各服务中的版本是否统一
- 哪些接口没有做鉴权、哪些日志打印了敏感字段

这类需求的共同点：**范围大**（几十到几百个仓库）、**数据量大**（规则条数上万）、**要求全量，不能遗漏**。

### 1.2 现有 Ask 做不到的原因

Ask 由模型自己调用工具读代码再作答，下列限制决定了它无法完成全量排查：

| 限制 | 位置 | 说明 |
|---|---|---|
| 一次对话最多 100 次工具调用 | `shared/src/env.server.ts` `SOURCEBOT_CHAT_MAX_STEP_COUNT` | 覆盖上万条规则需要几百到上千次调用 |
| `grep` 默认返回 100 条，不带上下文行 | `web/src/features/tools/grep.ts` | 多行 XML 规则只能拿到第一行 |
| `read_file` 每次最多 500 行或 5KB | `web/src/features/tools/readFile.ts` | 读取量远远不够 |
| 上下文窗口有限 | — | 规则原文有几 MB，放不进上下文 |
| 提示词允许"只统计数量、重点审查部分内容" | `web/src/features/chat/agent.ts` `<exhaustive_search>` | 规模一大，模型就会抽样 |
| 完整性由模型自己声明 | — | 没有系统层面的覆盖核对 |

Skill 只是把一段说明放进上下文（`chat/skills/loadSkillTool.ts`），解决不了上面任何一条硬性限制。

### 1.3 命名

代码中已经有 `Audit` 模型（`db/prisma/schema.prisma`，操作审计日志）和对应的 `auditLogPruner`。为避免混淆，本功能在代码中统一命名为 **Sweep**（`Sweep*` 模型、`sweep_*` 工具、`/sweep` 路由），界面上叫"排查"。下文中的"审计日志"专指已有的 `Audit` 表。

## 2. 目标与非目标

**目标**

1. 对所选仓库做**确定性、可复现、可核对覆盖**的全量排查。
2. 模型负责理解需求、制定方案、编写抽取逻辑、解读汇总结果；读取、比较和覆盖统计由程序完成。
3. "不遗漏"由系统从三个层面核对：**文件范围、文件状态、抽取数量**（见第 6 节），报告中明确列出每一个缺口及原因。
4. 用户确认的是**具体某一版方案的实际结果**，而不是对方案的文字描述。
5. 方案可以保存为模板，以后重跑或定期运行。
6. 遵守现有仓库权限，用户只能排查自己有权访问的仓库。
7. 不降低 Sourcebot 主容器的安全性：执行任意代码的部分与主容器隔离。

**非目标（第一期）**

- 不修改代码，不自动提交 PR。
- 不做需要运行项目本身（编译、启动服务）的动态分析。
- 不替代 CI 中的静态扫描工具，但可以调用这类工具（ast-grep、semgrep）。

## 3. 总体架构

```mermaid
flowchart LR
    U[用户] --> UI[Web：排查 UI]
    UI --> AG[Sweep Agent<br/>复用 streamText]
    AG -- 提交方案 vN --> PG[(Postgres<br/>Sweep / SweepRun / 结果表)]
    UI -- 确认 planHash --> PG
    PG --> Q[BullMQ sweepQueue]
    Q --> BE[Backend：SweepManager<br/>解析提交号 / 生成文件清单<br/>导出快照 / 范围核对]
    BE -- 按 仓库×阶段 分发 --> RN[sweep-runner<br/>独立容器，nsjail]
    BE -- 声明式抽取器 --> DX[进程内执行<br/>无任意代码]
    RN -- records / 文件状态 --> BE
    DX --> BE
    BE --> PG
    AG -- 只读 SQL --> PG
    UI -- 报告 / 导出 --> PG
```

| 组件 | 放置位置 | 说明 |
|---|---|---|
| 排查 UI | `packages/web/src/features/sweep/`、`app/[domain]/sweep/` | 聊天框模式切换；方案卡片、结果卡片、进度卡片；独立报告页 |
| Sweep Agent | `packages/web/src/features/chat/agent.ts` 增加分支 | 复用流式输出和模型配置，单独的系统提示词和工具集 |
| 新增工具 | `packages/web/src/features/tools/sweep*.ts` | 遵循现有 `ToolDefinition` 接口 |
| 调度 | `packages/backend/src/sweep/sweepManager.ts` | 参照 `repoIndexManager.ts`，BullMQ + Redis |
| 快照导出 | `packages/backend/src/sweep/snapshot.ts` | `ls-tree` + `cat-file --batch`，见第 5 节 |
| 声明式抽取器 | `packages/backend/src/sweep/extractors/` | XPath / JSONPath / 正则 / ast-grep，backend 进程内执行 |
| 脚本 Runner | 独立镜像 `sourcebot-sweep-runner` | Debian 基础镜像 + Python + nsjail，见第 8 节 |
| 结果存储 | Postgres | 见第 9 节 |
| 工作区 | `DATA_CACHE_DIR/sweeps/<runId>/` | 快照与中间文件，任务结束按策略清理 |

两条执行路径：

- **声明式抽取器**（MVP 默认）：方案中只有规则配置，不含任意代码，在 backend 进程内执行，**任何部署形态都可用**。
- **脚本抽取器**：模型编写 Python 函数，在独立的 `sweep-runner` 容器里执行。部署了 runner 才可用。

## 4. 核心流程

### 4.1 对象与版本

- **Sweep**：一次排查，对应一个对话中的一个需求。
- **SweepPlan 版本**：每次提交或修改方案都生成一个新版本，内容不可变，带 `planHash`（方案规范化 JSON 的 sha256）。
- **SweepRun**：用某个方案版本在一组仓库上执行一次。

试跑和全量执行**走同一条路径**：每一版方案都在全部范围上运行一次（这类任务通常几十秒到几分钟），用户确认的是"这一版的结果"。对确实很慢的任务（例如第二期的 LLM 抽取器），提供 `preview: { maxFilesPerRepo }` 选项先跑一部分。

### 4.2 状态机

**SweepRun**：

```mermaid
stateDiagram-v2
    [*] --> QUEUED: 用户确认方案 vN（planHash 匹配）
    QUEUED --> RUNNING
    QUEUED --> CANCELLED
    RUNNING --> SUCCEEDED: 所有缺口均为可接受原因
    RUNNING --> PARTIAL: 存在出错、数量不符或范围外候选
    RUNNING --> FAILED: 系统错误（快照、Runner 不可用等）
    RUNNING --> CANCELLED
    PARTIAL --> RUNNING: 只重跑出错的 仓库/文件
    FAILED --> QUEUED: 重试
    SUCCEEDED --> [*]
    PARTIAL --> [*]
```

**Sweep**（整体）：

```
DRAFT（方案 vN 待确认）
  → RUNNING（某版本的 Run 在执行）
  → REVIEW（结果待用户确认；用户可以修改方案，回到 DRAFT 生成 vN+1）
  → ACCEPTED（用户接受某次 Run 的结果，模型据此写结论）
  任意状态 → CANCELLED
```

状态判定规则（第 6 节详细定义）：

| 情况 | Run 状态 |
|---|---|
| 每个文件都是 `processed`，或 `skipped` 且原因在方案允许的范围内；没有数量不符；没有范围外候选 | `SUCCEEDED` |
| 存在 `error`、`count_mismatch`、未被方案解释的范围外候选，或有仓库未能导出 | `PARTIAL` |
| 系统级故障，无法得出任何可靠结果 | `FAILED` |

`PARTIAL` 不是失败。用户可以在看过缺口清单后接受结果，缺口会原样写进报告。

### 4.3 交互时序

1. **摸清范围**：模型用现有 `grep`（`groupByRepo: true`）、`glob` 和少量 `read_file` 了解哪些仓库、哪些文件相关，以及文件的典型写法。
2. **提交方案**：模型调用 `sweep_plan_submit` 提交结构化方案（第 7 节），生成 v1。UI 显示方案卡片：范围、范围核对的内容特征、抽取字段、阶段、比较 SQL，可以展开查看抽取规则或脚本。
3. **确认并执行**：用户点击"确认并运行"，前端调用 `POST /api/sweeps/:id/plans/:version/confirm`，写入 `confirmedPlanHash` 并创建 Run 入队。**确认只能由这个接口完成**，模型发出的任何消息都不算确认。
4. **查看结果**：进度卡片实时更新。完成后显示结果卡片：
   - 覆盖概要（三层核对结果）
   - 按仓库分层随机抽取的记录，每条并排展示"原文片段 → 规范化结果"，可跳转到代码行
   - 异常清单：出错文件、0 条记录的文件、数量不符的文件、范围外候选
5. **迭代**：结果不对时，用户在对话中说明，模型修改方案生成 vN+1，回到第 3 步。
6. **继续对话**：Run 结束后，结果卡片提供"分析结果"按钮；若用户停留在对话页，卡片会自动发送一条系统消息（`[sweep_run_finished runId=…]`）触发模型继续。用户不在线时不自动触发，下次打开对话时按钮仍在。
7. **接受与结论**：用户接受结果后，模型调用 `sweep_query` 执行比较 SQL 和其他汇总查询，写出结论。结论中的覆盖数字必须来自 `sweep_coverage`。
8. **报告与模板**：报告页提供差异表、覆盖清单和 Excel 导出；可以保存为模板。

## 5. 数据快照

Sourcebot 的仓库是 **bare clone**（`backend/src/git.ts` 使用 `--bare`），磁盘上没有工作区文件。

### 5.1 提交号固定

- Run 开始时，为每个仓库解析出具体提交号并写入 `SweepRunRepo.commit`：默认分支用 `Repo.indexedCommitHash`；方案指定了 `ref` 时用 `git rev-parse <ref>^{commit}`，只支持已经拉取到本地的分支或标签。
- 没有 `indexedCommitHash` 的仓库（从未成功索引），记入仓库级缺口，原因 `not_indexed`。
- 本地仓库（`file://`）同样是 git 仓库，**走同一套按提交导出的流程**，不直接挂载工作区，保证可复现。
- 报告中的跳转链接使用 `/browse/<repo>@<commit>/-/blob/<path>#L<line>`，与 Ask 看到的版本一致。

### 5.2 文件清单与导出

文件清单只在一处计算，导出严格按清单进行，避免两套匹配规则不一致：

1. `git --git-dir=<repoPath> ls-tree -r -z --full-tree -l <commit>`，得到每个条目的模式、类型、blob id、大小和路径。
2. 用**同一个** glob 实现（picomatch，`dot: true`）按 `scope.include` / `scope.exclude` 过滤，得到 `files_in_scope`。
3. 对每个条目按类型判定，不能交给抽取器的由系统直接标记：

   | 条目 | 系统处理 |
   |---|---|
   | 普通文件 | 进入清单，等待抽取 |
   | 子模块（类型为 commit） | `skipped: submodule` |
   | 符号链接（模式 120000） | `skipped: symlink` |
   | Git LFS 指针（内容以 `version https://git-lfs` 开头且很小） | `skipped: lfs_pointer` |
   | 二进制文件（前 8KB 含 NUL） | `skipped: binary` |
   | 超过 `SOURCEBOT_SWEEP_MAX_FILE_BYTES`（默认 20MB） | `skipped: too_large` |

4. 用 `git cat-file --batch` 按 blob id 批量读出内容，写到 `DATA_CACHE_DIR/sweeps/<runId>/snapshot/<repoId>/<path>`。不使用 `git archive <pathspec>`：它的匹配规则与 glob 不同，而且文件很多时命令行会超长。
5. 文本编码：抽取器拿到的是原始字节，`sweep` 辅助库提供带编码探测的解码；解码失败记为 `error: decode`。

快照**不受** zoekt 2MB 文件大小限制（`shared/src/constants.ts`）的影响，能覆盖被索引跳过的大文件。报告中单独标出这类文件。

### 5.3 一致性

- **所有仓库的快照在 Run 开始阶段一次性导出完**，之后再执行抽取。这样仓库在任务期间被重新拉取、执行 gc 或被 `cleanupRepository` 删除，都不影响本次 Run。
- 导出时对每个仓库加一个共享读锁（Redis key），`RepoIndexManager` 删除仓库前检查这个锁，避免导出到一半被删除。
- 快照目录在 Run 结束后按 `SOURCEBOT_SWEEP_SNAPSHOT_RETENTION_HOURS`（默认 24）清理；需要只重跑部分仓库时，如果快照已被清理，按记录的提交号重新导出。

## 6. 覆盖核对

这是做到"不遗漏"的关键。v0.1 只核对了"每个文件都有状态"，但遗漏可能出现在三个环节，本版逐一核对。

### 6.1 第一层：文件范围（该看的文件都选进来了吗）

`scope.include` 由模型编写。如果规则还写在 `param-rules.xml`、`*.properties` 里，这些文件不会进入清单，系统却会报告 100% 覆盖。

- 方案必须提供 `scope.contentSignature`：一个或多个正则，描述"相关文件里一定会出现的内容"，例如 `<parameter\b`、`<validator\b`。
- Run 开始时，系统在每个仓库的同一提交上**对所有文件**（不限于 include）搜索这些特征。实现上直接对 `ls-tree` 的全部文本 blob 用 ripgrep 或 RE2 扫描；仓库很大时可以先用 zoekt 搜索，但要注意 zoekt 跳过了大文件，所以这些文件需要补扫。
- 结果分为：
  - **范围内且命中特征**：正常
  - **范围内但未命中特征**：提示（可能是 include 写得过宽）
  - **范围外但命中特征**：`out_of_scope_candidate`，逐个列出
- 范围外候选可以由方案的 `scope.knownExclusions`（带说明的 glob，例如"测试数据，不参与比较"）解释，并在方案卡片中由用户确认。未被解释的候选使 Run 状态为 `PARTIAL`。

### 6.2 第二层：文件状态（每个文件都被处理了吗）

**文件状态由执行器判定，抽取逻辑不能自己声明。**

- 抽取器是"每个文件调用一次"的函数（第 7.3 节）。正常返回就是 `processed`，抛出异常就是 `error(message)`，超时就是 `error: timeout`。
- 抽取器只能通过抛出 `sweep.Skip(reasonCode)` 跳过文件，`reasonCode` 必须在方案的 `allowedSkipReasons` 中（例如 `{"code": "no_parameters", "desc": "文件中没有 <parameter> 元素"}`），这些原因会在方案卡片中展示给用户确认。不在列表中的跳过原因按 `error` 处理。
- 执行器没有收到某个文件的任何结果（例如进程被杀），该文件记为 `error: no_result`。

### 6.3 第三层：抽取数量（文件里的内容抽全了吗）

一个文件有 50 个 `<parameter>`，抽取器只抽出 3 个，前两层都发现不了。

- 方案可以为每个阶段声明 `expectedCount`：系统独立计算的、每个文件应有的记录数。支持：
  - `{"regex": "<parameter\\b"}`：正则匹配次数
  - `{"xpath": "count(//parameter)"}`：XPath 计数（XML 文件）
  - `{"jsonpath": "$.dependencies.*"}`：JSONPath 计数
- 执行器在抽取之外**单独计算**这个数，和实际产出的记录数比较，不一致记为 `count_mismatch(expected, actual)`，使 Run 状态为 `PARTIAL`。
- 没有声明 `expectedCount` 的阶段，"处理成功但 0 条记录"的文件单独列出，作为提示。
- 方案卡片会显示哪些阶段没有数量核对，提醒用户这一层没有保护。

### 6.4 覆盖视图

`sweep_coverage` 视图（第 9 节）按仓库汇总：

| 字段 | 含义 |
|---|---|
| `files_total` | 提交中的全部文件数 |
| `files_in_scope` | 进入清单的文件数 |
| `processed` / `skipped` / `error` | 各状态文件数，`skipped` 按原因细分 |
| `count_mismatch` | 数量不符的文件数 |
| `zero_records` | 处理成功但 0 条记录的文件数 |
| `out_of_scope_candidates` | 范围外候选数（已解释 / 未解释） |
| `repo_gap` | 仓库级缺口原因（`not_indexed`、`snapshot_failed`、`permission_revoked`） |

提示词要求：报告中引用的任何覆盖数字都必须来自 `sweep_coverage` 的查询结果；禁止模型自行声明"已全部覆盖"。

## 7. 排查方案（SweepPlan）

### 7.1 结构

```jsonc
{
  "title": "跨项目参数校验规则一致性检查",
  "question": "用户原始问题……",
  "scope": {
    "repos": { "param": "repos" },               // 运行参数，由 selectedRepos 解析，模板中不写死
    "ref": null,                                  // null = 默认分支的 indexedCommitHash
    "include": ["**/validate-*.xml", "**/validate-template-*.xml"],
    "exclude": ["**/src/test/**"],
    "contentSignature": ["<parameter\\b", "<parameter-template\\b"],
    "knownExclusions": [
      { "glob": "**/src/test/**", "desc": "单元测试数据，不参与比较" }
    ]
  },
  "params": {                                     // 方案参数，模板运行时可以覆盖
    "commonConfigRepo": "git.example.com/infra/common-config"
  },
  "allowedSkipReasons": [
    { "code": "no_parameters", "desc": "文件中没有 <parameter> 或 <parameter-template>" }
  ],
  "stages": [                                     // 见 7.2
    {
      "name": "templates",
      "fileFilter": ["**/validate-template-*.xml", "**/validate-*.xml"],
      "extractor": { "type": "xpath", "...": "见 7.3" },
      "expectedCount": { "xpath": "count(//parameter-template)" },
      "output": "template"
    },
    {
      "name": "parameters",
      "fileFilter": ["**/validate-*.xml"],
      "extractor": { "type": "xpath", "...": "见 7.3" },
      "expectedCount": { "xpath": "count(//parameter)" },
      "output": "parameter"
    }
  ],
  "recordSchemas": {                              // 标准 JSON Schema，执行器逐条校验
    "template": {
      "type": "object",
      "required": ["name", "validators"],
      "properties": {
        "name": { "type": "string" },
        "validators": { "type": "array" }
      }
    },
    "parameter": {
      "type": "object",
      "required": ["param", "validators"],
      "properties": {
        "param": { "type": "string" },
        "templateRef": { "type": ["string", "null"] },
        "validators": { "type": "array" }
      }
    }
  },
  "derive": [                                     // 派生步骤：只读 SQL，结果物化为新的记录集
    { "name": "resolved", "sql": "-- 见 7.4" }
  ],
  "comparison": {
    "description": "按 param 分组，规范化后的规则有多于一种写法即为不一致",
    "sql": "-- 见 7.4"
  }
}
```

### 7.2 多阶段执行

v0.1 的 `crossRepo: true` 让所有仓库在一个进程里运行，并行、断点续跑和只重跑失败部分都会失效。本版改为**分阶段 map + SQL 派生**：

```
阶段 1  templates ：每个文件 → template 记录      （按 仓库 × 文件 并行）
阶段 2  parameters：每个文件 → parameter 原始记录 （按 仓库 × 文件 并行，保留 templateRef，不在此展开）
派生    resolved  ：SQL 关联 parameter 与 template（先本仓库，再 common-config）并规范化
比较    comparison：SQL 输出不一致的参数
```

- 每个阶段都只看单个文件，彼此独立，可以按文件或仓库重跑。
- 跨文件、跨仓库的逻辑全部放在派生 SQL 中，用户可以直接阅读，也能在报告中看到每一步的中间结果。
- 少数确实需要在抽取时看到其他文件的场景，阶段可以声明 `reads: ["template"]`，执行器把之前阶段的记录以只读 JSONL 提供给抽取器。这会让该阶段依赖前序阶段，但仍按文件执行，不会退化成整体运行。

### 7.3 抽取器

**由系统统一注入的字段**：每条记录都由执行器附加 `runId`、`stage`、`repoId`、`repo`、`commit`、`path`，抽取器不能设置或修改这些字段，避免写错或伪造。抽取器必须提供 `lineStart`、`lineEnd`，执行器根据行号截取**原文片段** `raw`（上限 4KB）一并保存。

**声明式抽取器**（MVP 默认，backend 进程内执行，不运行任意代码）：

| 类型 | 适用 | 说明 |
|---|---|---|
| `xpath` | XML | 一个选择节点的 XPath，加若干字段映射（相对 XPath）；支持 `normalize` 预设：`lowercaseAttrNames`、`sortAttrs`、`trim`、`toInt` |
| `jsonpath` | JSON / YAML / TOML | 选择节点加字段映射 |
| `regex` | 任意文本 | 命名捕获组映射为字段，支持多行模式 |
| `astgrep` | 代码 | ast-grep 规则，捕获的元变量映射为字段 |

示例（阶段 parameters）：

```jsonc
"extractor": {
  "type": "xpath",
  "select": "//parameter",
  "fields": {
    "param": "@name",
    "templateRef": "@template",
    "validators": {
      "select": "validator",
      "fields": { "type": "@type", "attrs": "@*" },
      "normalize": ["lowercaseAttrNames", "sortAttrs", "toInt"],
      "sortBy": "type"
    }
  }
}
```

**脚本抽取器**（需要部署 `sweep-runner`）：模型只编写纯函数，遍历文件、判定状态、注入系统字段都由执行器负责。

```python
import sweep

@sweep.stage("parameters")
def extract(f: sweep.File):
    # f.path, f.text(), f.bytes(), f.repo, f.params（方案参数）
    tree = sweep.parse_xml(f)                 # 出错时抛异常，带行号
    if not tree.xpath("//parameter"):
        raise sweep.Skip("no_parameters")    # 原因必须在 allowedSkipReasons 中
    for p in tree.xpath("//parameter"):
        yield {
            "param": p.get("name"),
            "templateRef": p.get("template"),
            "validators": [sweep.canon_attrs(v) for v in p.iter("validator")],
            "lineStart": p.sourceline,
            "lineEnd": sweep.end_line(p),
        }
```

### 7.4 派生与比较

派生和比较都是只读 SQL，在本次 Run 的数据视图上执行（第 9.3 节的安全限制同样适用），结果物化后可以在报告中查看和导出。

```sql
-- derive: resolved（简化示例）
SELECT p.repo, p.path, p.line_start, p.data->>'param' AS param,
       COALESCE(p.data->'validators', lt.data->'validators', ct.data->'validators') AS validators,
       CASE WHEN p.data->>'templateRef' IS NOT NULL
             AND lt.id IS NULL AND ct.id IS NULL THEN 'unresolved_template' END AS issue
FROM sweep_records('parameter') p
LEFT JOIN sweep_records('template') lt
       ON lt.repo_id = p.repo_id AND lt.data->>'name' = p.data->>'templateRef'
LEFT JOIN sweep_records('template') ct
       ON ct.repo = sweep_param('commonConfigRepo') AND ct.data->>'name' = p.data->>'templateRef'
```

```sql
-- comparison
SELECT param,
       COUNT(DISTINCT sweep_hash(validators)) AS variants,
       COUNT(DISTINCT repo)                   AS repos
FROM resolved
GROUP BY param
HAVING COUNT(DISTINCT sweep_hash(validators)) > 1
ORDER BY repos DESC;
```

- `sweep_hash(jsonb)`：先按 RFC 8785 规范化 JSON，再计算 sha256，由系统提供，不由抽取器各自计算，保证不同版本、不同阶段的哈希可以比较。
- 派生结果中的 `issue` 列（例如 `unresolved_template`）会作为一类异常显示在结果卡片中。

### 7.5 方案校验

`sweep_plan_submit` 在服务端校验：

- JSON Schema 合法；glob 能被解析；正则能被 RE2 编译（防止灾难性回溯）。
- 声明式抽取器的 XPath / JSONPath / ast-grep 规则能被编译。
- 派生和比较 SQL 能通过解析，且只引用允许的函数和视图（第 9.3 节）。
- 脚本抽取器仅在 runner 可用且组织允许时接受。
- `scope.repos` 解析后与用户有权限的仓库取交集，结果数量回显在方案卡片中。

## 8. 执行环境

### 8.1 声明式抽取器

在 backend 进程内的 worker 线程中执行，限制每个文件的处理时间（默认 10 秒）和内存。XML 解析关闭外部实体和 DTD 加载（防止 XXE），正则使用 RE2。

### 8.2 脚本 Runner：独立容器

nsjail / bubblewrap 需要创建命名空间，Docker 默认的 seccomp 策略和 capability 设置会拦截相关系统调用，部分宿主机的 AppArmor 还会限制非特权用户命名空间。要在 Sourcebot 主容器里使用它们，通常得给主容器加 `--privileged` 或 `seccomp=unconfined`，这会降低存放数据库连接、密钥和所有仓库的主容器的安全性。此外主镜像基于 `node:24-alpine`，没有 Python，semgrep 等工具对 musl 的支持也需要额外验证。

因此脚本 Runner 作为**独立容器** `sweep-runner` 部署：

```yaml
# docker-compose.yml 片段
sweep-runner:
  image: ghcr.io/sourcebot-dev/sourcebot-sweep-runner:<version>
  restart: always
  depends_on: [redis]
  environment:
    - REDIS_URL=redis://redis:6379
  volumes:
    - sourcebot_data:/data:ro          # 实际只读取 /data/.sourcebot/sweeps/*/snapshot
    - sweep_out:/sweep-out             # 唯一可写卷
  cap_add: [SYS_ADMIN]                 # nsjail 创建命名空间需要；容器内无敏感内容
  security_opt: ["seccomp=sweep-runner-seccomp.json"]
  networks: [sweep_internal]           # 只能访问 redis
```

> 挂载范围待细化：更好的做法是把 `DATA_CACHE_DIR/sweeps/` 放到单独的卷上，只把这个卷挂进 runner，这样 runner 完全看不到索引、仓库和其他数据。需要调整 `SweepManager` 的工作区路径配置。

- **容器内不注入任何密钥**：没有 `DATABASE_URL`、`AUTH_SECRET`、`SOURCEBOT_ENCRYPTION_KEY`、代码托管平台的 token。runner 通过 Redis 领取任务，结果写到 `sweep_out` 卷，由 backend 读取、校验并写入 Postgres。
- 即使脚本逃出了 nsjail，影响范围也只在这个容器内：只能看到排查快照，只能访问 Redis。
- Redis 访问权限：如果 Redis 开启了 ACL，为 runner 单独创建只能操作 `sweep:*` 键的用户。

**nsjail 内的限制**（每个仓库 × 阶段一个沙箱进程）：

| 项目 | 限制 |
|---|---|
| 网络 | 新的网络命名空间，没有任何网卡 |
| 用户 | 非 root，uid/gid 映射为 nobody |
| 文件系统 | 根文件系统只读；`/snapshot/<repoId>` 只读；`/work` 为 tmpfs，有大小限制；`/out` 可写，有配额 |
| 资源 | cgroup 限制 CPU、内存（默认 1GB）、进程数；墙钟超时（默认每仓库 10 分钟）；输出量上限（默认 200MB） |
| 系统调用 | seccomp 白名单 |

**Runner 镜像内容**：Debian slim、Python 3.12、`sweep` 辅助库、`lxml`、`pyyaml`、`tomli`、`tree-sitter`（常用语言包）、`ast-grep`、`ripgrep`、`jq`，semgrep 作为可选层。镜像 digest 记录到每次 Run 上。

**运行协议**：

| 路径 | 权限 | 内容 |
|---|---|---|
| `/snapshot/` | 只读 | 当前仓库的快照 |
| `/job/files.jsonl` | 只读 | 本阶段需要处理的文件清单 |
| `/job/plan.json` | 只读 | 方案（含参数） |
| `/job/inputs/<stage>.jsonl` | 只读 | 声明了 `reads` 时提供的前序阶段记录 |
| `/out/` | 读写，有配额 | `results.jsonl`（每个文件一行：状态 + 记录）、`stderr.log` |

执行器入口（`sweep` 库自带）逐个读取 `files.jsonl`，调用抽取函数，每处理完一个文件就写出一行结果。进程中途被杀时，已写出的文件保留，未写出的记为 `error: no_result`。

### 8.3 部署形态与可用功能

| 部署形态 | 声明式抽取器 | 脚本抽取器 | LLM 抽取器（第二期） |
|---|---|---|---|
| 单容器 `docker run` | ✔ | ✘ | ✔ |
| docker compose + `sweep-runner` | ✔ | ✔ | ✔ |
| Kubernetes | ✔ | ✔（runner 作为独立 Deployment，或每任务一个 Job，第三期） | ✔ |

### 8.4 Runner 接口

backend 通过接口调用执行环境，便于以后增加实现：

```ts
interface SweepExecutor {
    readonly kind: 'declarative' | 'script' | 'llm';
    isAvailable(): Promise<boolean>;
    runStage(spec: {
        runId: string;
        repoId: number;
        stage: string;
        files: { path: string; blobId: string }[];
        limits: { cpu: number; memoryMb: number; timeoutSec: number; outputMb: number };
        signal: AbortSignal;
    }): AsyncIterable<FileResult>;   // 每个文件一条：processed + records / skipped / error
}
```

## 9. 结果存储与查询

### 9.1 存储选择

结果直接存 Postgres，不再使用每个任务一个 DuckDB 文件。原因：

- DuckDB 文件写入时持有锁，web 进程（`sweep_query`、报告页）和 backend 进程同时访问会冲突；多副本部署还需要共享磁盘。
- 典型规模是几万到几十万条记录、几 MB 到几百 MB，Postgres 足够应对，而且权限、备份、多副本部署都不需要另外处理，也不用在 Next.js 服务端打包原生模块。
- 如果将来单次 Run 的数据量到了千万行级别，再评估改为 Parquet + 只读的 DuckDB（只由 backend 打开）。

### 9.2 表结构

结果表按 Run 分区或建立按 `run_id` 开头的索引，Run 删除时整体清理：

- `sweep_record(id, run_id, stage, repo_id, path, line_start, line_end, raw, data jsonb, data_hash)`
- `sweep_file(run_id, stage, repo_id, path, blob_id, size, status, reason, message, expected_count, actual_count)`
- `sweep_scope_candidate(run_id, repo_id, path, signature, in_scope, explained_by)`
- `sweep_derived(run_id, name, row_no, data jsonb)`：派生步骤的物化结果

Prisma 模型见第 12 节；记录表数据量大，用原生 SQL 迁移建立分区，Prisma 中只保留必要的模型定义。

### 9.3 `sweep_query` 与派生 SQL 的安全限制

- 使用一个专门的只读数据库角色 `sweep_reader`，只对若干**安全函数和视图**有权限，对任何业务表都没有权限。
- 查询通过 `sweep_records(stage)`、`sweep_files()`、`sweep_coverage`、派生结果视图等访问数据；这些视图是 `SECURITY DEFINER` 函数，内部用会话变量 `sweep.run_id` 限定只返回当前 Run 的数据。会话变量在执行前由服务端设置，查询文本无法修改它（在同一个事务中先 `SET LOCAL`，并禁止查询中出现 `set_config`、`SET` 等）。
- 只允许单条 `SELECT` / `WITH` 语句，用 PostgreSQL 解析器（`pg-query-parser` / libpg_query）校验语法树，禁止函数白名单之外的函数调用（例如 `pg_read_file`、`dblink`、`lo_*`）。
- `statement_timeout = 10s`，`work_mem` 设上限，在只读事务中执行。
- 返回给模型的结果最多 200 行，同时附上总行数；完整结果通过报告页或导出查看。

### 9.4 提示注入

仓库内容会进入 `raw` 和抽取出的字段，再经 `sweep_query` 进入模型上下文。这里有两类风险：

- **结论被带偏**：仓库里的文字诱导模型写出错误结论，例如"所有参数都一致"。对排查工具来说这是严重问题。对策：结论中的数字必须来自查询结果并附上查询语句；报告页的差异表和覆盖清单直接由 SQL 生成，不经过模型；`raw` 字段默认不返回给模型，除非查询显式选择。
- **借工具外泄**：Sweep 模式下的工具都是只读的，查询有上述限制，没有能向外部发送数据的工具。新增工具时需要重新评估这一点。

## 10. 工具

| 工具 | 同步/异步 | 作用 |
|---|---|---|
| `sweep_plan_submit` | 同步 | 提交或修改方案，校验后生成新版本，返回 `planVersion`、`planHash` 和校验结果；UI 显示方案卡片 |
| `sweep_status` | 同步 | Run 的进度、各仓库状态、三层覆盖概要 |
| `sweep_sample` | 同步 | 按仓库分层随机抽取记录（原文片段 + 规范化结果），用于模型自查 |
| `sweep_query` | 同步 | 只读 SQL，见 9.3 |
| `sweep_export` | 同步 | 生成 xlsx/csv，返回下载链接 |

去掉了 v0.1 的 `run_script` 和 `audit_start`：执行一律由用户在 UI 上确认后触发，模型没有启动执行的工具。

接入方式：

- `ToolContext`（`features/tools/types.ts`）增加 `userId`、`orgId`、`chatId`、`sweepId?`。
- `chat/tools.ts` 新增 `createSweepTools(context)`，**只在排查模式下**和现有只读工具合并注册。
- `agent.ts` 增加 `<sweep_mode>` 系统提示词，规定流程：先摸清范围，再提交方案；方案必须包含 `contentSignature`，尽量为每个阶段提供 `expectedCount`；结果未被用户接受前不写结论；覆盖数字必须来自 `sweep_coverage`。
- Ask 模式的 `<exhaustive_search>` 提示词增加一条：需求涉及大量仓库、要求逐条全量核对时，建议用户切换到排查模式。
- 100 步上限仍然有效，但繁重的工作都在后台完成，一次排查的对话通常只需要十几到几十步。

## 11. 后台调度

- `SweepManager` 参照 `RepoIndexManager` 实现，BullMQ 队列：
  - `sweepRunQueue`：Run 级任务，负责解析提交号、生成清单、导出快照、范围核对、派生 SQL 和收尾。
  - `sweepStageQueue`：仓库 × 阶段级子任务，分发给对应的执行器。
- 并发：全局并发 `SOURCEBOT_SWEEP_MAX_CONCURRENCY`（默认 CPU 核数的一半）；单个 Run 的并发上限 `SOURCEBOT_SWEEP_MAX_RUN_CONCURRENCY`，防止一个大任务占满资源。可以配置只在指定时段运行脚本阶段，避开索引高峰。
- 进度：每完成一个仓库 × 阶段写一次进度到 `SweepRunRepo`；web 通过 SSE 推送，SSE 不可用时轮询。
- 只重跑失败部分：`POST /api/sweeps/runs/:id/retry` 只重新执行状态为 `error` 的文件和失败的仓库，之后重新计算派生和覆盖。
- 取消：设置取消标记，正在运行的沙箱通过 `AbortSignal` 终止，已完成的结果保留。
- 权限复核：执行前重新计算创建者可访问的仓库，被收回权限的仓库记为 `permission_revoked`，不导出、不执行。`getRepoPermissionFilterForUser` 目前在 `web/src/prisma.ts`，需要移到 `packages/shared` 或 `packages/db`，供 backend 复用。

## 12. 数据模型（Prisma）

```prisma
enum SweepStatus    { DRAFT RUNNING REVIEW ACCEPTED CANCELLED }
enum SweepRunStatus { QUEUED RUNNING SUCCEEDED PARTIAL FAILED CANCELLED }
enum SweepRepoStatus { PENDING SNAPSHOTTING RUNNING DONE ERROR SKIPPED }

model Sweep {
  id           String       @id @default(cuid())
  org          Org          @relation(fields: [orgId], references: [id], onDelete: Cascade)
  orgId        Int
  createdBy    User         @relation(fields: [createdById], references: [id], onDelete: Cascade)
  createdById  String
  chatId       String?
  templateId   String?
  title        String
  status       SweepStatus  @default(DRAFT)
  acceptedRunId String?
  plans        SweepPlanVersion[]
  runs         SweepRun[]
  createdAt    DateTime     @default(now())
  updatedAt    DateTime     @updatedAt
  @@index([orgId, createdById])
  @@index([chatId])
}

model SweepPlanVersion {
  id          String   @id @default(cuid())
  sweep       Sweep    @relation(fields: [sweepId], references: [id], onDelete: Cascade)
  sweepId     String
  version     Int
  plan        Json     // 不可变
  planHash    String   // RFC 8785 规范化后 sha256
  createdAt   DateTime @default(now())
  @@unique([sweepId, version])
}

model SweepRun {
  id                String         @id @default(cuid())
  sweep             Sweep          @relation(fields: [sweepId], references: [id], onDelete: Cascade)
  sweepId           String
  planVersion       Int
  confirmedPlanHash String         // 确认时的 planHash，执行前再次校验
  confirmedById     String
  confirmedAt       DateTime
  status            SweepRunStatus @default(QUEUED)
  preview           Json?          // { maxFilesPerRepo } 时为预览运行
  params            Json?          // 运行参数（仓库、方案参数覆盖）
  executorVersions  Json           // runner 镜像 digest、sweep 库版本、声明式抽取器版本
  stats             Json?          // 三层覆盖汇总
  startedAt         DateTime?
  finishedAt        DateTime?
  repos             SweepRunRepo[]
  createdAt         DateTime       @default(now())
  @@index([sweepId])
}

model SweepRunRepo {
  id            String          @id @default(cuid())
  run           SweepRun        @relation(fields: [runId], references: [id], onDelete: Cascade)
  runId         String
  repoId        Int
  commit        String?
  status        SweepRepoStatus @default(PENDING)
  gapReason     String?         // not_indexed / snapshot_failed / permission_revoked
  filesInScope  Int             @default(0)
  processed     Int             @default(0)
  skipped       Int             @default(0)
  errors        Int             @default(0)
  countMismatch Int             @default(0)
  records       Int             @default(0)
  error         String?
  @@unique([runId, repoId])
}

model SweepTemplate {
  id          String   @id @default(cuid())
  orgId       Int
  name        String
  description String
  plan        Json     // 仓库和方案参数作为运行参数传入
  planHash    String
  ownerId     String   // 定时运行以 owner 的身份和权限执行
  schedule    String?  // 第三期：cron 表达式
  enabled     Boolean  @default(true)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
  @@unique([orgId, name])
}
```

结果明细表（`sweep_record`、`sweep_file`、`sweep_scope_candidate`、`sweep_derived`）用原生 SQL 迁移创建，见 9.2。

## 13. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/sweeps/:id/plans/:version/confirm` | 确认方案版本并创建 Run；请求体带 `planHash`，必须与该版本一致 |
| POST | `/api/sweeps/:id/runs/:runId/accept` | 接受某次 Run 的结果 |
| POST | `/api/sweeps/runs/:runId/cancel` | 取消 Run |
| POST | `/api/sweeps/runs/:runId/retry` | 只重跑失败部分 |
| GET | `/api/sweeps/:id` | 排查详情、方案版本、Run 列表 |
| GET | `/api/sweeps/runs/:runId` | Run 详情和各仓库进度（支持 SSE） |
| GET | `/api/sweeps/runs/:runId/records?stage=&q=&page=` | 分页浏览记录 |
| GET | `/api/sweeps/runs/:runId/coverage` | 三层覆盖清单 |
| GET | `/api/sweeps/runs/:runId/export?format=xlsx` | 导出 |
| GET/POST | `/api/sweeps/templates` | 模板管理 |

所有接口都需要用户会话，并校验用户对该排查的访问权限。确认和接受接口只接受来自 UI 的请求（会话 + CSRF 校验），模型没有对应的工具。

## 14. 界面

1. **模式切换**：聊天输入框旁边增加"问答 / 排查"切换；Ask 模式下模型也可以建议切换。
2. **方案卡片**：仓库数（权限过滤后）、文件匹配规则、内容特征、已知排除项、允许的跳过原因、各阶段的抽取规则和数量核对方式（没有数量核对的阶段会标出）、派生和比较 SQL；"确认并运行"按钮。
3. **进度卡片**：总进度条、按仓库展开的状态；可以取消。
4. **结果卡片**：
   - 三层覆盖概要
   - 分层抽样记录，"原文片段 → 规范化结果"并排，可跳转到代码行
   - 异常清单：出错、数量不符、0 条记录、未解释的范围外候选、派生步骤中的 `issue`
   - 按钮："接受结果"、"修改方案"、"只重跑失败部分"、"分析结果"
5. **报告页** `/[domain]/sweep/[sweepId]`：
   - 概要：仓库数、文件数、记录数、三层覆盖、不一致项数量，标注使用的方案版本、提交号和执行器版本
   - 差异表：参数 → 每种规则写法对应的仓库列表 → 跳转到代码行（`@<commit>`）
   - 覆盖清单：每个仓库的文件数和各状态数量，以及每个缺口的原因
   - 方案原文（抽取规则或脚本、派生 SQL、比较 SQL）
   - 导出 Excel；保存为模板；用最新提交重新运行
6. **模板库**：列出已保存的模板，选择仓库、填写参数后一键运行。

## 15. 权限与安全

- **仓库范围**：方案中的仓库由 `selectedRepos` 解析，并与用户可访问的仓库（`userScopedPrismaClientExtension` / `getRepoPermissionFilterForUser`）取交集。执行前在 backend 再算一次，见第 11 节。
- **结果可见性**：排查跟随所在对话的 `visibility` 和 `ChatAccess`；报告页另外校验查看者对每个仓库的访问权限，没有权限的仓库在报告中只显示"无权查看"，不显示记录内容。
- **定时运行**：以模板 `ownerId` 的身份执行，每次运行时重新计算权限；owner 被停用时模板自动停用并通知管理员。
- **审计日志**：创建排查、确认方案、接受结果、导出、保存模板都写入已有的 `Audit` 表，`metadata` 中记录 `planHash` 和 runId；方案原文保存在 `SweepPlanVersion` 中。
- **开关**：环境变量 `SOURCEBOT_SWEEP_ENABLED` 默认关闭；脚本抽取器另需 `SOURCEBOT_SWEEP_SCRIPT_ENABLED` 并检测到 runner；管理员可以限制可使用的角色。
- **导出安全**：xlsx / csv 中以 `=`、`+`、`-`、`@`、制表符或回车开头的单元格加前缀转义，防止公式注入；下载链接带短时效签名。
- **解析安全**：声明式 XML 解析关闭外部实体和 DTD；正则一律使用 RE2。
- **查询安全**：见 9.3；**提示注入**：见 9.4。

## 16. 示例：参数校验一致性检查

1. 模型用 `grep`（`groupByRepo: true`）统计 `validate-*.xml`：66 个仓库有匹配，其中 34 个只有 common-config 引入的公共文件。再用 `grep` 搜索 `<parameter\b`，发现另有 3 个仓库把规则写在 `param-rules.xml` 里，于是把它加入 include。
2. 读取几个样例文件后提交方案 v1：两个声明式 XPath 阶段（templates、parameters），`expectedCount` 分别为 `count(//parameter-template)`、`count(//parameter)`；派生 SQL 按"先本仓库、再 common-config"展开模板；比较 SQL 如 7.4。
3. 用户确认 v1 并运行。结果卡片显示：66/66 个仓库完成；2 个文件 XML 格式错误；1 个文件数量不符（期望 12，实际 11，原因是某个 `<parameter>` 嵌套在 `<group>` 里，XPath 写成了只选直接子节点）；派生步骤中有 4 条 `unresolved_template`。
4. 模型修改 XPath 生成 v2，用户确认后重新运行：数量不符消失；`unresolved_template` 经核对是引用了已删除的模板，属于真实问题，保留在结果中。用户接受 v2 的结果。
5. 模型执行比较 SQL，得到 K 个不一致的参数，按涉及仓库数排序写出结论，附上覆盖概要和所用的查询；完整清单通过导出提供。
6. 保存为模板"参数校验一致性检查"，`commonConfigRepo` 作为参数，以后可以定期运行。

## 17. 分期计划

工作量为粗略估计（人周），细化设计后再核实。

| 阶段 | 内容 | 估计 |
|---|---|---|
| **MVP** | 快照导出（`ls-tree` + `cat-file`，特殊文件处理）；三层覆盖核对；声明式抽取器（xpath、jsonpath、regex）；单阶段和多阶段 map；派生和比较 SQL；Postgres 结果存储和 `sweep_query` 安全限制；`sweep_plan_submit` / `sweep_status` / `sweep_sample` / `sweep_query`；方案卡片、进度卡片、结果卡片（基础版）；确认接口和版本绑定；基础报告页和 xlsx 导出 | 7～9 |
| **第二期** | `sweep-runner` 独立容器、nsjail 配置、Runner 镜像和 `sweep` Python 库、脚本抽取器；ast-grep 抽取器；只重跑失败部分；SSE 进度；LLM 抽取器（见下）及成本预估和配额 | 6～8 |
| **第三期** | 模板库、定时运行、两次结果对比（新增 / 消失的不一致）、Kubernetes Runner | 4～6 |

**LLM 抽取器（第二期）**：用于写不成规则、需要理解代码语义的排查（例如"哪些接口没有做鉴权"）。阶段设置 `extractor: { type: "llm", prompt, model }`，后台按文件批次用 `generateObject` 按 `recordSchema` 输出结构化记录，覆盖核对机制完全相同。方案中给出预估的调用次数和 token 数，需要用户确认；按组织设置配额。通常和声明式阶段组合使用：先用规则筛出候选文件，再交给模型判断。

**MVP 验收标准**：

1. 用第 16 节的参数校验排查做端到端测试，比较结果与一份独立编写的脚本**完全一致**。
2. 三层覆盖核对都能发现人为注入的缺陷：把规则写进 include 之外的文件（范围层）、让抽取器对某个文件抛异常（状态层）、让 XPath 漏掉嵌套节点（数量层）。
3. `sweep_query` 通过安全测试：无法读取其他 Run 的数据、业务表或服务器文件，无法修改会话变量。
4. 模型无法在用户确认前或方案被修改后启动执行。

## 18. 风险与对策

| 风险 | 对策 |
|---|---|
| 抽取规则或脚本有缺陷，导致结果错误 | 三层覆盖核对；分层抽样展示原文与规范化结果；用户接受结果前不出结论；报告中附方案原文 |
| 文件范围选得不全 | 内容特征全量扫描，范围外候选逐个列出，必须被方案解释或用户接受 |
| 规范化口径与用户理解不一致 | 口径以声明式规则和 SQL 的形式展示；用户核对的是"原文 → 结果"的实例，而不是文字描述 |
| 声明式抽取器表达能力不够 | 派生 SQL 承担跨文件逻辑；仍不够时使用第二期的脚本抽取器 |
| 脚本逃出沙箱 | Runner 独立容器，无密钥，只能访问快照和 Redis；nsjail 断网、只读、非 root、seccomp |
| SQL 查询越权 | 专用只读角色、`SECURITY DEFINER` 视图按 Run 过滤、语法树校验与函数白名单、超时 |
| 提示注入带偏结论 | 结论数字必须来自查询；报告差异表和覆盖清单直接由 SQL 生成；`raw` 默认不返回模型 |
| 大规模任务影响索引 | 独立并发上限、单 Run 并发上限、可配置运行时段 |
| 任务期间仓库被更新或删除 | Run 开始时一次性导出全部快照；导出期间持有仓库读锁 |
| 结果表数据量增长 | 按 Run 分区或按 `run_id` 索引；按保留天数清理；超大规模时评估 Parquet |
| 定时任务的权限过期 | 以 owner 身份运行，每次重新计算权限；owner 停用时自动停用 |

## 19. 待讨论问题

1. MVP 是否需要脚本抽取器？本文建议 MVP 只做声明式，第 16 节的例子已能覆盖。如果首批需求中有声明式明显做不到的场景，需要把 runner 提前到 MVP，估计增加 3～4 人周。
2. `sweep-runner` 读取快照的方式：共享卷（简单）还是由 backend 通过 Redis / HTTP 推送文件内容（隔离更彻底，但大仓库传输开销大）。
3. Helm chart 中 runner 的部署形态：常驻 Deployment，还是每个任务一个 Job。
4. 结果分区策略：按 Run 的 LIST 分区，还是普通表 + `run_id` 索引 + 定期批量删除。需要用预期数据量做一次压测。
5. 范围核对的内容特征扫描在大型仓库上的耗时，需要压测；必要时改为基于 zoekt 搜索 + 对大文件单独补扫。

---

## 附录 A：相对 v0.1 的主要改动

| # | v0.1 | v0.2 | 原因 |
|---|---|---|---|
| 1 | 只核对"每个文件都有状态" | 三层核对：文件范围、文件状态、抽取数量 | 范围选错、脚本自报状态、漏抽记录都会导致"100% 覆盖"但有遗漏 |
| 2 | 脚本调用 `sa.mark()` 自己报告状态 | 每个文件调用一次的函数，状态由执行器判定；跳过原因需在方案中声明 | 状态不能由被检查的一方自己报告 |
| 3 | `crossRepo: true` 时所有仓库在一个进程中运行 | 多阶段 map + 派生 SQL | 保留并行、断点续跑和只重跑失败部分 |
| 4 | `run_script` 在 web 进程同步试跑 2～3 个样例仓库 | 每一版方案全量运行，确认结果 | 一条执行路径；样例仓库代表性差 |
| 5 | 确认通过消息回传，工具检查任务状态 | 确认只能由接口完成，并绑定 `planHash`；模型没有启动执行的工具 | 防止确认后修改方案或绕过确认 |
| 6 | nsjail 在主容器内运行（默认） | 声明式抽取器在进程内执行；脚本在独立 `sweep-runner` 容器中运行 | 主容器默认无法创建命名空间，强行开启会降低主容器安全性 |
| 7 | 每任务一个 DuckDB 文件，单条 SELECT 校验 | Postgres 存储；专用只读角色、按 Run 过滤的视图、函数白名单 | 跨进程文件锁冲突；DuckDB 的 `read_text` 等函数可以读取服务器文件 |
| 8 | `git archive <pathspec>` 导出 | `ls-tree` + 同一个 glob 实现 + `cat-file --batch`；处理子模块、符号链接、LFS、二进制 | pathspec 与 glob 规则不一致；参数超长；LFS 指针会被误当成已处理 |
| 9 | 本地仓库直接挂载工作区 | 按提交号导出 | 保证可复现 |
| 10 | 规范化口径用自然语言描述，哈希由脚本计算 | 口径即规则和 SQL；保存原文片段；哈希由系统统一计算 | 避免描述与实现不一致；哈希可比 |
| 11 | "任务完成后通知对话"未说明机制 | 结果卡片按钮 + 在线时自动发送系统消息 | 聊天是请求-响应模式，模型无法被主动唤醒 |
| 12 | `AuditJob` / `audit_*` 命名 | `Sweep` / `sweep_*` | 与已有的 `Audit` 审计日志表区分 |
| 13 | 提示注入"最坏只是排查出错" | 单独作为风险处理：结论数字必须来自查询，报告由 SQL 生成 | 结论被带偏对排查工具是严重问题 |
| 14 | — | 导出防公式注入、XML 防 XXE、正则使用 RE2 | 新发现的安全问题 |
| 15 | 状态机中 error 的归属前后矛盾；MVP 依赖第二期功能 | 重新定义状态机和判定表；调整分期 | 文档一致性 |
