import type { CatalogSkill } from "./catalog";

/**
 * Skills shipped with Sourcebot. They have the lowest precedence: a
 * workspace or personal skill with the same name replaces them, which is
 * how a workspace adapts them (copy, then edit).
 */

const CROSS_REPO_CONSISTENCY_INSTRUCTIONS = `
# 跨仓库实现一致性核查

目标：找出同一逻辑（指标口径、业务规则、配置默认值、接口约定、错误码等）在不同仓库中实现不一致的地方。每个结论都要有代码证据，覆盖了哪些仓库要说清楚。

## 1. 明确核查对象
- 从问题中确定：核查的对象（例如指标"GMV""日活"）、它在代码里的各种叫法（中英文名、缩写、字段名、函数名，例如 gmv / GMV / gross_merchandise_value / 成交总额）、核查范围（哪些仓库）。
- 如果有公认的标准口径（用户给出的、文档里的、或某个基准仓库），记下来作为比较基准；没有的话，以多数实现为参照，并在结论里说明。
- 对象或叫法不清楚时，先用少量搜索了解代码里的写法，再铺开。

## 2. 盘点候选实现（不要漏）
- 用 \`run_analysis\` 在沙箱里用 \`sb.searchAll\` 搜索所有叫法，覆盖范围内的全部仓库；按仓库汇总命中的文件和行号，导出 CSV（至少包含 key、repo、path、hits 列）。
- 检查搜索结果是否完整：被截断或跳过的仓库要补搜，补不了的在结论里说明。
- 没有命中的仓库也要列出：它们可能用了别的名字，也可能确实没有实现，在汇总里归为"未找到"。
- 一个仓库里有多处实现（例如 SQL、代码、配置各一处）时，要求子任务都检查，或拆成多个条目。

## 3. 逐个仓库提取实现细节（fan_out）
- 用一次 \`fan_out\` 调用，把全部条目放在同一个批次里（不要拆成多批），每个仓库或每个实现位置一个子任务，条目用上一步导出的 CSV（itemsFile）。
- 任务说明要具体：要找的对象和它的各种叫法、候选文件和行号；要求子任务读代码确认，并沿调用链找到真正的计算逻辑（被调用的 SQL、函数、配置）。
- 建议的输出字段（按需要增减，字段越少越省 token）：
  - \`formula\`：计算公式或规则，用统一写法表述，例如 \`sum(order.amount) where status in (paid, shipped)\`
  - \`filters\`：过滤条件（订单状态、渠道、是否包含退款或测试数据等）
  - \`time_window\`：时间口径（自然日还是滚动 24 小时、时区、按下单时间还是支付时间）
  - \`unit_rounding\`：单位、币种、精度和取整方式
  - \`data_source\`：数据来源（表、接口、上游服务）
  - \`found\`：yes / no / unclear
- 要求子任务在 evidence 里给出实际读过的文件和行号；没有读到代码时不下结论（found 填 unclear）。
- 条目较多时，系统会先试跑几条，请用户确认后再全部运行，这是正常流程。用户提了意见，就按意见调整任务说明后重新调用。
- 没有 \`fan_out\` 工具时（不是深度模式）：仓库不超过 10 个，就用 \`code_finder\` 逐个仓库查；仓库更多时，先说明需要开启深度模式，再给出已有的部分结果。

## 4. 横向对比
- 用 \`run_analysis\` 读回 fan_out 导出的 JSON（\`sb.readArtifact\`），按公式、过滤条件、时间口径、单位精度、数据源等维度归一化后分组，统计每种写法对应哪些仓库。
- 判断差异时分三类：
  - 真正的口径差异（会导致数值不同）：例如是否扣除退款、时区不同、取整方式不同
  - 写法不同但等价（不算不一致）：例如变量名不同、SQL 和代码的逻辑等价
  - 无法判断：证据不足，单独列出，建议人工确认
- 对每个"不一致"，自己再读一遍关键代码核实，尤其是只出现一次的少数派写法，避免子任务误判造成误报。

## 5. 输出结论
按以下结构回答：
1. **结论摘要**：核查了多少个仓库，发现几种口径，有多少个仓库和基准（或多数）不一致。
2. **口径分组表**：每种写法一行（公式或关键差异、仓库数、仓库列表）。
3. **不一致明细**：每个有差异的仓库写清差异点、可能的影响（数值偏大还是偏小）和代码位置（用文件引用）。
4. **无法判断和未找到**：列出仓库和原因。
5. **覆盖情况**：搜索是否完整，fan_out 成功和失败的条数，没有覆盖到的仓库，以及导出的结果文件名。
6. **建议**：例如如何统一口径、哪些地方需要人工确认。

注意：
- 不要只看了几个仓库就说"全部一致"，覆盖情况要写明。
- 每个差异都要有代码位置作为证据。
- 在回答末尾列出结果文件（CSV/JSON），方便用户下载复核。
`.trim();

export const BUILTIN_SKILLS: CatalogSkill[] = [
    {
        id: 'builtin:cross-repo-consistency-check',
        name: 'cross-repo-consistency-check',
        description: '跨仓库实现一致性核查：检查同一逻辑在多个仓库中的实现是否一致，例如同名指标的计算口径、业务规则、配置默认值、接口约定或错误码。适用于"这些仓库里 GMV 的算法一致吗""哪些服务的重试策略和规范不一致"这类需要逐个仓库判断、再横向对比的问题。Checks whether the same logic (a metric formula, business rule, config default or API contract) is implemented consistently across many repositories.',
        instructions: CROSS_REPO_CONSISTENCY_INSTRUCTIONS,
        autoInvoke: true,
        origin: 'builtin',
    },
];
