import { SweepPlan, sweepPlanSchema } from "@sourcebot/shared";
import { JSONPath } from "jsonpath-plus";
import { getRecordValidator } from "./extractors/index.js";
import { validateXPathExpression } from "./extractors/xpath.js";
import { buildRunRelations, prepareQuery } from "./sql.js";

export type PlanValidationResult =
    | { ok: true; plan: SweepPlan }
    | { ok: false; errors: string[] };

const validateJsonPath = (expression: string): string | undefined => {
    try {
        JSONPath({ path: expression, json: {}, eval: "safe" });
        return undefined;
    } catch (error) {
        return `Invalid JSONPath "${expression}": ${error instanceof Error ? error.message : String(error)}`;
    }
};

type FieldSpec = string | { select: string; fields?: Record<string, FieldSpec> };

const collectFieldExpressions = (fields: Record<string, FieldSpec>, out: string[]) => {
    for (const spec of Object.values(fields)) {
        if (typeof spec === "string") {
            out.push(spec);
        } else {
            out.push(spec.select);
            if (spec.fields) {
                collectFieldExpressions(spec.fields, out);
            }
        }
    }
};

/**
 * Validates a plan beyond its schema: compiles every XPath / JSONPath expression and record
 * schema, and validates every SQL statement against the relations it will have at run time.
 */
export const validatePlan = async (input: unknown): Promise<PlanValidationResult> => {
    const parsed = sweepPlanSchema.safeParse(input);
    if (!parsed.success) {
        return {
            ok: false,
            errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(plan)"}: ${issue.message}`),
        };
    }
    const plan = parsed.data;
    const errors: string[] = [];

    for (const stage of plan.stages) {
        const prefix = `stages.${stage.name}`;
        const extractor = stage.extractor;
        if (extractor.type === "xpath") {
            const expressions = [extractor.select];
            collectFieldExpressions(extractor.fields, expressions);
            for (const expression of expressions) {
                const error = validateXPathExpression(expression);
                if (error) {
                    errors.push(`${prefix}.extractor: ${error}`);
                }
            }
        }
        if (extractor.type === "jsonpath") {
            const expressions = [extractor.select];
            collectFieldExpressions(extractor.fields, expressions);
            for (const expression of expressions) {
                const error = validateJsonPath(expression);
                if (error) {
                    errors.push(`${prefix}.extractor: ${error}`);
                }
            }
        }
        if (stage.expectedCount && "xpath" in stage.expectedCount) {
            const error = validateXPathExpression(stage.expectedCount.xpath);
            if (error) {
                errors.push(`${prefix}.expectedCount: ${error}`);
            }
        }
        if (stage.expectedCount && "jsonpath" in stage.expectedCount) {
            if (extractor.type !== "jsonpath") {
                errors.push(`${prefix}.expectedCount: a jsonpath count requires a jsonpath extractor (it needs the file format).`);
            }
            const error = validateJsonPath(stage.expectedCount.jsonpath);
            if (error) {
                errors.push(`${prefix}.expectedCount: ${error}`);
            }
        }
        if (stage.recordSchema) {
            try {
                getRecordValidator(stage.recordSchema);
            } catch (error) {
                errors.push(`${prefix}.recordSchema: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    // SQL: each step can reference stages and earlier steps.
    const stageNames = plan.stages.map((s) => s.name);
    const derivedSoFar: { name: string; columns: [] }[] = [];
    const steps = [...plan.derive, { name: "comparison", sql: plan.comparison.sql }];
    for (const step of steps) {
        const relations = buildRunRelations("validation", stageNames, derivedSoFar);
        try {
            await prepareQuery(step.sql, relations, plan.params);
        } catch (error) {
            errors.push(`${step.name === "comparison" ? "comparison" : `derive.${step.name}`}.sql: ${error instanceof Error ? error.message : String(error)}`);
        }
        derivedSoFar.push({ name: step.name, columns: [] });
    }

    return errors.length > 0 ? { ok: false, errors } : { ok: true, plan };
};
