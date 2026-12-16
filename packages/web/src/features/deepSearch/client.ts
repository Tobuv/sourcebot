'use client';

import type { ServiceError } from "@/lib/serviceError";
import type {
    AddQuestionRequest,
    ConversationResponse,
    CreateConversationRequest,
    FanoutApprovalRequest,
    FanoutApprovalResponse,
    listConversationsResponseSchema,
} from "./schemas";
import type { z } from "zod";

export type ListConversationsResponse = z.infer<typeof listConversationsResponseSchema>;

const BASE_PATH = '/api/v1/deepsearch/conversations';

const request = async <T>(path: string, init?: RequestInit): Promise<T | ServiceError> => {
    const response = await fetch(path, {
        ...init,
        headers: {
            ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
            'X-Sourcebot-Client-Source': 'sourcebot-web-client',
        },
    });
    return await response.json() as T | ServiceError;
};

export const createDeepSearchConversation = (body: CreateConversationRequest) =>
    request<ConversationResponse>(BASE_PATH, { method: 'POST', body: JSON.stringify(body) });

export const addDeepSearchQuestion = (conversationId: string, body: AddQuestionRequest) =>
    request<ConversationResponse>(`${BASE_PATH}/${conversationId}/questions`, { method: 'POST', body: JSON.stringify(body) });

export const cancelDeepSearchConversation = (conversationId: string) =>
    request<{ canceled: number }>(`${BASE_PATH}/${conversationId}/cancel`, { method: 'POST' });

export const deleteDeepSearchConversation = (conversationId: string) =>
    request<{ success: boolean }>(`${BASE_PATH}/${conversationId}`, { method: 'DELETE' });

export const listDeepSearchConversations = ({ query, limit, cursor }: { query?: string, limit?: number, cursor?: string }) => {
    const params = new URLSearchParams();
    if (query) {
        params.set('query', query);
    }
    if (limit) {
        params.set('limit', String(limit));
    }
    if (cursor) {
        params.set('cursor', cursor);
    }
    return request<ListConversationsResponse>(`${BASE_PATH}?${params.toString()}`);
};

export const getQuestionStreamUrl = (conversationId: string, questionId: string, shareToken?: string) => {
    const params = new URLSearchParams({ questionId });
    if (shareToken) {
        params.set('shareToken', shareToken);
    }
    return `${BASE_PATH}/${conversationId}/stream?${params.toString()}`;
};

export type ShareResponse = { shareUrl?: string };

export const enableDeepSearchSharing = (conversationId: string) =>
    request<ShareResponse>(`${BASE_PATH}/${conversationId}/share`, { method: 'POST' });

export const resetDeepSearchSharing = (conversationId: string) =>
    request<ShareResponse>(`${BASE_PATH}/${conversationId}/share/reset`, { method: 'POST' });

export const disableDeepSearchSharing = (conversationId: string) =>
    request<ShareResponse>(`${BASE_PATH}/${conversationId}/share`, { method: 'DELETE' });

export const decideDeepSearchApproval = (conversationId: string, body: FanoutApprovalRequest) =>
    request<FanoutApprovalResponse>(`${BASE_PATH}/${conversationId}/approval`, { method: 'POST', body: JSON.stringify(body) });
