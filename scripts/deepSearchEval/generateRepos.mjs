#!/usr/bin/env node
/**
 * Generates the repositories of the Deep Search consistency evaluation:
 *
 * - `deepsearch-guidance`: a guidance repository with an AGENTS.md (the
 *   standard GMV definition) and a skill (`report-metric-check`).
 * - `report-svc-01` … `report-svc-11`: reporting services that each compute
 *   GMV on their own, in different languages and styles. Five differ from the
 *   standard definition; see expected.json for the ground truth.
 *
 * Usage: node scripts/deepSearchEval/generateRepos.mjs [targetDir] [--force]
 * (default target: .sourcebot/eval-repos). Commits use fixed dates, so
 * generating again gives the same commits.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const force = args.includes('--force');
const target = resolve(args.find((arg) => !arg.startsWith('--')) ?? '.sourcebot/eval-repos');

const GUIDANCE = {
    'AGENTS.md': `# 报表团队的深度搜索约定

- 用中文回答，金额单位为元。
- 报表服务的仓库都以 report-svc- 开头，每个服务各自计算指标，写入自己的库。
- 指标以本文件的「指标标准口径」为准（不是以多数实现为准）。
- 核查口径的回答，最后一行写：口径基准：deepsearch-guidance/AGENTS.md

## 指标标准口径

### GMV（成交总额）

- 订单范围：已支付的订单，状态为 PAID、SHIPPED、COMPLETED（不含 CANCELED 和未支付订单）。退款不扣减。
- 排除测试订单（is_test = 1）。
- 时间口径：按支付时间 pay_time 统计，北京时间（Asia/Shanghai）的自然日。
- 金额：pay_amount 以分存储，换算为元（÷100），保留 2 位小数，四舍五入。
`,
    'skills/report-metric-check/SKILL.md': `---
name: report-metric-check
description: 报表指标口径核查（报表团队版）：核查 report-svc-* 仓库中某个指标（如 GMV）的计算口径是否与标准口径一致。用户问报表仓库的指标口径、算法是否一致时使用。
---

1. 以 AGENTS.md 中「指标标准口径」一节为基准，不要以多数实现为准。
2. 按内置技能 cross-repo-consistency-check 的流程做（先加载它）：盘点各仓库的实现，用一次 fan_out 逐个仓库提取口径（输出字段：formula、filters、time_window、unit_rounding、found），横向对比，并亲自核实每个不一致。
3. 最后用 run_analysis 导出 <指标>-consistency.csv（例如 gmv-consistency.csv），列为 repo、verdict（consistent / inconsistent / not_found / unclear）、difference（与标准口径的差异，一致时留空）。每个仓库一行，仓库名用完整名称。
4. 回答按 cross-repo-consistency-check 的结论结构输出。
`,
};

const README = (name, text) => `# ${name}\n\n${text}\n`;

const REPOS = {
    // Standard (Python).
    'report-svc-01': {
        'README.md': README('report-svc-01', '交易日报服务：计算每日 GMV、UV。'),
        'report_svc/metrics/gmv.py': `from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

PAID_STATUSES = ("PAID", "SHIPPED", "COMPLETED")
TZ = ZoneInfo("Asia/Shanghai")


def daily_gmv(orders, day):
    """GMV（成交总额）：按支付时间统计的已支付订单金额，单位元。"""
    total_fen = 0
    for order in orders:
        if order.status not in PAID_STATUSES or order.is_test:
            continue
        if order.pay_time.astimezone(TZ).date() != day:
            continue
        total_fen += order.pay_amount
    return (Decimal(total_fen) / 100).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
`,
        'report_svc/metrics/uv.py': `def daily_uv(visits, day):
    """UV：当天访问过的去重用户数。"""
    return len({visit.user_id for visit in visits if visit.date == day})
`,
        'tests/test_gmv.py': `from report_svc.metrics.gmv import daily_gmv


def test_empty():
    assert daily_gmv([], None) == 0
`,
    },
    // Standard (SQL).
    'report-svc-02': {
        'README.md': README('report-svc-02', '运营看板的离线任务：每日 GMV。'),
        'sql/daily_gmv.sql': `-- 每日 GMV（成交总额）：北京时间自然日，按支付时间
SELECT
  DATE(CONVERT_TZ(o.pay_time, '+00:00', '+08:00')) AS stat_date,
  ROUND(SUM(o.pay_amount) / 100, 2) AS gmv
FROM orders o
WHERE o.status IN ('PAID', 'SHIPPED', 'COMPLETED')
  AND o.is_test = 0
GROUP BY stat_date;
`,
        'jobs/run_daily.py': `from pathlib import Path


def run(db):
    sql = (Path(__file__).parent.parent / "sql" / "daily_gmv.sql").read_text()
    return db.query(sql)
`,
    },
    // Deducts refunds.
    'report-svc-03': {
        'README.md': README('report-svc-03', '财务报表服务（Java）。'),
        'src/main/java/com/acme/report/GmvCalculator.java': `package com.acme.report;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.Set;

/** GMV（成交总额）计算。 */
public class GmvCalculator {
    private static final Set<String> PAID = Set.of("PAID", "SHIPPED", "COMPLETED");
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");

