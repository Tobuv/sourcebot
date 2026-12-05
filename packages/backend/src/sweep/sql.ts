import { PrismaClient } from "@sourcebot/db";
import { loadModule, parse } from "libpg-query";
import { deparse } from "pgsql-deparser";

/**
 * Safe execution of model / plan written SQL against the results of a single run.
 *
 * 1. The statement is parsed with the PostgreSQL parser (libpg_query) and its syntax tree
 *    is checked against allowlists: node types, functions, type casts and relations.
 *    Only relations of the current run (injected as CTEs) and the query's own CTEs can be
 *    referenced; the application tables cannot.
 * 2. The run's relations are injected into the statement's WITH clause and the tree is
 *    deparsed back to SQL.
 * 3. The statement runs in a READ ONLY transaction with a statement timeout.
 *
 * @see design-docs/audit-mode-tech-design-v0.2.md §9.3
 */

export class SqlValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SqlValidationError";
    }
}

const MAX_SQL_LENGTH = 20_000;
const MAX_DEPTH = 200;

const ALLOWED_NODE_TYPES = new Set([
    "SelectStmt", "ResTarget", "ColumnRef", "String", "Integer", "Float", "Boolean", "A_Const",
    "A_Expr", "BoolExpr", "FuncCall", "TypeCast", "TypeName", "RangeVar", "RangeSubselect",
    "RangeFunction", "JoinExpr", "Alias", "SortBy", "WithClause", "CommonTableExpr", "NullTest",
    "BooleanTest", "CaseExpr", "CaseWhen", "CoalesceExpr", "MinMaxExpr", "SubLink", "A_ArrayExpr",
    "A_Indices", "A_Indirection", "A_Star", "List", "WindowDef", "GroupingSet", "RowExpr",
    "CollateClause", "BitString",
]);

const ALLOWED_FUNCTIONS = new Set([
    // aggregates
    "count", "sum", "avg", "min", "max", "array_agg", "string_agg", "jsonb_agg", "jsonb_object_agg",
    "bool_and", "bool_or", "every",
    // window
    "row_number", "rank", "dense_rank", "lag", "lead", "first_value", "last_value", "ntile",
    // jsonb
    "jsonb_array_elements", "jsonb_array_elements_text", "jsonb_each", "jsonb_each_text",
    "jsonb_object_keys", "jsonb_typeof", "jsonb_array_length", "jsonb_build_object",
    "jsonb_build_array", "jsonb_extract_path", "jsonb_extract_path_text", "to_jsonb",
    "jsonb_strip_nulls", "jsonb_path_query", "jsonb_path_query_array", "jsonb_path_query_first",
    "jsonb_path_exists", "jsonb_pretty",
    // strings
    "lower", "upper", "length", "char_length", "substring", "substr", "trim", "btrim", "ltrim",
    "rtrim", "replace", "split_part", "concat", "concat_ws", "left", "right", "position", "strpos",
    "regexp_replace", "regexp_match", "regexp_matches", "regexp_like", "starts_with", "md5",
    "format", "reverse", "repeat", "lpad", "rpad", "initcap", "translate",
    // numbers
    "abs", "round", "floor", "ceil", "ceiling", "trunc", "mod", "power", "sign",
    // arrays
    "array_length", "cardinality", "unnest", "array_to_string", "array_position", "array_remove",
    "array_cat", "array_append",
    // sweep
    "sweep_hash", "sweep_param",
]);

const ALLOWED_TYPES = new Set([
    "text", "varchar", "char", "bpchar", "int", "int2", "int4", "int8", "integer", "bigint",
    "smallint", "numeric", "decimal", "float4", "float8", "real", "bool", "boolean", "jsonb",
    "json", "date", "timestamp", "timestamptz",
]);

let moduleLoaded: Promise<void> | undefined;
const ensureParser = () => {
    moduleLoaded ??= loadModule();
    return moduleLoaded;
};

type AstNode = Record<string, unknown>;

const lastName = (names: unknown): string => {
    const list = Array.isArray(names) ? names : [];
    const last = list[list.length - 1] as { String?: { sval?: string } } | undefined;
    return last?.String?.sval ?? "";
};

const schemaOf = (names: unknown): string | undefined => {
    const list = Array.isArray(names) ? names : [];
    if (list.length < 2) {
        return undefined;
    }
    return (list[0] as { String?: { sval?: string } })?.String?.sval;
};

