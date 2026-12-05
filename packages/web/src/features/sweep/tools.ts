import 'server-only';

import { ToolDefinition } from "@/features/tools/types";
import { isServiceError } from "@/lib/utils";
import { SweepRunStats } from "@sourcebot/shared";
import { z } from "zod";
import { getChatSweep, getSweepView, queryRun, sampleRecords, submitPlan, SweepAuthContext } from "./sweep.server";

/** Context of the sweep tools. Only available in sweep mode for authenticated users. */
export type SweepToolContext = SweepAuthContext & {
    chatId: string;
    selectedRepos: string[];
};

const PLAN_DESCRIPTION = `The sweep plan (JSON). Shape:
{
  "title": string,
  "question": string,                       // the user's original question
  "scope": {
    "repos": string[],                      // optional, defaults to the chat's selected repositories
    "ref": string | null,                   // optional, null = indexed default branch
    "include": string[],                    // globs, e.g. ["**/validate-*.xml"]
    "exclude": string[],
    "contentSignature": string[],           // regexes every relevant file contains; files outside the scope that match are reported
    "knownExclusions": [{ "glob": string, "desc": string }]   // explains why matching files outside the scope are excluded
  },
  "params": { [name]: string | number | boolean },          // usable in SQL as sweep_param('name')
  "allowedSkipReasons": [{ "code": "snake_case", "desc": string }],
  "stages": [{
    "name": "snake_case",                   // also the SQL relation name of the stage's records
    "fileFilter": string[],                 // optional subset of the scope
    "extractor":
        { "type": "xpath", "select": "//parameter", "fields": { "param": "@name", "validators": { "select": "validator", "fields": { "type": "@type", "attrs": "@*" }, "normalize": [...], "sortBy": "type" } }, "normalize": [...], "skipIfEmpty": "reason_code" }
      | { "type": "jsonpath", "format": "auto"|"json"|"yaml"|"toml", "select": "$.dependencies[*]", "fields": { "name": "$.name" } }
      | { "type": "regex", "pattern": "(?<name>...)", "flags": "im", "fields": { "field": "groupName" } },
    "expectedCount": { "regex": string } | { "xpath": "count(//parameter)" } | { "jsonpath": string },   // strongly recommended
    "recordSchema": { JSON Schema }         // optional
  }],
  "derive": [{ "name": "snake_case", "sql": "SELECT ..." }],  // read-only SQL, materialized in order
  "comparison": { "description": string, "sql": "SELECT ..." } // the final result table
}
normalize operations: lowercaseKeys, lowercaseValues, trim, toNumber, sortArrays.
XPath: the default namespace is ignored; an expression ending with @* returns all attributes as an object.
SQL relations: <stage name> and records (id, repo_id, repo, commit, path, line_start, line_end, data jsonb, data_hash; records also has stage),
raw_snippets (record_id, raw), files (stage, repo_id, repo, path, status, reason, message, expected_count, actual_count),
repos / coverage (per repository counts), scope_candidates (repo, path, in_scope, explained_by) and earlier derive steps.
Functions: common aggregate, jsonb, string, number and window functions, sweep_hash(jsonb) and sweep_param('name').`;

export const sweepPlanSubmitDefinition = (context: SweepToolContext): ToolDefinition<'sweep_plan_submit', { plan: z.ZodType<unknown> }, { sweepId?: string; version?: number }> => ({
    name: 'sweep_plan_submit',
    title: 'Submit sweep plan',
    description: `Submits a sweep plan (or a new version of it). The plan is validated (globs, regexes, XPath/JSONPath, SQL) and shown to the user, who must confirm it before anything runs. You cannot start runs yourself.\n\n${PLAN_DESCRIPTION}`,
    inputSchema: z.object({ plan: z.any().describe('The plan object.') }),
    isReadOnly: false,
    isIdempotent: false,
    execute: async ({ plan }) => {
        const result = await submitPlan({ chatId: context.chatId, plan, selectedRepos: context.selectedRepos, ctx: context });
        if (isServiceError(result)) {
            return { output: `The plan was not saved.\n${result.message}`, metadata: {} };
        }
        return {
            output: [
                `Plan version ${result.version} saved for ${result.repoCount} repositories (hash ${result.planHash.slice(0, 12)}).`,
                `It is shown to the user in the sweep panel. The user must click "Confirm and run"; nothing runs before that.`,
                `Tell the user what the plan does and what they should check, then stop and wait.`,
            ].join('\n'),
            metadata: { sweepId: result.sweepId, version: result.version },
        };
    },
});