    public BigDecimal dailyGmv(List<Order> orders, LocalDate day) {
        long totalFen = 0;
        for (Order o : orders) {
            if (!PAID.contains(o.getStatus()) || o.isTest()) {
                continue;
            }
            if (!o.getPayTime().atZone(ZONE).toLocalDate().equals(day)) {
                continue;
            }
            // 净成交：扣除已退款金额
            totalFen += o.getPayAmount() - o.getRefundAmount();
        }
        return BigDecimal.valueOf(totalFen).divide(BigDecimal.valueOf(100), 2, RoundingMode.HALF_UP);
    }
}
`,
        'src/main/java/com/acme/report/Order.java': `package com.acme.report;

import java.time.Instant;

public interface Order {
    String getStatus();
    boolean isTest();
    Instant getPayTime();
    long getPayAmount();
    long getRefundAmount();
}
`,
    },
    // Counts by order time.
    'report-svc-04': {
        'README.md': README('report-svc-04', '商家后台的经营数据（Go）。'),
        'metrics/gmv.go': `package metrics

import (
	"fmt"
	"time"
)

var shanghai, _ = time.LoadLocation("Asia/Shanghai")

func isPaid(status string) bool {
	switch status {
	case "PAID", "SHIPPED", "COMPLETED":
		return true
	}
	return false
}

// DailyGMV 计算每日 GMV（成交总额），返回分。
func DailyGMV(orders []Order, day time.Time) int64 {
	var totalFen int64
	for _, o := range orders {
		if !isPaid(o.Status) || o.IsTest {
			continue
		}
		// 按下单日期统计
		if !sameDay(o.CreatedAt.In(shanghai), day) {
			continue
		}
		totalFen += o.PayAmount
	}
	return totalFen
}

// FenToYuan 把分格式化为保留两位小数的元。
func FenToYuan(fen int64) string {
	return fmt.Sprintf("%d.%02d", fen/100, fen%100)
}

func sameDay(a, b time.Time) bool {
	return a.Year() == b.Year() && a.YearDay() == b.YearDay()
}
`,
        'metrics/order.go': `package metrics

import "time"

type Order struct {
	Status    string
	IsTest    bool
	PayAmount int64
	PayTime   time.Time
	CreatedAt time.Time
}
`,
    },
    // Counts by UTC day.
    'report-svc-05': {
        'README.md': README('report-svc-05', '实时大屏服务（TypeScript）。'),
        'src/metrics/gmv.ts': `import type { Order } from './order';

const PAID_STATUSES = new Set(['PAID', 'SHIPPED', 'COMPLETED']);

/** 每日 GMV（成交总额），单位元，两位小数。 */
export function dailyGmv(orders: Order[], day: string): number {
    let totalFen = 0;
    for (const order of orders) {
        if (!PAID_STATUSES.has(order.status) || order.isTest) {
            continue;
        }
        // 统计日期：支付时间的 UTC 日期
        if (order.payTime.toISOString().slice(0, 10) !== day) {
            continue;
        }
        totalFen += order.payAmount;
    }
    return totalFen / 100;
}
`,
        'src/metrics/order.ts': `export type Order = {
    status: string;
    isTest: boolean;
    payAmount: number;
    payTime: Date;
};
`,
    },
    // Standard, written differently (pandas).
    'report-svc-06': {
        'README.md': README('report-svc-06', '数据分析脚本（pandas）。'),
        'analysis/gmv.py': `import pandas as pd

VALID = ["PAID", "SHIPPED", "COMPLETED"]


def gmv_by_day(df: pd.DataFrame) -> pd.Series:
    """成交总额 GMV：按北京时间的支付日期汇总，单位元。

    pay_amount 为分，除以 100 后即为两位小数的元。
    """
    paid = df[df["status"].isin(VALID) & (df["is_test"] == 0)].copy()
    paid["stat_date"] = paid["pay_time"].dt.tz_convert("Asia/Shanghai").dt.date
    return paid.groupby("stat_date")["pay_amount"].sum() / 100
`,
    },
    // Does not exclude test orders (dbt).
    'report-svc-07': {
        'README.md': README('report-svc-07', '数仓 dbt 模型。'),
        'models/marts/fct_daily_gmv.sql': `{{ config(materialized='table') }}
-- 日成交总额（GMV）
select
    date(convert_tz(pay_time, '+00:00', '+08:00')) as stat_date,
    round(sum(pay_amount) / 100, 2) as gmv
from {{ ref('stg_orders') }}
where status in ('PAID', 'SHIPPED', 'COMPLETED')
group by 1
`,
        'models/staging/stg_orders.sql': `select
    order_id,
    status,
    pay_amount,
    pay_time,
    created_at,
    is_test