/** Parses a statement and returns its SelectStmt node. */
const parseSelect = async (sql: string): Promise<{ tree: AstNode; select: AstNode }> => {
    await ensureParser();
    let tree: AstNode;
    try {
        tree = await parse(sql) as AstNode;
    } catch (error) {
        throw new SqlValidationError(`SQL syntax error: ${error instanceof Error ? error.message : String(error)}`);
    }
    const stmts = (tree.stmts ?? []) as { stmt: AstNode }[];
    if (stmts.length !== 1) {
        throw new SqlValidationError("Exactly one SQL statement is allowed.");
    }
    const select = stmts[0].stmt.SelectStmt as AstNode | undefined;
    if (!select) {
        throw new SqlValidationError("Only SELECT statements (optionally with WITH) are allowed.");
    }
    return { tree, select };
};

const collectCteNames = (node: unknown, names: Set<string>, depth = 0) => {
    if (depth > MAX_DEPTH || node === null || typeof node !== "object") {
        return;
    }
    if (Array.isArray(node)) {
        node.forEach((child) => collectCteNames(child, names, depth + 1));
        return;
    }
    for (const [key, value] of Object.entries(node as AstNode)) {
        if (key === "CommonTableExpr") {
            const name = (value as AstNode).ctename;
            if (typeof name === "string") {
                names.add(name);
            }
        }
        collectCteNames(value, names, depth + 1);
    }
};

type ValidationContext = {
    relations: Set<string>;
    cteNames: Set<string>;
    params: Record<string, string | number | boolean>;
};

const validateTypeName = (typeName: AstNode) => {
    const name = lastName(typeName.names).toLowerCase();
    const schema = schemaOf(typeName.names);
    if ((schema && schema !== "pg_catalog") || !ALLOWED_TYPES.has(name)) {
        throw new SqlValidationError(`Casting to type "${name}" is not allowed.`);
    }
};

/** Validates the tree in place and rewrites `sweep_param('x')` calls into literals. */
const validateNode = (node: unknown, ctx: ValidationContext, depth: number): unknown => {
    if (depth > MAX_DEPTH) {
        throw new SqlValidationError("The query is nested too deeply.");
    }
    if (node === null || typeof node !== "object") {
        return node;
    }
    if (Array.isArray(node)) {
        return node.map((child) => validateNode(child, ctx, depth + 1));
    }

    const obj = node as AstNode;

    // Checks based on properties: some nodes appear without their type wrapper
    // (e.g. `typeName` of a TypeCast, `rel` of an IntoClause).
    if (typeof obj.relname === "string") {
        const name = obj.relname;
        if (obj.schemaname || obj.catalogname) {
            throw new SqlValidationError(`Schema qualified relations are not allowed ("${obj.schemaname}.${name}").`);
        }
        if (!ctx.relations.has(name) && !ctx.cteNames.has(name)) {
            throw new SqlValidationError(
                `Unknown relation "${name}". Available relations: ${[...ctx.relations].sort().join(", ")}.`,
            );
        }
    }
    if (obj.typeName && typeof obj.typeName === "object") {
        validateTypeName(obj.typeName as AstNode);
    }
    if ("TypeName" in obj) {
        validateTypeName(obj.TypeName as AstNode);
    }

    for (const [key, value] of Object.entries(obj)) {
        if (/^[A-Z]/.test(key)) {
            if (!ALLOWED_NODE_TYPES.has(key)) {
                throw new SqlValidationError(`"${key}" is not allowed in sweep queries.`);
            }
            const inner = value as AstNode;

            if (key === "SelectStmt") {
                if (inner.intoClause) {
                    throw new SqlValidationError("SELECT INTO is not allowed.");
                }
                if (inner.lockingClause) {
                    throw new SqlValidationError("Locking clauses (FOR UPDATE / SHARE) are not allowed.");
                }
            }

            if (key === "CommonTableExpr") {
                const query = inner.ctequery as AstNode | undefined;
                if (!query || !("SelectStmt" in query)) {
                    throw new SqlValidationError("WITH queries must be SELECT statements.");
                }
            }

            if (key === "FuncCall") {
                const name = lastName(inner.funcname);
                const schema = schemaOf(inner.funcname);
                if ((schema && schema !== "pg_catalog") || !ALLOWED_FUNCTIONS.has(name.toLowerCase())) {
                    throw new SqlValidationError(`Function "${schema ? `${schema}.` : ""}${name}" is not allowed in sweep queries.`);
                }
                if (name.toLowerCase() === "sweep_param") {
                    const args = (inner.args ?? []) as AstNode[];
                    const arg = args[0]?.A_Const as { sval?: { sval?: string } } | undefined;
                    const paramName = arg?.sval?.sval;
                    if (args.length !== 1 || paramName === undefined) {
                        throw new SqlValidationError("sweep_param() takes a single string literal.");
                    }
                    if (!(paramName in ctx.params)) {
                        throw new SqlValidationError(`Unknown plan parameter "${paramName}".`);
                    }
                    obj[key] = undefined;
                    delete obj[key];
                    obj.A_Const = { sval: { sval: String(ctx.params[paramName]) } };
                    continue;
                }
            }

        }
        obj[key] = validateNode(value, ctx, depth + 1);
    }
    return obj;
};

