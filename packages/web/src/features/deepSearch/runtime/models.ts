import 'server-only';
import type { LanguageModel } from "@sourcebot/schemas/v3/languageModel.type";
import { getAISDKLanguageModelAndOptions, getConfiguredLanguageModels } from "@/features/llm/models.server";
import { getLanguageModelKey } from "@/features/llm/types";
import type { RunModel } from "./context";
import type { Budget } from "./budget";
import { estimateCost } from "../cost";

export type ResolvedRunModels = {
    main: RunModel & { config: LanguageModel };
    fast: RunModel & { config: LanguageModel };
};

const toRunModel = async (config: LanguageModel): Promise<RunModel & { config: LanguageModel }> => {
    const { model, providerOptions, temperature } = await getAISDKLanguageModelAndOptions(config);
    return {
        model,
        providerOptions,
        temperature,
        key: getLanguageModelKey(config),
        displayName: config.displayName ?? config.model,
        pricing: config.pricing,
        config,
    };
};

/**
 * Resolves the models used by a run. The main model is the one selected for
 * the conversation (or the first configured model). The fast model, used by
 * sub-agents and for titles, is the first model with `deepSearchRole: "fast"`,
 * falling back to the main model.
 *
 * Must be called within the user's auth context so that personal custom
 * models are available.
 */
export const resolveRunModels = async (languageModelKey: string | null | undefined): Promise<ResolvedRunModels | undefined> => {
    const configured = await getConfiguredLanguageModels();
    if (configured.length === 0) {
        return undefined;
    }

    const mainConfig = (languageModelKey ? configured.find((model) => getLanguageModelKey(model) === languageModelKey) : undefined)
        ?? configured.find((model) => model.deepSearchRole === 'main')
        ?? configured[0];
    const fastConfig = configured.find((model) => model.deepSearchRole === 'fast')
        ?? mainConfig;

    const main = await toRunModel(mainConfig);
    const fast = fastConfig === mainConfig ? main : await toRunModel(fastConfig);
    return { main, fast };
};

/** The prices of a run's models, by model key. */
export const getModelPricing = (models: ResolvedRunModels) => ({
    [models.main.key]: models.main.config.pricing,
    [models.fast.key]: models.fast.config.pricing,
});

/** Estimates the cost of a run from its token usage and the prices of its models. */
export const estimateRunCost = (budget: Budget, models: ResolvedRunModels) =>
    estimateCost(budget.usageByModel, getModelPricing(models));