const formatStats = (stats: SweepRunStats) => {
    const lines = [
        `- repositories: ${stats.repos} (with gaps: ${stats.reposWithGaps})`,
        `- files: ${stats.filesTotal} total, ${stats.filesInScope} in scope; processed ${stats.processed}, skipped ${stats.skipped} ${JSON.stringify(stats.skippedByReason)}, errors ${stats.errors} ${JSON.stringify(stats.errorsByReason)}`,
        `- count mismatches: ${stats.countMismatch}; processed files with zero records: ${stats.zeroRecords}`,
        `- records: ${stats.records} ${JSON.stringify(stats.recordsByStage)}`,
        `- scope check: ${stats.outOfScopeCandidates} matching files outside the scope (${stats.unexplainedCandidates} unexplained); ${stats.inScopeWithoutSignature} files in scope without a signature match`,
        `- stages without a count check: ${stats.stagesWithoutCountCheck.length > 0 ? stats.stagesWithoutCountCheck.join(', ') : 'none'}`,
        ...stats.derived.map((d) => `- ${d.name}: ${d.error ? `ERROR ${d.error}` : `${d.rows} rows (${d.columns.map((c) => `${c.name} ${c.type}`).join(', ')})`}`),
    ];
    return lines.join('\n');
};

/** A summary of the chat's sweep, also injected into the system prompt in sweep mode. */
export const describeChatSweep = async (context: SweepToolContext): Promise<string> => {
    const sweep = await getChatSweep(context.chatId, context);
    if (!sweep) {
        return 'This chat has no sweep yet.';
    }
    const view = await getSweepView(sweep.id, context);
    if (isServiceError(view)) {
        return `The sweep could not be loaded: ${view.message}`;
    }
    const latest = view.versions[0];
    const run = view.runs[0];
    const lines = [
        `Sweep "${view.sweep.title}" (status ${view.sweep.status}).`,
        latest ? `Latest plan: version ${latest.version} (${latest.plan.scope.repos.length} repositories, stages: ${latest.plan.stages.map((s) => s.name).join(', ')}).` : 'No plan yet.',
    ];
    if (run) {
        lines.push(`Latest run: ${run.id}, plan version ${run.planVersion}, status ${run.status}${run.error ? ` (${run.error})` : ''}.`);
        if (run.status === 'QUEUED' || run.status === 'RUNNING') {
            const done = run.repos.filter((r) => r.status === 'DONE' || r.status === 'SKIPPED' || r.status === 'ERROR').length;
            lines.push(`Progress: ${done}/${run.repos.length} repositories.`);
        }
        if (run.stats) {
            lines.push('Coverage:', formatStats(run.stats));
        }
        if (view.sweep.acceptedRunId) {
            lines.push(`The user accepted run ${view.sweep.acceptedRunId}.`);
        }
    } else if (latest) {
        lines.push('The plan has not been confirmed by the user yet.');
    }
    return lines.join('\n');
};

export const sweepStatusDefinition = (context: SweepToolContext): ToolDefinition<'sweep_status', Record<string, never>, Record<string, never>> => ({
    name: 'sweep_status',
    title: 'Sweep status',
    description: 'Returns the status of this chat\'s sweep: the latest plan version, the latest run, its progress and its coverage (file and repository counts, errors, scope check and derive results).',
    inputSchema: z.object({}),
    isReadOnly: true,
    isIdempotent: true,
    execute: async () => ({ output: await describeChatSweep(context), metadata: {} }),
});