/**
 * Validates `sql` and returns an executable statement with `relations` (name → SELECT body)
 * injected as CTEs.
 */
export const prepareQuery = async (
    sql: string,
    relations: Record<string, string>,
    params: Record<string, string | number | boolean> = {},
): Promise<string> => {
    if (sql.length > MAX_SQL_LENGTH) {
        throw new SqlValidationError(`The query is longer than ${MAX_SQL_LENGTH} characters.`);
    }
    const { tree, select } = await parseSelect(sql);

    const cteNames = new Set<string>();
    collectCteNames(select, cteNames);
    for (const name of cteNames) {
        if (name in relations) {
            throw new SqlValidationError(`The CTE name "${name}" is reserved for a run relation.`);
        }
    }

    // Validate from the wrapped statement so that checks on `SelectStmt` apply to the top level too.
    validateNode((tree.stmts as { stmt: AstNode }[])[0].stmt, { relations: new Set(Object.keys(relations)), cteNames, params }, 0);

    // Inject the run's relations. Only relations the query references are added.
    const referenced = new Set<string>();
    JSON.stringify(select, (key, value) => {
        if (key === "RangeVar" && value && typeof value.relname === "string") {
            referenced.add(value.relname);
        }
        return value;
    });
    const injected = Object.entries(relations).filter(([name]) => referenced.has(name));
    if (injected.length > 0) {
        const cteSql = `WITH ${injected.map(([name, body]) => `${quoteIdent(name)} AS (${body})`).join(", ")} SELECT 1`;
        const { select: cteSelect } = await parseSelect(cteSql);
        const ours = ((cteSelect.withClause as AstNode).ctes) as unknown[];
        const withClause = (select.withClause as AstNode | undefined) ?? { ctes: [] };
        withClause.ctes = [...ours, ...((withClause.ctes as unknown[]) ?? [])];
        select.withClause = withClause;
    }

    return deparse(tree as never);
};

export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

export type QueryColumn = { name: string; type: "text" | "numeric" | "boolean" | "jsonb" };

export type QueryResult = {
    columns: QueryColumn[];
    rows: Record<string, unknown>[];
    totalRows: number;
    truncated: boolean;
};

/** Converts values returned by Prisma into plain JSON values. */
const toJsonValue = (value: unknown): unknown => {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === "bigint") {
        return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (typeof value === "object" && value !== null && "toNumber" in value && typeof (value as { toNumber: unknown }).toNumber === "function") {
        // Prisma.Decimal
        return (value as { toNumber: () => number }).toNumber();
    }
    if (Buffer.isBuffer(value)) {
        return value.toString("hex");
    }
    if (Array.isArray(value)) {
        return value.map(toJsonValue);
    }
    if (typeof value === "object") {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toJsonValue(v)]));
    }
    return value;
};

const inferColumns = (rows: Record<string, unknown>[], names: string[]): QueryColumn[] =>
    names.map((name) => {
        let type: QueryColumn["type"] | undefined;
        for (const row of rows) {
            const v = row[name];
            if (v === null || v === undefined) {
                continue;
            }
            const t: QueryColumn["type"] = typeof v === "number" ? "numeric"
                : typeof v === "boolean" ? "boolean"
                    : typeof v === "object" ? "jsonb"
                        : "text";
            if (type && type !== t) {
                return { name, type: "jsonb" };
            }
            type = t;
        }
        return { name, type: type ?? "text" };
    });

/**
 * Runs a prepared statement in a READ ONLY transaction. Returns at most `maxRows` rows
 * (or all rows when `maxRows` is undefined) and the total number of rows.
 */
