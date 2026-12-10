import { z } from "zod";
import { LanguageModel } from "@sourcebot/schemas/v3/index.type";

export type LanguageModelProvider = LanguageModel['provider'];

export const languageModelProviders = [
    "amazon-bedrock",
    "anthropic",
    "azure",
    "deepseek",
    "google-generative-ai",
    "google-vertex-anthropic",
    "google-vertex",
    "mistral",
    "openai",
    "openai-compatible",
    "openrouter",
    "xai",
] as const satisfies readonly LanguageModelProvider[];

// Type-check assertion that ensure the above array is up to date
// with the LanguageModelProvider type.
type _AssertAllProviders = LanguageModelProvider extends typeof languageModelProviders[number] ? true : never;
const _assertAllProviders: _AssertAllProviders = true;
void _assertAllProviders;

export const languageModelInfoSchema = z.object({
    provider: z.enum(languageModelProviders).describe("The model provider (e.g., 'anthropic', 'openai')"),
    model: z.string().describe("The model ID"),
    displayName: z.string().optional().describe("Optional display name for the model"),
    imageInput: z.boolean().optional().describe("Whether the model accepts image input"),
});

/**
 * Client safe subset of information about a language model.
 */
export type LanguageModelInfo = {
    provider: LanguageModelProvider,
    model: LanguageModel['model'],
    displayName?: LanguageModel['displayName'],
    imageInput?: boolean,
}

export const getLanguageModelKey = (model: LanguageModelInfo) => {
    return `${model.provider}-${model.model}-${model.displayName}`;
}
