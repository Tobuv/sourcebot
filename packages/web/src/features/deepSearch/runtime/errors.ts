/**
 * Turns an error thrown while calling a model into a readable message. Provider
 * API errors (AI_APICallError) often only say "Bad Request"; the useful message
 * is in the response body.
 */
export const describeModelError = (error: unknown): string => {
    if (!(error instanceof Error)) {
        return String(error);
    }
    const responseBody = (error as { responseBody?: unknown }).responseBody;
    if (typeof responseBody === 'string' && responseBody.length > 0) {
        try {
            const parsed = JSON.parse(responseBody) as { error?: { message?: string } | string, message?: string };
            const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message;
            if (message) {
                const status = (error as { statusCode?: number }).statusCode;
                return `The language model provider returned an error${status ? ` (${status})` : ''}: ${message}`;
            }
        } catch {
            // Not JSON; fall through.
        }
    }
    return error.message;
};

export const TRUNCATED_STREAM_MESSAGE = 'The language model stream ended unexpectedly before the research finished.';

type StepLike = {
    finishReason: string;
    content: ReadonlyArray<{ type: string; invalid?: boolean }>;
};

/**
 * Whether a step's model response was cut off. Providers that drop the
 * connection end the stream without a finish reason (mapped to `other`); the
 * AI SDK then reports the step as finished, with any half-streamed tool call
 * marked invalid, and would keep looping.
 */
export const isTruncatedStep = (step: StepLike): boolean => {
    if (step.finishReason !== 'other' && step.finishReason !== 'unknown') {
        return false;
    }
    const hasInvalidToolCall = step.content.some((part) => part.type === 'tool-call' && part.invalid === true);
    const hasContent = step.content.some((part) => part.type === 'text' || part.type === 'tool-call');
    return hasInvalidToolCall || !hasContent;
};