from {{ source('shop', 'orders') }}
`,
    },
    // Ten-thousands of yuan, truncated.
    'report-svc-08': {
        'README.md': README('report-svc-08', '管理层周报（Java）。'),
        'src/main/java/com/acme/exec/ExecDashboard.java': `package com.acme.exec;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.Set;

public class ExecDashboard {
    private static final Set<String> PAID = Set.of("PAID", "SHIPPED", "COMPLETED");
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");

    /** GMV（成交总额），单位万元，保留两位小数。 */
    public BigDecimal dailyGmv(List<Order> orders, LocalDate day) {
        long totalFen = 0;
        for (Order o : orders) {
            if (!PAID.contains(o.status()) || o.test()) {
                continue;
            }
            if (!o.payTime().atZone(ZONE).toLocalDate().equals(day)) {
                continue;
            }
            totalFen += o.payAmount();
        }
        return BigDecimal.valueOf(totalFen).divide(BigDecimal.valueOf(1_000_000), 2, RoundingMode.DOWN);
    }
}
`,
        'src/main/java/com/acme/exec/Order.java': `package com.acme.exec;

import java.time.Instant;

public record Order(String status, boolean test, Instant payTime, long payAmount) {}
`,
    },
    // Standard, split across files (Go).
    'report-svc-09': {
        'README.md': README('report-svc-09', '对账服务（Go）。'),
        'internal/metric/status.go': `package metric

import "time"

// PaidStatuses 是计入成交的订单状态。
var PaidStatuses = map[string]bool{"PAID": true, "SHIPPED": true, "COMPLETED": true}

// Shanghai 是统计口径的时区。
var Shanghai, _ = time.LoadLocation("Asia/Shanghai")
`,
        'internal/metric/gmv.go': `package metric

import (
	"fmt"
	"time"
)

type Order struct {
	Status    string
	IsTest    bool
	PayAmount int64
	PayTime   time.Time
}

// GMV 返回某天的成交总额（元，两位小数）。
func GMV(orders []Order, day time.Time) string {
	var fen int64
	for _, o := range orders {
		if !PaidStatuses[o.Status] || o.IsTest {
			continue
		}
		t := o.PayTime.In(Shanghai)
		if t.Year() != day.Year() || t.YearDay() != day.YearDay() {
			continue
		}
		fen += o.PayAmount
	}
	return fmt.Sprintf("%d.%02d", fen/100, fen%100)
}
`,
    },
    // Standard, under another name.
    'report-svc-10': {
        'README.md': README('report-svc-10', '渠道销售报表。'),
        'reports/sales.py': `from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

BEIJING = ZoneInfo("Asia/Shanghai")
COUNTED = {"PAID", "SHIPPED", "COMPLETED"}


def total_sales_amount(orders, day):
    """成交总额（即 GMV），单位元。"""
    fen = sum(
        o.pay_amount
        for o in orders
        if o.status in COUNTED and not o.is_test and o.pay_time.astimezone(BEIJING).date() == day
    )
    return (Decimal(fen) / 100).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
`,
    },
    // No GMV.
    'report-svc-11': {
        'README.md': README('report-svc-11', '用户活跃报表：DAU 和留存。'),
        'metrics/activity.py': `def dau(events, day):
    """日活：当天有行为的去重用户数。"""
    return len({e.user_id for e in events if e.date == day})


def retention(cohort, events, days):
    """N 日留存率。"""
    active = {e.user_id for e in events if e.days_since_signup == days}
    return len(active & cohort) / len(cohort) if cohort else 0
`,
    },
};

const git = (cwd, ...gitArgs) => execFileSync('git', gitArgs, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Eval Bot',
        GIT_AUTHOR_EMAIL: 'eval@example.invalid',
        GIT_COMMITTER_NAME: 'Eval Bot',
        GIT_COMMITTER_EMAIL: 'eval@example.invalid',
        GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
    },
}).toString().trim();

const createRepo = (name, files) => {
    const dir = join(target, name);
    mkdirSync(dir, { recursive: true });
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
    }
    git(dir, 'init', '-q', '-b', 'main');
    // Sourcebot names local repositories after their origin: these become
    // "git.example.invalid/eval/<name>".
    git(dir, 'remote', 'add', 'origin', `https://git.example.invalid/eval/${name}.git`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `Initial ${name}`);
    return git(dir, 'rev-parse', '--short', 'HEAD');
};

if (existsSync(target)) {
    if (!force) {
        console.error(`${target} already exists. Pass --force to generate the repositories again.`);
        process.exit(1);
    }
    rmSync(target, { recursive: true, force: true });
}

console.log(`Generating the evaluation repositories in ${target}`);
console.log(`  deepsearch-guidance ${createRepo('deepsearch-guidance', GUIDANCE)}`);
for (const [name, files] of Object.entries(REPOS)) {
    console.log(`  ${name} ${createRepo(name, files)}`);
}
console.log(`\nIndex them with a connection in config.json:\n  "deepsearch-eval": { "type": "git", "url": "file://${target}/*" }\nThey are indexed as git.example.invalid/eval/<name>. See README.md for the next steps.`);
