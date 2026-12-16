# Deep Search 一致性核查评测

用一组埋了差异的测试仓库，检查深度搜索做“跨仓库实现一致性核查”时能不能找全、有没有误报，以及从仓库加载的指引和技能是否生效。

## 测试仓库

`generateRepos.mjs` 生成 12 个本地 git 仓库（默认在 `.sourcebot/eval-repos`，已被 git 忽略；提交时间固定，重复生成得到相同的提交）：

- `deepsearch-guidance`：指引仓库。
  - `AGENTS.md`：报表团队的约定和 GMV 标准口径（PAID/SHIPPED/COMPLETED，退款不扣减，排除 `is_test`，按 `pay_time` 的北京时间自然日，分 ÷ 100，保留 2 位四舍五入）。还要求核查口径的回答最后一行写“口径基准：deepsearch-guidance/AGENTS.md”，用来判断指引是否生效。
  - `skills/report-metric-check/SKILL.md`：要求加载内置技能 `cross-repo-consistency-check`，并导出 `gmv-consistency.csv`（列：repo、verdict、difference）。
- `report-svc-01` … `report-svc-11`：各自计算 GMV 的报表服务，语言和写法各不相同。标准答案见 `expected.json`：

| 仓库 | 写法 | 预期 |
|:---|:---|:---|
| 01 | Python，标准口径 | 一致 |
| 02 | SQL，标准口径 | 一致 |
| 03 | Java，扣减退款 | 不一致 |
| 04 | Go，按下单时间 `created_at` 归日 | 不一致 |
| 05 | TypeScript，按 UTC 日期归日 | 不一致 |
| 06 | pandas，写法不同但等价 | 一致 |
| 07 | dbt，没有排除测试订单 | 不一致 |
| 08 | Java，单位为万元且截断取整 | 不一致 |
| 09 | Go，逻辑拆在多个文件里，等价 | 一致 |
| 10 | Python，函数名是 `total_sales_amount`，等价 | 一致 |
| 11 | 只有日活和留存，没有 GMV | 未找到 |

## 运行

1. 生成仓库：

   ```bash
   node scripts/deepSearchEval/generateRepos.mjs          # 已存在时加 --force 重新生成
   ```

2. 在 `config.json` 里加一个连接，等待索引完成（仓库名为 `git.example.invalid/eval/<名称>`）：

   ```json
   "deepsearch-eval": { "type": "git", "url": "file:///<仓库根目录>/.sourcebot/eval-repos/*" }
   ```

   如果改动 config.json 后连接没有重新同步（连接配置没变时不会重新同步），把连接改个名字即可。

3. 在 设置 → 深度搜索 → 指引 的工作区（或个人）指引里，“从仓库加载”填 `git.example.invalid/eval/deepsearch-guidance`，保存后应显示“已读取 … · AGENTS.md … · 1 个技能：report-metric-check”。

4. 用深度模式提问，范围选 11 个 `report-svc-*` 仓库，例如：

   - 自动加载技能：“报表仓库（report-svc-*）里 GMV 的计算口径和标准口径一致吗？逐个仓库核查，找出不一致的仓库和具体差异。”
   - 显式调用技能并走子任务：“/report-metric-check 核查 report-svc-* 各仓库的 GMV 口径。按生产规模的做法来：用 fan_out 每个仓库一条，逐个判断后再汇总。”（超过 10 条会先试跑 5 条并等待确认）

   也可以用 REST API：`POST /api/v1/deepsearch/conversations`，带 `question`、`repos` 和 `"mode": "deep"`。

5. 问题完成后打分：

   ```bash
   SOURCEBOT_API_KEY=<API key> [SOURCEBOT_URL=http://localhost:3000] \
     node scripts/deepSearchEval/score.mjs <会话 id>
   ```

   脚本读取问题导出的 `gmv-consistency.csv`，输出每个仓库的判定、埋设差异的找全率、误报数、判定正确数、指引是否生效（回答最后一行），以及步数和 token。

## 参考结果（2026-12-16，deepseek-flash）

| 方式 | 找全率 | 误报 | 判定正确 | 指引生效 | 主智能体 | 子任务 |
|:---|:---|:---|:---|:---|:---|:---|
| 自动加载技能（智能体直接读 10 个实现，没有用子任务） | 5/5 | 0 | 11/11 | 是 | 9 步，15.3 万输入 token（85% 缓存命中） | — |
| `/report-metric-check` + 子任务（试跑 5 条 → 确认 → 跑完 11 条） | 5/5 | 0 | 11/11 | 是 | 10 步，22.2 万输入 token | 11 条，24 万输入 token（74% 缓存命中） |

测试仓库都很小，每条子任务平均约 2.4 万 token。真实仓库更大，每条的用量以确认卡片里根据试跑结果给出的预估为准。
