import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import z from 'zod';
import {
    addQuestionRequestSchema,
    conversationSchema,
    createConversationRequestSchema,
    fanoutApprovalRequestSchema,
    fanoutApprovalResponseSchema,
    listConversationsQuerySchema,
    listConversationsResponseSchema,
} from '@/features/deepSearch/schemas';
import { publicServiceErrorSchema } from './publicApiSchemas.js';

export const deepSearchTag = {
    name: 'Deep Search',
    description: 'Agentic code research. Questions are researched asynchronously: create a conversation, then poll it (or subscribe to its event stream) until the question reaches a terminal state.',
};

const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });
const error = (description: string) => ({ description, content: json(publicServiceErrorSchema) });
const conversationIdParams = z.object({ conversationId: z.string() });

export const registerDeepSearchPaths = (registry: OpenAPIRegistry) => {
    registry.registerPath({
        method: 'post',
        path: '/api/v1/deepsearch/conversations',
        operationId: 'createDeepSearchConversation',
        tags: [deepSearchTag.name],
        summary: 'Create a conversation',
        description: 'Creates a conversation and starts researching its first question. Returns immediately with the question in the QUEUED state.',
        request: { body: { required: true, content: json(createConversationRequestSchema) } },
        responses: {
            202: { description: 'The conversation was created and its question scheduled.', content: json(conversationSchema) },
            400: error('Invalid request body.'),
            401: error('Not authenticated.'),
            403: error('Deep Search is disabled or you do not have permission to run Deep Searches.'),
            429: error('Entitlement or concurrency limit exceeded (DEEPSEARCH_ENTITLEMENT_EXCEEDED, DEEPSEARCH_CONCURRENCY_LIMIT).'),
        },
    });

    registry.registerPath({
        method: 'get',
        path: '/api/v1/deepsearch/conversations',
        operationId: 'listDeepSearchConversations',
        tags: [deepSearchTag.name],
        summary: 'List conversations',
        description: 'Lists your conversations, most recently updated first. Use `query` to search titles, questions and answers.',
        request: { query: listConversationsQuerySchema },
        responses: {
            200: { description: 'Conversation summaries.', content: json(listConversationsResponseSchema) },
            401: error('Not authenticated.'),
        },
    });

    registry.registerPath({
        method: 'get',
        path: '/api/v1/deepsearch/conversations/{conversationId}',
        operationId: 'getDeepSearchConversation',
        tags: [deepSearchTag.name],
        summary: 'Get a conversation',
        description: 'Returns a conversation with its questions. Poll this endpoint until the latest question is COMPLETED, ERROR or CANCELED. Errors are reported in `questions[].error` with a code such as ERROR_TOKEN_LIMIT_EXCEEDED.',
        request: {
            params: conversationIdParams,
            query: z.object({ include: z.enum(['messages']).optional().describe('Include the agent\'s message parts (tool calls, reasoning).') }),
        },
        responses: {
            200: { description: 'The conversation.', content: json(conversationSchema) },
            404: error('Conversation not found.'),
        },
    });

    registry.registerPath({
        method: 'delete',
        path: '/api/v1/deepsearch/conversations/{conversationId}',
        operationId: 'deleteDeepSearchConversation',
        tags: [deepSearchTag.name],
        summary: 'Delete a conversation',
        request: { params: conversationIdParams },
        responses: {
            200: { description: 'Deleted.', content: json(z.object({ deleted: z.boolean() })) },
            403: error('Only the owner can delete a conversation.'),
            404: error('Conversation not found.'),
        },
    });

    registry.registerPath({
        method: 'post',
        path: '/api/v1/deepsearch/conversations/{conversationId}/questions',
        operationId: 'addDeepSearchQuestion',
        tags: [deepSearchTag.name],
        summary: 'Ask a follow-up question',
        request: { params: conversationIdParams, body: { required: true, content: json(addQuestionRequestSchema) } },
        responses: {
            202: { description: 'The follow-up question was scheduled.', content: json(conversationSchema) },
            409: error('A question is still being researched in this conversation.'),
            429: error('Entitlement or concurrency limit exceeded.'),
        },
    });

    registry.registerPath({
        method: 'post',
        path: '/api/v1/deepsearch/conversations/{conversationId}/cancel',
        operationId: 'cancelDeepSearchConversation',
        tags: [deepSearchTag.name],
        summary: 'Cancel the running question',
        description: 'Stops the question being researched. Partial results are kept.',
        request: { params: conversationIdParams },
        responses: {
            200: { description: 'Number of questions canceled.', content: json(z.object({ canceled: z.number() })) },
        },
    });

    registry.registerPath({
        method: 'post',
        path: '/api/v1/deepsearch/conversations/{conversationId}/approval',
        operationId: 'approveDeepSearchBatch',
        tags: [deepSearchTag.name],
        summary: 'Approve or decline a batch of sub-tasks',
        description: 'In deep mode the agent can run a batch of sub-tasks, one per item (e.g. per repository). A large batch first runs a few pilot items, then the question pauses in the AWAITING_APPROVAL state: the question\'s `fanout` field shows the pilot\'s results and the estimated tokens, cost, time and quota of the remaining items. Decide here whether to run them. Without a decision within 24 hours the batch is declined. Only the owner of the conversation can decide.',
        request: { params: conversationIdParams, body: { required: true, content: json(fanoutApprovalRequestSchema) } },
        responses: {
            200: { description: 'The decision was recorded; the question continues.', content: json(fanoutApprovalResponseSchema) },
            400: error('Invalid request body (e.g. `adjust` without a comment).'),
            403: error('Not the owner of the conversation, or no permission to use deep mode.'),
            404: error('Conversation not found.'),
            409: error('Nothing in the conversation is waiting for approval (DEEPSEARCH_NO_PENDING_APPROVAL).'),
            429: error('The remaining items do not fit in your quota (DEEPSEARCH_ENTITLEMENT_EXCEEDED).'),
        },
    });

    registry.registerPath({
        method: 'get',
        path: '/api/v1/deepsearch/conversations/{conversationId}/stream',
        operationId: 'streamDeepSearchQuestion',
        tags: [deepSearchTag.name],
        summary: 'Stream a question\'s progress (SSE)',
        description: 'Server-Sent Events. Each `snapshot` event contains the full current state of the question; the stream ends when the question reaches a terminal state. Reconnect at any time to resume.',
        request: { params: conversationIdParams, query: z.object({ questionId: z.string(), shareToken: z.string().optional() }) },
        responses: {
            200: { description: 'An event stream.', content: { 'text/event-stream': { schema: z.string() } } },
        },
    });

    registry.registerPath({
        method: 'post',
        path: '/api/v1/deepsearch/conversations/{conversationId}/share',
        operationId: 'shareDeepSearchConversation',
        tags: [deepSearchTag.name],
        summary: 'Enable link sharing',
        description: 'Returns a link that members with access to every referenced repository can open. Requires sharing to be enabled by an administrator.',
        request: { params: conversationIdParams },
        responses: {
            200: { description: 'The share link.', content: json(z.object({ shareUrl: z.string().optional() })) },
            403: error('Sharing is disabled.'),
        },
    });

    registry.registerPath({
        method: 'post',
        path: '/api/v1/deepsearch/conversations/{conversationId}/share/reset',
        operationId: 'resetDeepSearchShareLink',
        tags: [deepSearchTag.name],
        summary: 'Reset the share link',
        request: { params: conversationIdParams },
        responses: {
            200: { description: 'The new share link.', content: json(z.object({ shareUrl: z.string().optional() })) },
        },
    });

    registry.registerPath({
        method: 'get',
        path: '/api/v1/deepsearch/artifacts/{artifactId}',
        operationId: 'getDeepSearchArtifact',
        tags: [deepSearchTag.name],
        summary: 'Download an exported file',
        description: 'Downloads a file (CSV, TSV, JSON, SVG, text or Markdown) exported by an analysis. Requires access to the conversation; viewers of a shared conversation pass its share token.',
        request: {
            params: z.object({ artifactId: z.string() }),
            query: z.object({
                shareToken: z.string().optional().describe('The share token, when viewing a shared conversation.'),
                download: z.enum(['1']).optional().describe('Serve the file as an attachment.'),
            }),
        },
        responses: {
            200: { description: 'The file content.', content: { 'text/plain': { schema: z.string() } } },
            401: error('Not authenticated.'),
            403: error('No access to a repository the conversation draws on (DEEPSEARCH_REPO_ACCESS_DENIED).'),
            404: error('The file does not exist or you do not have access to its conversation.'),
        },
    });
};