const getLatestFinishedRunId = async (context: SweepToolContext) => {
    const sweep = await getChatSweep(context.chatId, context);
    if (!sweep) {
        return undefined;
    }
    if (sweep.acceptedRunId) {
        return sweep.acceptedRunId;
    }
    const run = await context.prisma.sweepRun.findFirst({
        where: { sweepId: sweep.id, status: { in: ['SUCCEEDED', 'PARTIAL'] } },
        orderBy: { createdAt: 'desc' },
    });
    return run?.id;
};

export const sweepSampleDefinition = (context: SweepToolContext): ToolDefinition<'sweep_sample', { stage: z.ZodString; perRepo: z.ZodDefault<z.ZodNumber> }, Record<string, never>> => ({
    name: 'sweep_sample',
    title: 'Sample sweep records',
    description: 'Returns a random sample of extracted records of a stage (up to `perRepo` per repository) from the accepted run, or the latest finished run, with the source text of each record. Use it to check that extraction and normalization are correct.',
    inputSchema: z.object({
        stage: z.string().describe('The stage name.'),
        perRepo: z.number().int().min(1).max(10).default(2).describe('Records per repository.'),
    }),
    isReadOnly: true,
    isIdempotent: false,
    execute: async ({ stage, perRepo }) => {
        const runId = await getLatestFinishedRunId(context);
        if (!runId) {
            return { output: 'There is no finished run yet.', metadata: {} };
        }
        const records = await sampleRecords({ runId, stage, perRepo, ctx: context });
        if (isServiceError(records)) {
            return { output: records.message, metadata: {} };
        }
        if (records.length === 0) {
            return { output: `Stage "${stage}" has no records in run ${runId}.`, metadata: {} };
        }
        const output = records.map((r) => [
            `### ${r.repo} ${r.path}:${r.lineStart}-${r.lineEnd}`,
            '```',
            (r.raw ?? '').slice(0, 1500),
            '```',
            `data: ${JSON.stringify(r.data)}`,
        ].join('\n')).join('\n\n');
        return { output: `Run ${runId}, stage "${stage}":\n\n${output}`, metadata: {} };
    },
});

const formatTable = (columns: string[], rows: Record<string, unknown>[]) => {
    const cell = (v: unknown) => {
        const text = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
        return text.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 300);
    };
    return [
        `| ${columns.join(' | ')} |`,
        `| ${columns.map(() => '---').join(' | ')} |`,
        ...rows.map((row) => `| ${columns.map((c) => cell(row[c])).join(' | ')} |`),
    ].join('\n');
};

export const sweepQueryDefinition = (context: SweepToolContext): ToolDefinition<'sweep_query', { sql: z.ZodString; maxRows: z.ZodDefault<z.ZodNumber> }, { totalRows?: number }> => ({
    name: 'sweep_query',
    title: 'Query sweep results',
    description: 'Runs a read-only SQL SELECT against the accepted run (or the latest finished run). Returns at most `maxRows` rows and the total row count. Available relations: each stage name, records, raw_snippets, files, repos, coverage, scope_candidates, every derive step and comparison. Only one SELECT statement; common aggregate / jsonb / string functions, sweep_hash(jsonb) and sweep_param(name) are allowed.',
    inputSchema: z.object({
        sql: z.string().describe('A single SELECT statement.'),
        maxRows: z.number().int().min(1).max(200).default(50),
    }),
    isReadOnly: true,
    isIdempotent: true,
    execute: async ({ sql, maxRows }) => {
        const runId = await getLatestFinishedRunId(context);
        if (!runId) {
            return { output: 'There is no finished run yet.', metadata: {} };
        }
        const result = await queryRun({ runId, sql, maxRows, ctx: context });
        if (isServiceError(result)) {
            return { output: `Query failed: ${result.message}`, metadata: {} };
        }
        const columns = result.columns.map((c) => c.name);
        return {
            output: [
                `Run ${runId}. ${result.totalRows} rows${result.truncated ? `, showing the first ${result.rows.length}` : ''}.`,
                '',
                columns.length > 0 ? formatTable(columns, result.rows) : '(no rows)',
                '',
                'SQL:',
                '```sql',
                sql,
                '```',
            ].join('\n'),
            metadata: { totalRows: result.totalRows },
        };
    },
});