export const executeReadOnly = async (
    prisma: PrismaClient,
    preparedSql: string,
    { timeoutMs, maxRows }: { timeoutMs: number; maxRows?: number },
): Promise<QueryResult> => {
    return prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
        await tx.$executeRawUnsafe("SET LOCAL work_mem = '64MB'");

        const body = preparedSql.trim().replace(/;\s*$/, "");
        let totalRows: number;
        let raw: Record<string, unknown>[];
        if (maxRows === undefined) {
            raw = await tx.$queryRawUnsafe<Record<string, unknown>[]>(body);
            totalRows = raw.length;
        } else {
            const countRows = await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM (${body}) AS q`);
            totalRows = Number(countRows[0]?.n ?? 0);
            raw = await tx.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM (${body}) AS q LIMIT ${Math.max(0, Math.floor(maxRows))}`);
        }

        const rows = raw.map((row) => toJsonValue(row) as Record<string, unknown>);
        const names = raw.length > 0 ? Object.keys(raw[0]) : [];
        return {
            columns: inferColumns(rows, names),
            rows,
            totalRows,
            truncated: rows.length < totalRows,
        };
    }, { timeout: timeoutMs + 5_000, maxWait: 10_000 });
};

/**
 * The relations available to SQL of a run (name → SELECT body).
 *
 * - `<stage>`: records of a stage (without the raw source text)
 * - `records`: records of all stages (with a `stage` column)
 * - `raw_snippets`: `record_id`, `raw` (the source text of a record)
 * - `files`: file status per stage
 * - `repos` / `coverage`: per repository coverage summary
 * - `scope_candidates`: results of the scope check
 * - `<derive step>`: materialized rows of earlier derive steps
 */
export const buildRunRelations = (
    runId: string,
    stageNames: string[],
    derived: { name: string; columns: QueryColumn[] }[],
): Record<string, string> => {
    const run = quoteLiteral(runId);
    const recordColumns = `r."id" AS id, r."repoId" AS repo_id, r."repoName" AS repo, r."commit" AS "commit", r."path" AS path, r."lineStart" AS line_start, r."lineEnd" AS line_end, r."data" AS data, r."dataHash" AS data_hash`;
    const relations: Record<string, string> = {
        records: `SELECT r."stage" AS stage, ${recordColumns} FROM "SweepRecord" r WHERE r."runId" = ${run}`,
        raw_snippets: `SELECT r."id" AS record_id, r."raw" AS raw FROM "SweepRecord" r WHERE r."runId" = ${run}`,
        files: `SELECT f."stage" AS stage, f."repoId" AS repo_id, rr."repoName" AS repo, f."path" AS path, f."status"::text AS status, f."reason" AS reason, f."message" AS message, f."expectedCount" AS expected_count, f."actualCount" AS actual_count FROM "SweepFile" f JOIN "SweepRunRepo" rr ON rr."runId" = f."runId" AND rr."repoId" = f."repoId" WHERE f."runId" = ${run}`,
        repos: `SELECT rr."repoId" AS repo_id, rr."repoName" AS repo, rr."commit" AS "commit", rr."status"::text AS status, rr."gapReason" AS gap_reason, rr."filesTotal" AS files_total, rr."filesInScope" AS files_in_scope, rr."processed" AS processed, rr."skipped" AS skipped, rr."errors" AS errors, rr."countMismatch" AS count_mismatch, rr."zeroRecords" AS zero_records, rr."records" AS records, rr."outOfScopeCandidates" AS out_of_scope_candidates, rr."unexplainedCandidates" AS unexplained_candidates FROM "SweepRunRepo" rr WHERE rr."runId" = ${run}`,
        scope_candidates: `SELECT c."repoId" AS repo_id, rr."repoName" AS repo, c."path" AS path, c."inScope" AS in_scope, c."explainedBy" AS explained_by FROM "SweepScopeCandidate" c JOIN "SweepRunRepo" rr ON rr."runId" = c."runId" AND rr."repoId" = c."repoId" WHERE c."runId" = ${run}`,
    };
    relations.coverage = relations.repos;

    for (const stage of stageNames) {
        relations[stage] = `SELECT ${recordColumns} FROM "SweepRecord" r WHERE r."runId" = ${run} AND r."stage" = ${quoteLiteral(stage)}`;
    }

    for (const step of derived) {
        const columns = step.columns.length === 0
            ? "NULL::text AS empty"
            : step.columns.map((c) => {
                const key = quoteLiteral(c.name);
                const expr = c.type === "jsonb" ? `d."data"->${key}`
                    : c.type === "numeric" ? `(d."data"->>${key})::numeric`
                        : c.type === "boolean" ? `(d."data"->>${key})::boolean`
                            : `d."data"->>${key}`;
                return `${expr} AS ${quoteIdent(c.name)}`;
            }).join(", ");
        relations[step.name] = `SELECT ${columns} FROM "SweepDerived" d WHERE d."runId" = ${run} AND d."name" = ${quoteLiteral(step.name)} ORDER BY d."rowNo"`;
    }

    return relations;
};
